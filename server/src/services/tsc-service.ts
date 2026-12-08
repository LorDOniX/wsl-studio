import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { TscDiagnostic, TscInfo, TscMode, TscRun } from '@wsls/shared';
import { ApiError } from '../errors.js';
import { log } from '../log.js';
import type { OutputLog } from './output-log.js';
import type { ProjectService } from './project-service.js';
import { sanitizedEnv } from './tmux.js';

const TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_DIAGNOSTICS = 5000;
const CONFIG_RE = /^tsconfig(\.[\w.-]+)?\.json$/;

/** JSON s komentáři a koncovými čárkami (tsconfig) → JSON. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // koncové čárky před } a ]
  return out.replace(/,(\s*[}\]])/g, '$1');
}

const LOC_RE = /^(.+?)\((\d+),(\d+)\): (error|warning|message) (TS\d+): (.*)$/;
const GLOBAL_RE = /^(error|warning|message) (TS\d+): (.*)$/;

/** Výstup `tsc --pretty false` → diagnostiky. Pokračovací (odsazené) řádky patří k předchozí zprávě. */
export function parseTscOutput(output: string, root: string): TscDiagnostic[] {
  const list: TscDiagnostic[] = [];
  let last: TscDiagnostic | null = null;
  for (const raw of output.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let m = LOC_RE.exec(raw);
    if (m) {
      const file = m[1]!;
      last = {
        path: projectPath(file, root),
        file,
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[4] === 'error' ? 'error' : 'warning',
        code: m[5]!,
        message: m[6]!,
      };
      list.push(last);
      continue;
    }
    m = GLOBAL_RE.exec(raw);
    if (m) {
      last = { path: null, file: null, line: 0, col: 0, severity: m[1] === 'error' ? 'error' : 'warning', code: m[2]!, message: m[3]! };
      list.push(last);
      continue;
    }
    if (last && /^\s/.test(raw)) last.message += '\n' + raw.trimEnd();
  }
  return list;
}

/** Cesta z výstupu tsc (relativní k cwd = kořen projektu, případně absolutní) → cesta v projektu, nebo null mimo projekt. */
function projectPath(file: string, root: string): string | null {
  const rel = isAbsolute(file) ? relative(root, file) : file;
  const norm = posix.normalize(rel.split(sep).join('/'));
  if (!norm || norm === '.' || norm.startsWith('../') || norm === '..' || norm.startsWith('/')) return null;
  return norm;
}

/** TypeScript dostupný z projektu (stejné hledání jako `require` z kořene projektu, tedy i vytažený do nadřazeného node_modules). */
export async function resolveTypescript(root: string): Promise<{ version: string; bin: string; dir: string } | null> {
  try {
    const pkgPath = createRequire(join(root, '__wsls__.js')).resolve('typescript/package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version !== 'string') return null;
    return { version: pkg.version.slice(0, 40), bin: join(dirname(pkgPath), 'bin', 'tsc'), dir: dirname(pkgPath) };
  } catch {
    return null;
  }
}

/**
 * Build režim (jako `tsc -b`) přes API TypeScriptu z projektu: `createSolutionBuilder` sestaví reference v pořadí
 * závislostí, ale všechny výstupy (.js, .d.ts, .tsbuildinfo) zapisuje jen do paměti – na disk projektu se nic nezapíše.
 * `tsc -b --noEmit` to neumí (TS6310 u referencí a zapisuje .tsbuildinfo); `tsc --noEmit -p` zase u neposestavených
 * referencí hlásí jen TS6305. Výstup je ve formátu `--pretty false` (parseTscOutput). Kód 0 = bez diagnostik,
 * 1 = diagnostiky, 3 = build selhal bez diagnostik.
 */
export const BUILD_SCRIPT = `
const ts = require(process.env.WSLS_TS_DIR);
const root = process.cwd();
const mem = new Map();
const dirs = new Set();
const real = ts.sys;
const keep = /\\.(d\\.[cm]?ts|tsbuildinfo|json)$/;
const sys = Object.assign({}, real, {
  writeFile(p, text) {
    mem.set(p, { text: keep.test(p) ? text : '', mtime: new Date() });
    for (let d = p.slice(0, p.lastIndexOf('/')); d && !dirs.has(d); d = d.slice(0, d.lastIndexOf('/'))) dirs.add(d);
  },
  readFile(p, enc) { const m = mem.get(p); return m ? m.text : real.readFile(p, enc); },
  fileExists(p) { return mem.has(p) || real.fileExists(p); },
  directoryExists(p) { return dirs.has(p) || real.directoryExists(p); },
  getModifiedTime(p) { const m = mem.get(p); return m ? m.mtime : real.getModifiedTime(p); },
  setModifiedTime(p, t) { const m = mem.get(p); if (m) m.mtime = t; },
  deleteFile(p) { mem.delete(p); },
  createDirectory() {},
});
const fmt = { getCurrentDirectory: () => root, getCanonicalFileName: (f) => f, getNewLine: () => '\\n' };
let count = 0;
const report = (d) => { count++; process.stdout.write(ts.formatDiagnostic(d, fmt)); };
const host = ts.createSolutionBuilderHost(sys, undefined, report, () => {}, () => {});
const status = ts.createSolutionBuilder(host, [process.env.WSLS_TS_CONFIG], {}).build();
if (!count && status !== 0) process.stderr.write('tsc -b skončil stavem ' + status + '\\n');
process.exitCode = count ? 1 : status === 0 ? 0 : 3;
`;

interface Active {
  children: Set<ChildProcess>;
  cancelled: boolean;
}

/**
 * Kontrola typů projektu přes `tsc --noEmit` (TypeScript z node_modules projektu, spuštěný Node backendu, bez shellu).
 * Spouští se jen na pokyn uživatele; výsledek se drží v paměti per projekt a jde do panelu Problémy.
 */
export class TscService extends EventEmitter {
  private runs = new Map<string, TscRun>();
  private active = new Map<string, Active>();

  constructor(
    private readonly projects: ProjectService,
    private readonly output: OutputLog,
  ) {
    super();
  }

  async info(projectId: string): Promise<TscInfo> {
    const root = await this.projects.resolveRoot(projectId);
    const [ts, configs] = await Promise.all([resolveTypescript(root), this.listConfigs(root)]);
    const buildConfigs = await this.buildConfigs(root, configs);
    const def = this.defaults(configs, buildConfigs);
    return {
      typescript: ts?.version ?? null,
      configs,
      buildConfigs,
      defaultMode: def.mode,
      defaultConfigs: def.configs,
      run: this.runs.get(projectId) ?? null,
    };
  }

  private async listConfigs(root: string): Promise<string[]> {
    try {
      const ents = await readdir(root, { withFileTypes: true });
      return ents
        .filter((e) => (e.isFile() || e.isSymbolicLink()) && CONFIG_RE.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => (a === 'tsconfig.json' ? -1 : b === 'tsconfig.json' ? 1 : a.localeCompare(b)));
    } catch {
      return [];
    }
  }

  /** Konfigurace s neprázdnými `references` – u nich má smysl build režim. */
  private async buildConfigs(root: string, configs: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const c of configs) {
      try {
        const cfg = JSON.parse(stripJsonc(await readFile(join(root, c), 'utf8'))) as { references?: unknown };
        if (Array.isArray(cfg.references) && cfg.references.length > 0) out.push(c);
      } catch {
        /* nečitelný tsconfig – nahlásí ho až tsc */
      }
    }
    return out;
  }

  /** tsconfig.json s referencemi (např. „solution“ files: [] + references) → build režim, jinak tsc --noEmit -p. */
  private defaults(configs: string[], buildConfigs: string[]): { mode: TscMode; configs: string[] } {
    const main = configs.includes('tsconfig.json') ? 'tsconfig.json' : configs[0];
    if (!main) return { mode: 'project', configs: [] };
    return { mode: buildConfigs.includes(main) ? 'build' : 'project', configs: [main] };
  }

  /** Konfigurace musí ležet v projektu (i po rozbalení symlinků). */
  private async safeConfig(root: string, rel: string): Promise<string> {
    let real: string;
    try {
      real = await realpath(join(root, rel));
    } catch {
      throw new ApiError(404, 'NOT_FOUND', `Soubor ${rel} neexistuje.`);
    }
    if (!real.startsWith(root + sep)) throw new ApiError(403, 'PATH_OUTSIDE_ROOT', `${rel} leží mimo projekt.`);
    return rel;
  }

  async start(projectId: string, configs?: string[], mode?: TscMode): Promise<TscRun> {
    if (this.active.has(projectId)) throw new ApiError(409, 'TSC_RUNNING', 'Kontrola TypeScriptu už běží.');
    const root = await this.projects.resolveRoot(projectId);
    const ts = await resolveTypescript(root);
    if (!ts) {
      throw new ApiError(409, 'TYPESCRIPT_NOT_FOUND', 'Projekt nemá nainstalovaný TypeScript (node_modules/typescript) – spusť npm install.');
    }
    let list = configs ?? [];
    if (!list.length || !mode) {
      const all = await this.listConfigs(root);
      const def = this.defaults(all, await this.buildConfigs(root, all));
      if (!list.length) list = def.configs;
      mode ??= configs?.length ? 'project' : def.mode;
    }
    if (!list.length) throw new ApiError(404, 'NOT_FOUND', 'Projekt nemá tsconfig.json.');
    for (const c of list) await this.safeConfig(root, c);

    const run: TscRun = {
      mode,
      configs: list,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      state: 'running',
      version: ts.version,
      diagnostics: [],
      truncated: false,
      message: null,
    };
    const act: Active = { children: new Set(), cancelled: false };
    this.active.set(projectId, act);
    this.publish(projectId, run);
    void this.execute(projectId, root, ts, run, act);
    return run;
  }

  cancel(projectId: string): TscRun | null {
    const act = this.active.get(projectId);
    if (act) {
      act.cancelled = true;
      for (const c of act.children) killGroup(c);
    }
    return this.runs.get(projectId) ?? null;
  }

  /** Při vypnutí backendu ukončit běžící kontroly (jsou to děti backendu, ne tmux). */
  closeAll(): void {
    for (const id of this.active.keys()) this.cancel(id);
  }

  private publish(projectId: string, run: TscRun): void {
    this.runs.set(projectId, run);
    this.emit('run', projectId, run);
  }

  private async execute(projectId: string, root: string, ts: { bin: string; dir: string }, run: TscRun, act: Active): Promise<void> {
    const started = Date.now();
    const seen = new Set<string>();
    const diagnostics: TscDiagnostic[] = [];
    let truncated = false;
    let failure: string | null = null;
    // `tsc --noEmit -p` u composite/incremental projektu zapisuje .tsbuildinfo do projektu → přesměrovat do dočasného adresáře
    let tmp: string | null = null;
    try {
      if (run.mode === 'project') tmp = await mkdtemp(join(tmpdir(), 'wsls-tsc-'));
      for (const [i, cfg] of run.configs.entries()) {
        if (act.cancelled) break;
        const res = await this.runOne(root, ts, run.mode, cfg, act, started, tmp ? join(tmp, `${i}.tsbuildinfo`) : null);
        if (act.cancelled) break;
        const found = parseTscOutput(res.stdout, root);
        for (const d of found) {
          const key = `${d.file}:${d.line}:${d.col}:${d.code}:${d.message}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (diagnostics.length >= MAX_DIAGNOSTICS) {
            truncated = true;
            break;
          }
          diagnostics.push(d);
        }
        truncated ||= res.truncated;
        if (res.timedOut) {
          failure = 'Kontrola nedoběhla do 5 minut.';
          break;
        }
        // 0 = bez chyb, 1/2 = nalezené chyby; jinak (nebo chyby bez diagnostik) selhání spuštění
        if (res.signal || (res.code !== 0 && res.code !== 1 && res.code !== 2) || (res.code !== 0 && found.length === 0)) {
          failure = `${cfg}: tsc skončil ${res.signal ? `signálem ${res.signal}` : `kódem ${res.code}`}.\n${tail(res.stderr || res.stdout)}`.trim();
          break;
        }
      }
    } catch (err) {
      failure = `tsc nelze spustit: ${(err as Error).message}`;
    } finally {
      if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    this.active.delete(projectId);
    const errors = diagnostics.filter((d) => d.severity === 'error').length;
    const done: TscRun = {
      ...run,
      finishedAt: new Date().toISOString(),
      state: act.cancelled ? 'cancelled' : failure ? 'failed' : diagnostics.length ? 'errors' : 'ok',
      diagnostics,
      truncated,
      message: failure,
    };
    this.publish(projectId, done);
    const secs = ((Date.now() - started) / 1000).toFixed(1).replace('.', ',');
    const cfgs = run.configs.join(', ');
    const what = run.mode === 'build' ? 'tsc -b (výstupy jen v paměti)' : 'tsc --noEmit';
    if (done.state === 'cancelled') this.output.add(projectId, 'info', 'tsc', `Kontrola TypeScriptu zrušena (${cfgs}).`);
    else if (done.state === 'failed') this.output.add(projectId, 'error', 'tsc', `Kontrola TypeScriptu selhala (${cfgs}): ${failure}`);
    else if (done.state === 'ok') this.output.add(projectId, 'info', 'tsc', `${what}: bez chyb (${cfgs}, ${secs} s, TypeScript ${run.version}).`);
    else {
      const warns = diagnostics.length - errors;
      this.output.add(projectId, errors ? 'warn' : 'info', 'tsc', `${what}: ${errors} chyb${warns ? `, ${warns} varování` : ''} (${cfgs}, ${secs} s).`);
    }
    log.info('tsc', `Kontrola ${projectId}: ${done.state}, ${diagnostics.length} diagnostik`);
  }

  private runOne(
    root: string,
    ts: { bin: string; dir: string },
    mode: TscMode,
    cfg: string,
    act: Active,
    started: number,
    buildInfo: string | null,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }> {
    return new Promise((resolve, reject) => {
      const args =
        mode === 'build'
          ? ['-e', BUILD_SCRIPT]
          : [ts.bin, '--noEmit', '--pretty', 'false', '-p', cfg, ...(buildInfo ? ['--incremental', '--tsBuildInfoFile', buildInfo] : [])];
      const env = mode === 'build' ? { ...sanitizedEnv(), WSLS_TS_DIR: ts.dir, WSLS_TS_CONFIG: cfg } : sanitizedEnv();
      const child = spawn(process.execPath, args, {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      act.children.add(child);
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let timedOut = false;
      const timer = setTimeout(
        () => {
          timedOut = true;
          killGroup(child);
        },
        Math.max(1000, TIMEOUT_MS - (Date.now() - started)),
      );
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (d: string) => {
        if (stdout.length < MAX_OUTPUT) stdout += d;
        else truncated = true;
      });
      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', (d: string) => (stderr = (stderr + d).slice(-8000)));
      child.on('error', (e) => {
        clearTimeout(timer);
        act.children.delete(child);
        reject(e);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        act.children.delete(child);
        resolve({ code, signal, stdout, stderr, truncated, timedOut });
      });
    });
  }
}

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM');
  } catch {
    /* už neběží */
  }
  const pid = child.pid;
  setTimeout(() => {
    try {
      if (pid && child.exitCode === null && child.signalCode === null) process.kill(-pid, 'SIGKILL');
    } catch {
      /* už neběží */
    }
  }, 3000).unref();
}

function tail(text: string): string {
  return text.trim().split('\n').slice(-8).join('\n').slice(-1500);
}
