import { EventEmitter } from 'node:events';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  RUN_DEFAULTS,
  type CreateRunConfigRequest,
  type OutputEntry,
  type OutputLevel,
  type RunConfig,
  type RunInfo,
} from '@wsls/shared';
import { ApiError } from '../errors.js';
import { log } from '../log.js';
import { readJson, writeJsonAtomic } from '../state-store.js';
import { newId, type ProjectService } from './project-service.js';
import type { TerminalManager } from './terminal-manager.js';
import type { Tmux } from './tmux.js';
import { isPortListening, httpProbe } from './net-probe.js';
import { anyAlive, processTree, signalProcesses, type ProcInfo } from './process-tree.js';
import { detectUrl, readProjectScripts, runCommand } from './scripts.js';

/* ---------------- persistence ---------------- */

const RunConfigSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  script: z.string(),
  args: z.array(z.string()),
  previewPort: z.number().int().nullable(),
  previewPath: z.string(),
  readyTimeoutMs: z.number().int(),
});

const RunRecordSchema = z.object({
  id: z.string(),
  configId: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  name: z.string(),
  command: z.array(z.string()),
  state: z.enum(['starting', 'running', 'stopping', 'stopped', 'failed']),
  ready: z.boolean(),
  readyTimedOut: z.boolean(),
  previewPort: z.number().int().nullable(),
  previewPath: z.string(),
  detectedUrl: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  exitSignal: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  stopMethod: z.enum(['sigint', 'sigterm', 'sigkill']).nullable(),
  stopRequested: z.boolean().default(false),
});
type RunRecord = z.infer<typeof RunRecordSchema>;

const RunsFile = z.object({
  schemaVersion: z.literal(1),
  configs: z.array(RunConfigSchema),
  runs: z.array(RunRecordSchema),
});

/* ---------------- konstanty ---------------- */

const TICK_MS = 500;
const STOP_GRACE_MS = 5000;
const DETECT_WINDOW_MS = 120_000;
const OUTPUT_PER_PROJECT = 300;
const ACTIVE = new Set<RunRecord['state']>(['starting', 'running', 'stopping']);

const SIGNAL_NAMES = new Map<number, string>(Object.entries(osConstants.signals).map(([name, num]) => [num, name]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RunManagerOptions {
  stateDir: string;
  shell: string;
  /** porty IDE (backend, dev Vite) – nesmí být portem náhledu */
  reservedPorts: number[];
}

/**
 * Run manager: npm skripty v dedikovaných tmux relacích (kind 'run', remain-on-exit),
 * stavy starting → running → stopping → stopped/failed, readiness přes HTTP na loopbacku,
 * Stop = Ctrl+C → SIGTERM → SIGKILL jen identifikovanému stromu procesů úlohy.
 */
export class RunManager extends EventEmitter {
  private configs = new Map<string, RunConfig>();
  private runs = new Map<string, RunRecord>();
  private watching = new Set<string>();
  /** úlohy, u kterých právě běží Stop (stav se uzavře až po zániku celého stromu) */
  private escalating = new Set<string>();
  /** od kdy se čeká na připravenost (start úlohy, nebo změna portu náhledu za běhu) */
  private readySince = new Map<string, number>();
  private output = new Map<string, OutputEntry[]>();
  private outSeq = 0;
  private readonly file: string;
  private persistChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly tmux: Tmux,
    private readonly terminals: TerminalManager,
    private readonly projects: ProjectService,
    private readonly opts: RunManagerOptions,
  ) {
    super();
    this.file = join(opts.stateDir, 'runs.json');
  }

  async init(): Promise<void> {
    const data = await readJson(this.file, RunsFile, () => ({ schemaVersion: 1 as const, configs: [], runs: [] }));
    for (const c of data.configs) this.configs.set(c.id, c);
    for (const r of data.runs) {
      // Bez relace (např. po restartu WSL) nemá úloha ani log → zahodit.
      if (!this.terminals.tmuxNameOf(r.sessionId)) continue;
      this.runs.set(r.id, r);
      if (ACTIVE.has(r.state)) this.watch(r);
    }
    this.persist();
    // Ukončení relace úlohy z panelu terminálů = konec úlohy i jejího záznamu.
    this.terminals.on('removed', ({ sessionId }: { sessionId: string }) => {
      for (const r of [...this.runs.values()]) if (r.sessionId === sessionId) this.dropRun(r, 'relace úlohy byla ukončena');
    });
  }

  close(): void {
    this.closed = true;
  }

  /* ---------------- konfigurace ---------------- */

  listConfigs(projectId: string): RunConfig[] {
    return [...this.configs.values()].filter((c) => c.projectId === projectId);
  }

  getConfig(projectId: string, id: string): RunConfig {
    const c = this.configs.get(id);
    if (!c || c.projectId !== projectId) throw new ApiError(404, 'CONFIG_NOT_FOUND', 'Konfigurace neexistuje.');
    return c;
  }

  private checkPort(port: number | null): void {
    if (port !== null && this.opts.reservedPorts.includes(port)) {
      throw new ApiError(400, 'PORT_NOT_ALLOWED', `Port ${port} používá WSL Studio – zvol pro náhled jiný.`);
    }
  }

  async createConfig(projectId: string, req: CreateRunConfigRequest): Promise<RunConfig> {
    await this.projects.resolveRoot(projectId);
    this.checkPort(req.previewPort);
    if (this.listConfigs(projectId).length >= 50) throw new ApiError(429, 'RATE_LIMITED', 'Projekt má příliš mnoho konfigurací.');
    const c: RunConfig = { id: newId(10), projectId, ...req };
    this.configs.set(c.id, c);
    this.configsChanged(projectId);
    return c;
  }

  updateConfig(projectId: string, id: string, patch: Partial<Omit<RunConfig, 'id' | 'projectId'>>): RunConfig {
    const c = this.getConfig(projectId, id);
    if (patch.previewPort !== undefined) this.checkPort(patch.previewPort);
    const next: RunConfig = { ...c };
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) (next as unknown as Record<string, unknown>)[k] = v;
    this.configs.set(id, next);
    // Běžící úloha přebírá nový port/cestu náhledu (readiness se přepočítá).
    for (const r of this.runs.values()) {
      if (r.configId !== id) continue;
      if (r.previewPort !== next.previewPort || r.previewPath !== next.previewPath) {
        r.previewPort = next.previewPort;
        r.previewPath = next.previewPath;
        r.ready = false;
        r.readyTimedOut = false;
        this.readySince.set(r.id, Date.now());
        this.emitRun(r);
      }
    }
    this.configsChanged(projectId);
    return next;
  }

  deleteConfig(projectId: string, id: string): void {
    this.getConfig(projectId, id);
    if ([...this.runs.values()].some((r) => r.configId === id && ACTIVE.has(r.state))) {
      throw new ApiError(409, 'RUN_ACTIVE', 'Úloha této konfigurace běží – nejdřív ji zastav.');
    }
    this.configs.delete(id);
    this.configsChanged(projectId);
  }

  /** Projekt byl odebrán → jeho konfigurace zahodit (běžící úlohy doběhnou ve svých relacích). */
  forgetProject(projectId: string): void {
    let changed = false;
    for (const c of [...this.configs.values()]) {
      if (c.projectId === projectId) {
        this.configs.delete(c.id);
        changed = true;
      }
    }
    this.output.delete(projectId);
    if (changed) this.persist();
  }

  private configsChanged(projectId: string): void {
    this.persist();
    this.emit('configs', projectId, this.listConfigs(projectId));
  }

  /* ---------------- dotazy ---------------- */

  list(projectId?: string): RunInfo[] {
    return [...this.runs.values()]
      .filter((r) => !projectId || r.projectId === projectId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .map((r) => this.info(r));
  }

  get(id: string): RunRecord {
    const r = this.runs.get(id);
    if (!r) throw new ApiError(404, 'RUN_NOT_FOUND', 'Úloha neexistuje.');
    return r;
  }

  outputOf(projectId: string): OutputEntry[] {
    return this.output.get(projectId) ?? [];
  }

  /** Porty, na které smí projekt mířit náhledem (konfigurace + detekované adresy jeho úloh). */
  previewPortsOf(projectId: string): Set<number> {
    const ports = new Set<number>();
    for (const c of this.listConfigs(projectId)) if (c.previewPort) ports.add(c.previewPort);
    for (const r of this.runs.values()) {
      if (r.projectId !== projectId) continue;
      if (r.previewPort) ports.add(r.previewPort);
      if (r.detectedUrl) ports.add(Number(new URL(r.detectedUrl).port));
    }
    for (const p of this.opts.reservedPorts) ports.delete(p);
    return ports;
  }

  private info(r: RunRecord): RunInfo {
    const { stopRequested: _ignored, ...rest } = r;
    return { ...rest };
  }

  /* ---------------- spuštění ---------------- */

  async start(
    projectId: string,
    req: { configId?: string; script?: string; ignorePortInUse: boolean; restart: boolean },
  ): Promise<RunInfo> {
    const root = await this.projects.resolveRoot(projectId);
    const scripts = await readProjectScripts(root);
    if (!scripts.hasPackageJson) throw new ApiError(400, 'NO_PACKAGE_JSON', 'Projekt nemá package.json.');
    if (scripts.error) throw new ApiError(400, 'NO_PACKAGE_JSON', scripts.error);

    let config: RunConfig;
    if (req.configId) config = this.getConfig(projectId, req.configId);
    else {
      // Skript bez konfigurace → vytvoří se výchozí (bez náhledu), aby šlo port doplnit později.
      const existing = this.listConfigs(projectId).find((c) => c.script === req.script && c.args.length === 0);
      config =
        existing ??
        (await this.createConfig(projectId, {
          name: req.script!,
          script: req.script!,
          args: [],
          previewPort: null,
          previewPath: RUN_DEFAULTS.previewPath,
          readyTimeoutMs: RUN_DEFAULTS.readyTimeoutMs,
        }));
    }
    if (!scripts.scripts.some((s) => s.name === config.script)) {
      throw new ApiError(400, 'SCRIPT_NOT_FOUND', `Skript „${config.script}“ v package.json neexistuje.`);
    }

    const active = [...this.runs.values()].find((r) => r.configId === config.id && ACTIVE.has(r.state));
    if (active) {
      if (!req.restart) throw new ApiError(409, 'RUN_ACTIVE', `Úloha „${config.name}“ už běží.`, { runId: active.id });
      await this.stop(active.id);
      await this.waitEnded(active.id, STOP_GRACE_MS * 3);
      if (ACTIVE.has(active.state)) throw new ApiError(409, 'RUN_ACTIVE', 'Předchozí běh se nepodařilo zastavit.');
    }

    if (config.previewPort && !req.ignorePortInUse && (await isPortListening(config.previewPort))) {
      throw new ApiError(
        409,
        'PORT_IN_USE',
        `Port ${config.previewPort} už používá jiný proces. WSL Studio nic neukončuje – zavři ho, nebo spusť přesto.`,
        { port: config.previewPort },
      );
    }

    const command = runCommand(this.opts.shell, scripts.packageManager, config.script, config.args);
    // Předchozí (skončený) běh stejné konfigurace: znovu použít jeho relaci → log je na jednom místě.
    const previous = [...this.runs.values()].find((r) => r.configId === config.id && !ACTIVE.has(r.state));
    let sessionId: string;
    if (previous && this.terminals.tmuxNameOf(previous.sessionId)) {
      const pane = await this.tmux.paneStatus(this.terminals.tmuxNameOf(previous.sessionId)!);
      if (pane?.dead) {
        await this.terminals.respawnRunSession(previous.sessionId, root, command);
        sessionId = previous.sessionId;
      } else {
        sessionId = (await this.terminals.createRunSession(projectId, { name: config.name, cwd: root, command })).id;
      }
      this.runs.delete(previous.id);
      this.emit('removed', { runId: previous.id, projectId });
    } else {
      if (previous) {
        this.runs.delete(previous.id);
        this.emit('removed', { runId: previous.id, projectId });
      }
      sessionId = (await this.terminals.createRunSession(projectId, { name: config.name, cwd: root, command })).id;
    }

    const r: RunRecord = {
      id: newId(10),
      configId: config.id,
      projectId,
      sessionId,
      name: config.name,
      command: command.slice(3),
      state: 'starting',
      ready: false,
      readyTimedOut: false,
      previewPort: config.previewPort,
      previewPath: config.previewPath,
      detectedUrl: null,
      exitCode: null,
      exitSignal: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      stopMethod: null,
      stopRequested: false,
    };
    this.runs.set(r.id, r);
    this.persist();
    this.out(projectId, 'info', `▶ ${config.name}: ${r.command.join(' ')}`, r.id);
    log.info('run', `Spuštěna úloha ${config.name} (${r.id}) v projektu ${projectId}`);
    this.emitRun(r);
    this.watch(r);
    return this.info(r);
  }

  /* ---------------- sledování ---------------- */

  private watch(r: RunRecord): void {
    if (this.watching.has(r.id)) return;
    this.watching.add(r.id);
    void this.watchLoop(r)
      .catch((err) => log.warn('run', `Sledování úlohy ${r.id} selhalo: ${(err as Error).message}`))
      .finally(() => this.watching.delete(r.id));
  }

  private async watchLoop(r: RunRecord): Promise<void> {
    const started = Date.parse(r.startedAt);
    let lastDetect = 0;
    let readyCheckRunning = false;
    let deadNoStatus = 0;
    while (!this.closed && this.runs.get(r.id) === r && ACTIVE.has(r.state)) {
      const tmuxName = this.terminals.tmuxNameOf(r.sessionId);
      const pane = tmuxName ? await this.tmux.paneStatus(tmuxName).catch(() => null) : null;
      if (this.runs.get(r.id) !== r) return;
      if (!pane || pane.dead) {
        // Během Stopu může panel zemřít dřív než zbytek stromu (port drží potomek) → uzavře escalate().
        if (this.escalating.has(r.id)) {
          await sleep(TICK_MS);
          continue;
        }
        // tmux označí panel za mrtvý už při EOF na PTY, exit status doplní až po SIGCHLD → chvíli počkat.
        if (pane && pane.exitStatus === null && pane.exitSignal === null && deadNoStatus++ < 10) {
          await sleep(100);
          continue;
        }
        this.finish(r, pane);
        return;
      }
      if (r.state === 'starting') {
        r.state = 'running';
        this.persist();
        this.emitRun(r);
      }
      const now = Date.now();
      // Readiness: HTTP odpověď na portu náhledu (proces running ≠ služba ready).
      if (r.previewPort && !r.ready && !r.readyTimedOut && !readyCheckRunning) {
        const cfg = this.configs.get(r.configId);
        const timeout = cfg?.readyTimeoutMs ?? RUN_DEFAULTS.readyTimeoutMs;
        if (now - (this.readySince.get(r.id) ?? started) > timeout) {
          r.readyTimedOut = true;
          this.out(r.projectId, 'warn', `${r.name}: port ${r.previewPort} neodpověděl do ${Math.round(timeout / 1000)} s.`, r.id);
          this.persist();
          this.emitRun(r);
        } else {
          readyCheckRunning = true;
          const port = r.previewPort;
          void httpProbe(port, r.previewPath, 1500)
            .then((res) => {
              if (res && this.runs.get(r.id) === r && ACTIVE.has(r.state) && r.previewPort === port && !r.ready) {
                r.ready = true;
                this.out(r.projectId, 'info', `✓ ${r.name}: připraveno na http://localhost:${port}${r.previewPath} (HTTP ${res.status})`, r.id);
                this.persist();
                this.emitRun(r);
              }
            })
            .finally(() => (readyCheckRunning = false));
        }
      }
      // Detekce adresy z výstupu (jen nabídka pro náhled).
      if (!r.detectedUrl && now - started < DETECT_WINDOW_MS && now - lastDetect >= 1000 && tmuxName) {
        lastDetect = now;
        const text = await this.tmux.capturePlain(tmuxName, 500).catch(() => '');
        const found = detectUrl(text);
        if (found && this.runs.get(r.id) === r) {
          r.detectedUrl = found.url;
          if (r.previewPort && r.previewPort !== found.port) {
            this.out(r.projectId, 'warn', `${r.name}: proces hlásí ${found.url}, ale náhled je nastaven na port ${r.previewPort}.`, r.id);
          } else if (!r.previewPort) {
            this.out(r.projectId, 'info', `${r.name}: ve výstupu nalezena adresa ${found.url} – lze ji použít pro náhled.`, r.id);
          }
          this.persist();
          this.emitRun(r);
        }
      }
      await sleep(TICK_MS);
    }
  }

  private finish(r: RunRecord, pane: { exitStatus: number | null; exitSignal: number | null } | null): void {
    this.readySince.delete(r.id);
    r.endedAt = new Date().toISOString();
    r.ready = false;
    r.exitCode = pane?.exitStatus ?? null;
    r.exitSignal = pane?.exitSignal ? (SIGNAL_NAMES.get(pane.exitSignal) ?? String(pane.exitSignal)) : null;
    const clean = r.exitCode === 0 && !r.exitSignal;
    r.state = r.stopRequested || clean ? 'stopped' : 'failed';
    const how = !pane
      ? 'relace úlohy zanikla'
      : r.exitSignal
        ? `ukončeno signálem ${r.exitSignal}`
        : `ukončeno s kódem ${r.exitCode ?? '?'}`;
    this.out(r.projectId, r.state === 'failed' ? 'error' : 'info', `■ ${r.name}: ${how}${r.stopRequested ? ' (Stop)' : ''}.`, r.id);
    log.info('run', `Úloha ${r.name} (${r.id}) skončila: ${how}`);
    this.persist();
    this.emitRun(r);
  }

  private async waitEnded(id: string, timeoutMs: number): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const r = this.runs.get(id);
      if (!r || !ACTIVE.has(r.state)) return;
      await sleep(100);
    }
  }

  /* ---------------- Stop ---------------- */

  /**
   * 1) Ctrl+C do panelu (SIGINT popředí TTY) → až 5 s
   * 2) SIGTERM identifikovanému stromu (kořen = proces panelu) → až 5 s
   * 3) SIGKILL stejnému stromu. Nikdy nic mimo strom úlohy.
   */
  async stop(id: string): Promise<RunInfo> {
    const r = this.get(id);
    if (!ACTIVE.has(r.state)) return this.info(r);
    if (r.stopRequested) return this.info(r);
    r.stopRequested = true;
    r.state = 'stopping';
    this.persist();
    this.emitRun(r);
    this.escalating.add(r.id);
    void this.escalate(r)
      .catch((err) => log.warn('run', `Stop úlohy ${r.id}: ${(err as Error).message}`))
      .finally(async () => {
        this.escalating.delete(r.id);
        if (this.runs.get(r.id) !== r || !ACTIVE.has(r.state)) return;
        const tmuxName = this.terminals.tmuxNameOf(r.sessionId);
        const pane = tmuxName ? await this.tmux.paneStatus(tmuxName).catch(() => null) : null;
        if (!pane || pane.dead) this.finish(r, pane);
        // jinak (proces přežil i SIGKILL – např. stav D) dál sleduje watchLoop
      });
    return this.info(r);
  }

  private async escalate(r: RunRecord): Promise<void> {
    const tmuxName = this.terminals.tmuxNameOf(r.sessionId);
    if (!tmuxName) return;
    const pane = await this.tmux.paneStatus(tmuxName);
    if (!pane || pane.dead || !pane.pid) return;
    // Strom zachytit předem – po Ctrl+C může kořen skončit a potomci by „osiřeli“.
    let tree: ProcInfo[] = await processTree(pane.pid);
    r.stopMethod = 'sigint';
    await this.tmux.sendKey(tmuxName, 'C-c');
    if (await this.waitStopped(r, tree, STOP_GRACE_MS)) return;

    tree = mergeTrees(tree, await this.liveTree(tmuxName));
    r.stopMethod = 'sigterm';
    const nTerm = await signalProcesses(tree, 'SIGTERM');
    this.out(r.projectId, 'warn', `${r.name}: nereaguje na Ctrl+C – SIGTERM ${nTerm} procesům úlohy.`, r.id);
    if (await this.waitStopped(r, tree, STOP_GRACE_MS)) return;

    tree = mergeTrees(tree, await this.liveTree(tmuxName));
    r.stopMethod = 'sigkill';
    const nKill = await signalProcesses(tree, 'SIGKILL');
    this.out(r.projectId, 'warn', `${r.name}: nereaguje na SIGTERM – SIGKILL ${nKill} procesům úlohy.`, r.id);
    await this.waitStopped(r, tree, STOP_GRACE_MS);
  }

  private async liveTree(tmuxName: string): Promise<ProcInfo[]> {
    const pane = await this.tmux.paneStatus(tmuxName).catch(() => null);
    return pane && !pane.dead && pane.pid ? processTree(pane.pid) : [];
  }

  /** Úloha je zastavená, když panel zemřel a žádný proces z identifikovaného stromu nežije. */
  private async waitStopped(r: RunRecord, tree: ProcInfo[], ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const tmuxName = this.terminals.tmuxNameOf(r.sessionId);
      const pane = tmuxName ? await this.tmux.paneStatus(tmuxName).catch(() => null) : null;
      if ((!pane || pane.dead) && !(await anyAlive(tree))) return true;
      await sleep(150);
    }
    return false;
  }

  /* ---------------- zavření ---------------- */

  /** Zavře skončenou úlohu: ukončí její relaci (log) a odebere záznam. */
  async remove(id: string): Promise<void> {
    const r = this.get(id);
    if (ACTIVE.has(r.state)) throw new ApiError(409, 'RUN_ACTIVE', 'Úloha běží – nejdřív ji zastav.');
    this.runs.delete(id);
    this.persist();
    this.emit('removed', { runId: id, projectId: r.projectId });
    if (this.terminals.tmuxNameOf(r.sessionId)) await this.terminals.terminate(r.sessionId).catch(() => undefined);
  }

  private dropRun(r: RunRecord, why: string): void {
    if (this.runs.get(r.id) !== r) return;
    if (ACTIVE.has(r.state)) {
      r.state = r.stopRequested ? 'stopped' : 'failed';
      r.endedAt = new Date().toISOString();
      this.out(r.projectId, 'warn', `■ ${r.name}: ${why}.`, r.id);
    }
    this.runs.delete(r.id);
    this.persist();
    this.emit('removed', { runId: r.id, projectId: r.projectId });
  }

  /* ---------------- pomocné ---------------- */

  private out(projectId: string, level: OutputLevel, message: string, runId?: string): void {
    const entry: OutputEntry = { seq: ++this.outSeq, ts: new Date().toISOString(), projectId, level, source: 'run', message, runId };
    const list = this.output.get(projectId) ?? [];
    list.push(entry);
    if (list.length > OUTPUT_PER_PROJECT) list.splice(0, list.length - OUTPUT_PER_PROJECT);
    this.output.set(projectId, list);
    this.emit('output', entry);
  }

  private emitRun(r: RunRecord): void {
    if (this.runs.get(r.id) !== r) return;
    this.emit('run', this.info(r));
  }

  private persist(): void {
    const data = { schemaVersion: 1, configs: [...this.configs.values()], runs: [...this.runs.values()] };
    this.persistChain = this.persistChain
      .then(() => writeJsonAtomic(this.file, data))
      .catch((err) => log.error('run', `Uložení runs.json selhalo: ${(err as Error).message}`));
  }

  async flush(): Promise<void> {
    await this.persistChain;
  }
}

function mergeTrees(a: ProcInfo[], b: ProcInfo[]): ProcInfo[] {
  const key = (p: ProcInfo) => `${p.pid}:${p.startTime}`;
  const m = new Map(a.map((p) => [key(p), p]));
  for (const p of b) m.set(key(p), p);
  return [...m.values()];
}
