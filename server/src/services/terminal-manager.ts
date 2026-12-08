import { EventEmitter } from 'node:events';
import { homedir, constants as osConstants } from 'node:os';
import { basename, join } from 'node:path';
import type { WebSocket, RawData } from 'ws';
import { z } from 'zod';
import {
  FLOW_CONTROL,
  TerminalClientMessage,
  type SessionKind,
  type TerminalRole,
  type TerminalServerMessage,
  type TerminalSessionInfo,
} from '@wsls/shared';
import { readJson, writeJsonAtomic } from '../state-store.js';
import { ApiError, notFound } from '../errors.js';
import { log } from '../log.js';
import { Tmux, TmuxError } from './tmux.js';
import { getPty, type IPty } from './pty-loader.js';
import { newId, type ProjectService } from './project-service.js';
import { PathGuard } from './path-guard.js';
import { stat } from 'node:fs/promises';

/* ------------------------------------------------------------------ */

const SessionRecord = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  kind: z.enum(['shell', 'run', 'agent']),
  tmuxName: z.string(),
  createdAt: z.string(),
  exitCode: z.number().nullable(),
  exited: z.boolean(),
  /** profil agenta (kind 'agent'); zároveň uložen v tmux volbě @wsls_profile */
  profileId: z.string().nullable().default(null),
});
type SessionRecord = z.infer<typeof SessionRecord>;

const SessionsFile = z.object({ schemaVersion: z.literal(1), sessions: z.array(SessionRecord) });

/** Výstup se spojuje do bloků: max. FLUSH_MS nebo FLUSH_BYTES. */
const FLUSH_MS = 5;
const FLUSH_BYTES = 32 * 1024;
/** Nad touto hodnotou ws.bufferedAmount je klient odpojen (relace běží dál). */
const MAX_WS_BUFFERED = 8 * 1024 * 1024;
const POLL_MS = 2000;
const ALIVE_PANE = (): PaneState => ({ dead: false, code: null, signal: null });
const SIGNAL_NAMES = new Map<number, string>(Object.entries(osConstants.signals).map(([name, num]) => [num, name]));
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;

/** WS close kódy (4000–4999 = aplikační). */
export const CLOSE = {
  normal: 1000,
  serverShutdown: 1001,
  sessionNotFound: 4404,
  sessionExited: 4410,
  tooManyClients: 4429,
  slowClient: 4408,
  ptyUnavailable: 4503,
  clientLost: 4500,
  protocol: 4400,
} as const;

/** Vstup přijatý před připravením tmux klienta (max. znaků, zbytek se zahodí). */
const PENDING_INPUT_MAX = 64 * 1024;

interface Client {
  id: number;
  ws: WebSocket;
  role: TerminalRole;
  pty: IPty | null;
  /** generace PTY – události starých procesů po respawnu se ignorují */
  gen: number;
  cols: number;
  rows: number;
  unacked: number;
  paused: boolean;
  out: string[];
  outLen: number;
  flushTimer: NodeJS.Timeout | null;
  closed: boolean;
  /**
   * tmux klient už vypsal první výstup (přepnul terminál do raw režimu). Do té doby by Ctrl+C
   * v cooked režimu PTY poslal SIGINT samotnému tmux klientovi – vstup se proto drží ve frontě.
   */
  ready: boolean;
  pendingInput: string[];
  pendingLen: number;
}

interface PaneState {
  dead: boolean;
  code: number | null;
  signal: number | null;
}

interface LiveSession {
  rec: SessionRecord;
  live: boolean;
  /** stav procesu v panelu (u run/agent relací s remain-on-exit může skončit dřív než relace) */
  pane: PaneState;
  activityAt: number | null; // unix ms
  clients: Set<Client>;
  writer: Client | null;
}

export interface TerminalManagerOptions {
  stateDir: string;
  shell: string;
  limits: { maxSessionsPerProject: number; maxSessionsTotal: number; maxClientsPerSession: number };
}

export class TerminalManager extends EventEmitter {
  private sessions = new Map<string, LiveSession>();
  private readonly file: string;
  private tmuxAvailable = false;
  private tmuxError: string | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private clientSeq = 0;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly tmux: Tmux,
    private readonly projects: ProjectService,
    private readonly opts: TerminalManagerOptions,
  ) {
    super();
    this.file = join(opts.stateDir, 'sessions.json');
  }

  /* ---------------- životní cyklus ---------------- */

  async init(): Promise<void> {
    const data = await readJson(this.file, SessionsFile, () => ({ schemaVersion: 1 as const, sessions: [] }));
    for (const rec of data.sessions) {
      this.sessions.set(rec.id, { rec, live: false, pane: ALIVE_PANE(), activityAt: null, clients: new Set(), writer: null });
    }
    try {
      await this.tmux.version();
      await this.tmux.writeConf();
      this.tmuxAvailable = true;
    } catch (err) {
      this.tmuxAvailable = false;
      this.tmuxError = (err as Error).message;
      log.warn('terminal', `tmux není k dispozici: ${this.tmuxError}`);
    }
    await this.reconcile(true);
    this.pollTimer = setInterval(() => {
      this.reconcile(false).catch((err) => log.warn('terminal', `Kontrola relací selhala: ${(err as Error).message}`));
    }, POLL_MS);
    this.pollTimer.unref();
  }

  /** Odpojí všechny klienty (PTY), tmux relace nechá běžet. */
  async shutdown(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const s of this.sessions.values()) {
      for (const c of [...s.clients]) this.dropClient(s, c, CLOSE.serverShutdown, 'Server se ukončuje.');
    }
    await this.persistChain;
  }

  get tmuxStatus(): { available: boolean; error: string | null } {
    return { available: this.tmuxAvailable, error: this.tmuxError };
  }

  /**
   * Sladí metadata se skutečným stavem tmux. Relace jen v tmux (s naším @wsls_id)
   * se importují; relace jen v metadatech se označí jako ukončené.
   */
  private async reconcile(initial: boolean): Promise<void> {
    if (!this.tmuxAvailable) return;
    const rows = await this.tmux.listSessions();
    const byName = new Map(rows.map((r) => [r.name, r]));
    let dirty = false;

    for (const s of this.sessions.values()) {
      const row = byName.get(s.rec.tmuxName);
      const wasLive = s.live;
      const prevActivity = s.activityAt;
      s.live = !!row && !s.rec.exited;
      s.activityAt = row ? row.activityAt * 1000 : s.activityAt;
      if (wasLive && !s.live && !s.rec.exited) {
        s.rec.exited = true;
        dirty = true;
      }
      if (!row && !s.rec.exited && initial) {
        s.rec.exited = true;
        dirty = true;
      }
      const activityJump = Math.abs((prevActivity ?? 0) - (s.activityAt ?? 0)) >= 10_000;
      const pane: PaneState = row ? { dead: row.paneDead, code: row.paneExitStatus, signal: row.paneExitSignal } : s.pane;
      const paneChanged = pane.dead !== s.pane.dead || pane.code !== s.pane.code || pane.signal !== s.pane.signal;
      s.pane = pane;
      if (wasLive !== s.live || activityJump || paneChanged) this.emitSession(s);
      byName.delete(s.rec.tmuxName);
    }

    // Osiřelé relace WSL Studio (např. smazaný sessions.json) – import.
    for (const row of byName.values()) {
      if (!row.wslsId || `wsls_${row.wslsId}` !== row.name) continue;
      if (this.sessions.has(row.wslsId)) continue;
      const kind = (['shell', 'run', 'agent'] as const).includes(row.kind as SessionKind) ? (row.kind as SessionKind) : 'shell';
      const rec: SessionRecord = {
        id: row.wslsId,
        projectId: row.projectId,
        name: `Obnovená relace ${row.wslsId.slice(0, 4)}`,
        kind,
        tmuxName: row.name,
        createdAt: new Date(row.createdAt * 1000).toISOString(),
        exitCode: null,
        exited: false,
        profileId: kind === 'agent' && row.profile ? row.profile : null,
      };
      const s: LiveSession = {
        rec,
        live: true,
        pane: { dead: row.paneDead, code: row.paneExitStatus, signal: row.paneExitSignal },
        activityAt: row.activityAt * 1000,
        clients: new Set(),
        writer: null,
      };
      this.sessions.set(rec.id, s);
      dirty = true;
      log.info('terminal', `Importována existující tmux relace ${row.name}`);
      this.emitSession(s);
    }
    if (dirty) this.persist();
  }

  private persist(): void {
    const data = { schemaVersion: 1, sessions: [...this.sessions.values()].map((s) => s.rec) };
    this.persistChain = this.persistChain
      .then(() => writeJsonAtomic(this.file, data))
      .catch((err) => log.error('terminal', `Uložení relací selhalo: ${(err as Error).message}`));
  }

  /* ---------------- dotazy ---------------- */

  private info(s: LiveSession): TerminalSessionInfo {
    const state = !this.tmuxAvailable
      ? 'unavailable'
      : !s.live
        ? 'exited'
        : s.clients.size > 0
          ? 'attached'
          : 'detached';
    return {
      id: s.rec.id,
      projectId: s.rec.projectId,
      name: s.rec.name,
      kind: s.rec.kind,
      tmuxName: s.rec.tmuxName,
      createdAt: s.rec.createdAt,
      lastActivityAt: s.activityAt ? new Date(s.activityAt).toISOString() : null,
      state,
      exitCode: s.rec.exitCode,
      clients: s.clients.size,
      profileId: s.rec.profileId,
      processExited: s.live && s.pane.dead,
      processExitCode: s.live && s.pane.dead ? s.pane.code : null,
      processExitSignal: s.live && s.pane.dead && s.pane.signal ? (SIGNAL_NAMES.get(s.pane.signal) ?? String(s.pane.signal)) : null,
    };
  }

  private emitSession(s: LiveSession): void {
    // Už odebraná relace (terminate) nesmí „ožít“ v klientech pozdní událostí, např. z onPtyExit.
    if (this.sessions.get(s.rec.id) !== s) return;
    this.emit('session', this.info(s));
  }

  async list(projectId?: string): Promise<TerminalSessionInfo[]> {
    await this.reconcile(false).catch(() => undefined);
    return [...this.sessions.values()]
      .filter((s) => !projectId || s.rec.projectId === projectId)
      .sort((a, b) => a.rec.createdAt.localeCompare(b.rec.createdAt))
      .map((s) => this.info(s));
  }

  private getLive(id: string): LiveSession {
    const s = this.sessions.get(id);
    if (!s) throw notFound('SESSION_NOT_FOUND', 'Relace neexistuje.');
    return s;
  }

  /* ---------------- mutace ---------------- */

  private requireTmux(): void {
    if (!this.tmuxAvailable) {
      throw new ApiError(503, 'TMUX_UNAVAILABLE', `tmux není k dispozici (${this.tmuxError ?? 'neznámá chyba'}). Nainstaluj ho: sudo apt install tmux`);
    }
  }

  async createShell(
    projectId: string,
    opts: { name?: string; cols?: number; rows?: number; cwd?: string; prefill?: string },
  ): Promise<TerminalSessionInfo> {
    this.requireTmux();
    const root = await this.projects.resolveRoot(projectId);
    let cwd = root;
    if (opts.cwd) {
      // Pracovní adresář jen uvnitř projektu (stejná kontrola jako souborové API).
      const { real } = await new PathGuard(root).resolveRead(opts.cwd);
      if (!(await stat(real)).isDirectory()) throw new ApiError(400, 'NOT_A_DIRECTORY', 'Cesta není adresář.');
      cwd = real;
    }
    const shellName = basename(this.opts.shell);
    const count = [...this.sessions.values()].filter((s) => s.rec.projectId === projectId && s.rec.kind === 'shell').length;
    const name = opts.name ?? `${shellName.charAt(0).toUpperCase()}${shellName.slice(1)}${count ? ` ${count + 1}` : ''}`;
    const info = await this.createSession(projectId, {
      kind: 'shell',
      name,
      cwd,
      cols: opts.cols,
      rows: opts.rows,
      command: [this.opts.shell, '-l'],
      remainOnExit: false,
    });
    if (opts.prefill) void this.prefillWhenReady(info.tmuxName, opts.prefill);
    return info;
  }

  /**
   * Vepíše text do příkazového řádku, až shell vykreslí prompt (obsah panelu se přestane měnit),
   * aby se nezobrazil dvakrát. Enter neposílá – příkaz potvrdí uživatel.
   */
  private async prefillWhenReady(tmuxName: string, text: string): Promise<void> {
    let last = '';
    let stable = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const screen = await this.tmux.capturePlain(tmuxName, 50).catch(() => null);
      if (screen === null) return;
      if (screen.trim() && screen === last) {
        if (++stable >= 2) break;
      } else stable = 0;
      last = screen;
    }
    await this.tmux.sendLiteral(tmuxName, text).catch((err) => log.warn('terminal', `Předvyplnění příkazu selhalo: ${(err as Error).message}`));
  }

  /**
   * Relace pro úlohu (npm skript): příkaz běží přímo v panelu, `remain-on-exit` ponechá log
   * i po skončení procesu. Kontrolu cwd provádí volající (kořen projektu).
   */
  async createRunSession(projectId: string, opts: { name: string; cwd: string; command: string[] }): Promise<TerminalSessionInfo> {
    this.requireTmux();
    return this.createSession(projectId, { kind: 'run', remainOnExit: true, ...opts });
  }

  /**
   * Relace pro AI agenta (CLI v login shellu). `remain-on-exit` ponechá výstup i po skončení CLI,
   * aby bylo vidět proč skončilo. Profil se uloží i do tmux (@wsls_profile) – přežije ztrátu sessions.json.
   */
  async createAgentSession(
    projectId: string,
    opts: { name: string; cwd: string; command: string[]; profileId: string; cols?: number; rows?: number },
  ): Promise<TerminalSessionInfo> {
    this.requireTmux();
    return this.createSession(projectId, { kind: 'agent', remainOnExit: true, ...opts });
  }

  /** Znovu spustí příkaz v existující run relaci (panel musí být mrtvý). */
  async respawnRunSession(id: string, cwd: string, command: string[]): Promise<void> {
    return this.respawnSession(id, 'run', cwd, command);
  }

  /** Znovu spustí příkaz v relaci úlohy/agenta, jejíž proces skončil (výstup se vymaže). */
  async respawnSession(id: string, kind: 'run' | 'agent', cwd: string, command: string[]): Promise<void> {
    const s = this.getLive(id);
    if (s.rec.kind !== kind || !s.live) throw new ApiError(409, 'SESSION_EXITED', 'Relace již neexistuje.');
    this.requireTmux();
    await this.tmux.respawnPane(s.rec.tmuxName, cwd, command, { TERM_PROGRAM: 'wsl-studio' });
    s.pane = ALIVE_PANE();
    s.activityAt = Date.now();
    this.emitSession(s);
  }

  /** Pošle pojmenované klávesy do živé relace (např. Esc pro přerušení agenta). */
  async sendKeys(id: string, keys: string[]): Promise<void> {
    const s = this.getLive(id);
    if (!s.live) throw new ApiError(410, 'SESSION_EXITED', 'Relace již skončila.');
    this.requireTmux();
    await this.tmux.sendKeys(s.rec.tmuxName, keys);
  }

  /** Aktuální informace o relaci (bez dotazu na tmux). */
  get(id: string): TerminalSessionInfo {
    return this.info(this.getLive(id));
  }

  /** tmux název živé relace (pro run manager), nebo null. */
  tmuxNameOf(id: string): string | null {
    const s = this.sessions.get(id);
    return s && s.live ? s.rec.tmuxName : null;
  }

  private async createSession(
    projectId: string,
    o: {
      kind: SessionKind;
      name: string;
      cwd: string;
      cols?: number;
      rows?: number;
      command: string[];
      remainOnExit: boolean;
      profileId?: string;
    },
  ): Promise<TerminalSessionInfo> {
    const liveAll = [...this.sessions.values()].filter((s) => s.live);
    const liveProject = liveAll.filter((s) => s.rec.projectId === projectId);
    if (liveAll.length >= this.opts.limits.maxSessionsTotal) {
      throw new ApiError(429, 'SESSION_LIMIT', `Dosažen limit ${this.opts.limits.maxSessionsTotal} relací celkem.`);
    }
    if (liveProject.length >= this.opts.limits.maxSessionsPerProject) {
      throw new ApiError(429, 'SESSION_LIMIT', `Dosažen limit ${this.opts.limits.maxSessionsPerProject} relací v projektu.`);
    }
    const id = newId(10);
    const rec: SessionRecord = {
      id,
      projectId,
      name: o.name,
      kind: o.kind,
      tmuxName: `wsls_${id}`,
      createdAt: new Date().toISOString(),
      exitCode: null,
      exited: false,
      profileId: o.profileId ?? null,
    };
    const userOptions: Record<string, string> = { '@wsls_id': id, '@wsls_project': projectId, '@wsls_kind': o.kind };
    if (o.profileId) userOptions['@wsls_profile'] = o.profileId;
    try {
      await this.tmux.newSession({
        name: rec.tmuxName,
        cwd: o.cwd,
        cols: o.cols ?? DEFAULT_COLS,
        rows: o.rows ?? DEFAULT_ROWS,
        command: o.command,
        userOptions,
        env: { TERM_PROGRAM: 'wsl-studio' },
        remainOnExit: o.remainOnExit,
      });
    } catch (err) {
      const msg = err instanceof TmuxError ? err.message : (err as Error).message;
      throw new ApiError(500, 'INTERNAL', `Relaci se nepodařilo vytvořit: ${msg}`);
    }
    const s: LiveSession = { rec, live: true, pane: ALIVE_PANE(), activityAt: Date.now(), clients: new Set(), writer: null };
    this.sessions.set(id, s);
    this.persist();
    log.info('terminal', `Vytvořena relace ${rec.tmuxName} (${o.kind}: ${o.name}) v projektu ${projectId}`);
    this.emitSession(s);
    return this.info(s);
  }

  async rename(id: string, name: string): Promise<TerminalSessionInfo> {
    const s = this.getLive(id);
    s.rec.name = name;
    this.persist();
    this.emitSession(s);
    return this.info(s);
  }

  /** Ukončí tmux relaci (procesy dostanou SIGHUP) a odebere ji ze seznamu. */
  async terminate(id: string): Promise<void> {
    const s = this.getLive(id);
    if (s.live) {
      this.requireTmux();
      await this.tmux.killSession(s.rec.tmuxName);
    }
    for (const c of [...s.clients]) {
      this.send(c, { type: 'exit', code: null });
      this.dropClient(s, c, CLOSE.sessionExited, 'Relace byla ukončena.');
    }
    this.sessions.delete(id);
    this.persist();
    log.info('terminal', `Ukončena relace ${s.rec.tmuxName}`);
    this.emit('removed', { sessionId: id, projectId: s.rec.projectId });
  }

  /** Ukončí všechny relace projektu (při odebrání projektu, pokud si to uživatel zvolí). */
  async terminateProject(projectId: string): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (s.rec.projectId === projectId) await this.terminate(s.rec.id);
    }
  }

  async capture(id: string, lines: number): Promise<string> {
    const s = this.getLive(id);
    if (!s.live) throw new ApiError(410, 'SESSION_EXITED', 'Relace již skončila.');
    this.requireTmux();
    return this.tmux.capturePane(s.rec.tmuxName, lines);
  }

  /* ---------------- WebSocket klienti ---------------- */

  /** Připojí WS klienta k relaci. Volá se po úspěšné autorizaci handshaku. */
  attach(id: string, ws: WebSocket, cols?: number, rows?: number): void {
    const s = this.sessions.get(id);
    if (!s || !s.live) {
      sendRaw(ws, { type: 'error', code: 'SESSION_NOT_FOUND', message: 'Relace již neexistuje.' });
      ws.close(s ? CLOSE.sessionExited : CLOSE.sessionNotFound, 'session not found');
      return;
    }
    if (!getPty()) {
      sendRaw(ws, { type: 'error', code: 'PTY_UNAVAILABLE', message: 'node-pty není k dispozici – viz stav backendu.' });
      ws.close(CLOSE.ptyUnavailable, 'pty unavailable');
      return;
    }
    if (s.clients.size >= this.opts.limits.maxClientsPerSession) {
      sendRaw(ws, { type: 'error', code: 'SESSION_LIMIT', message: 'K relaci je připojeno příliš mnoho oken.' });
      ws.close(CLOSE.tooManyClients, 'too many clients');
      return;
    }
    const c: Client = {
      id: ++this.clientSeq,
      ws,
      role: s.writer ? 'observer' : 'writer',
      pty: null,
      gen: 0,
      cols: cols ?? DEFAULT_COLS,
      rows: rows ?? DEFAULT_ROWS,
      unacked: 0,
      paused: false,
      ready: false,
      pendingInput: [],
      pendingLen: 0,
      out: [],
      outLen: 0,
      flushTimer: null,
      closed: false,
    };
    s.clients.add(c);
    if (c.role === 'writer') s.writer = c;

    ws.on('message', (data, isBinary) => this.onMessage(s, c, data, isBinary));
    ws.on('close', () => this.dropClient(s, c));
    ws.on('error', () => this.dropClient(s, c));

    try {
      this.spawnPty(s, c);
    } catch (err) {
      log.error('terminal', `Spuštění tmux klienta selhalo: ${(err as Error).message}`);
      this.send(c, { type: 'error', code: 'PTY_UNAVAILABLE', message: 'Nepodařilo se připojit k relaci.' });
      this.dropClient(s, c, CLOSE.ptyUnavailable, 'attach failed');
      return;
    }
    this.send(c, { type: 'status', state: 'attached', role: c.role });
    this.emitSession(s);
  }

  private spawnPty(s: LiveSession, c: Client): void {
    const ptyMod = getPty();
    if (!ptyMod) throw new Error('node-pty není načten');
    if (c.pty) {
      const old = c.pty;
      c.pty = null;
      try {
        old.kill('SIGHUP');
      } catch {
        /* proces už neběží */
      }
    }
    const gen = ++c.gen;
    const p = ptyMod.spawn('tmux', this.tmux.attachArgs(s.rec.tmuxName, c.role === 'observer'), {
      name: 'xterm-256color',
      cols: c.cols,
      rows: c.rows,
      cwd: homedir(),
      env: { ...this.tmux.clientEnv, TERM: 'xterm-256color' } as Record<string, string>,
      encoding: 'utf8',
    });
    c.pty = p;
    c.paused = false;
    c.ready = false;
    p.onData((d) => {
      if (gen !== c.gen || c.closed) return;
      if (!c.ready) {
        c.ready = true;
        const pending = c.pendingInput.join('');
        c.pendingInput = [];
        c.pendingLen = 0;
        if (pending && c.role === 'writer') p.write(pending);
      }
      this.enqueue(s, c, d);
    });
    p.onExit((e) => {
      if (gen !== c.gen || c.closed) return;
      void this.onPtyExit(s, c, e);
    });
  }

  /** tmux klient skončil sám od sebe – relace skončila, nebo byl klient odpojen jinak. */
  private async onPtyExit(s: LiveSession, c: Client, e: { exitCode: number; signal?: number }): Promise<void> {
    this.flush(s, c);
    let exists = false;
    try {
      exists = await this.tmux.hasSession(s.rec.tmuxName);
    } catch {
      exists = false;
    }
    // Mezitím odebráno přes terminate() – to už klienty odpojilo a poslalo session-removed.
    if (this.sessions.get(s.rec.id) !== s) return;
    if (!exists) {
      if (!s.rec.exited) {
        s.rec.exited = true;
        s.live = false;
        this.persist();
      }
      for (const other of [...s.clients]) {
        this.send(other, { type: 'exit', code: s.rec.exitCode });
        this.dropClient(s, other, CLOSE.sessionExited, 'session exited');
      }
      this.emitSession(s);
    } else {
      log.warn('terminal', `tmux klient relace ${s.rec.tmuxName} skončil (kód ${e.exitCode}, signál ${e.signal ?? '-'}), relace běží dál.`);
      this.send(c, { type: 'error', code: 'CLIENT_LOST', message: 'Spojení s relací bylo přerušeno.' });
      this.dropClient(s, c, CLOSE.clientLost, 'tmux client exited');
    }
  }

  private onMessage(s: LiveSession, c: Client, data: RawData, isBinary: boolean): void {
    if (c.closed) return;
    if (isBinary) {
      this.dropClient(s, c, CLOSE.protocol, 'binary frames not accepted');
      return;
    }
    let parsed: TerminalClientMessage;
    try {
      const res = TerminalClientMessage.safeParse(JSON.parse(data.toString()));
      if (!res.success) {
        this.send(c, { type: 'error', code: 'BAD_REQUEST', message: 'Neplatná zpráva.' });
        return;
      }
      parsed = res.data;
    } catch {
      this.send(c, { type: 'error', code: 'BAD_REQUEST', message: 'Neplatný JSON.' });
      return;
    }
    switch (parsed.type) {
      case 'input':
        if (c.role !== 'writer') break;
        if (c.ready) c.pty?.write(parsed.data);
        else if (c.pendingLen + parsed.data.length <= PENDING_INPUT_MAX) {
          c.pendingInput.push(parsed.data);
          c.pendingLen += parsed.data.length;
        }
        break;
      case 'resize':
        c.cols = parsed.cols;
        c.rows = parsed.rows;
        // Observer má ignore-size, takže jeho velikost tmux pro okno nepoužije.
        try {
          c.pty?.resize(parsed.cols, parsed.rows);
        } catch {
          /* PTY mezitím skončil */
        }
        break;
      case 'ack':
        c.unacked = Math.max(0, c.unacked - parsed.bytes);
        if (c.paused && c.unacked < FLOW_CONTROL.lowWaterBytes) {
          c.paused = false;
          c.pty?.resume();
        }
        break;
      case 'takeover':
        this.takeover(s, c);
        break;
      case 'detach':
        this.dropClient(s, c, CLOSE.normal, 'detach');
        break;
    }
  }

  private takeover(s: LiveSession, c: Client): void {
    if (c.role === 'writer') return;
    const prev = s.writer;
    c.role = 'writer';
    s.writer = c;
    this.spawnPty(s, c);
    this.send(c, { type: 'status', state: 'attached', role: 'writer' });
    if (prev && prev !== c && !prev.closed) {
      prev.role = 'observer';
      this.spawnPty(s, prev);
      this.send(prev, { type: 'status', state: 'attached', role: 'observer' });
    }
    log.info('terminal', `Převzetí vstupu relace ${s.rec.tmuxName}`);
  }

  private enqueue(s: LiveSession, c: Client, d: string): void {
    c.out.push(d);
    c.outLen += d.length;
    if (c.outLen >= FLUSH_BYTES) this.flush(s, c);
    else if (!c.flushTimer) c.flushTimer = setTimeout(() => this.flush(s, c), FLUSH_MS);
  }

  private flush(s: LiveSession, c: Client): void {
    if (c.flushTimer) {
      clearTimeout(c.flushTimer);
      c.flushTimer = null;
    }
    if (!c.outLen || c.closed) return;
    const buf = Buffer.from(c.out.join(''), 'utf8');
    c.out = [];
    c.outLen = 0;
    if (c.ws.readyState !== c.ws.OPEN) return;
    c.ws.send(buf, { binary: true });
    c.unacked += buf.length;
    s.activityAt = Date.now();
    if (!c.paused && c.unacked > FLOW_CONTROL.highWaterBytes) {
      c.paused = true;
      c.pty?.pause();
    }
    if (c.ws.bufferedAmount > MAX_WS_BUFFERED) {
      this.send(c, { type: 'error', code: 'SLOW_CLIENT', message: 'Klient nestíhá přijímat výstup, spojení bylo ukončeno.' });
      this.dropClient(s, c, CLOSE.slowClient, 'slow client');
    }
  }

  private send(c: Client, msg: TerminalServerMessage): void {
    if (!c.closed) sendRaw(c.ws, msg);
  }

  /** Odpojí klienta: ukončí jeho tmux klienta (detach), relace běží dál. */
  private dropClient(s: LiveSession, c: Client, code?: number, reason?: string): void {
    if (c.closed) return;
    c.closed = true;
    c.gen++;
    if (c.flushTimer) clearTimeout(c.flushTimer);
    if (c.pty) {
      try {
        c.pty.kill('SIGHUP');
      } catch {
        /* už neběží */
      }
      c.pty = null;
    }
    s.clients.delete(c);
    if (s.writer === c) s.writer = null;
    if (code !== undefined && (c.ws.readyState === c.ws.OPEN || c.ws.readyState === c.ws.CONNECTING)) {
      c.ws.close(code, reason);
    }
    this.emitSession(s);
  }
}

function sendRaw(ws: WebSocket, msg: TerminalServerMessage): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}
