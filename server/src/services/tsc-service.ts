import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { TscDiagnostic, TscInfo, TscRun } from '@wsls/shared';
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
export async function resolveTypescript(root: string): Promise<{ version: string; bin: string } | null> {
  try {
    const pkgPath = createRequire(join(root, '__wsls__.js')).resolve('typescript/package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version !== 'string') return null;
    return { version: pkg.version.slice(0, 40), bin: join(dirname(pkgPath), 'bin', 'tsc') };
  } catch {
    return null;
  }
}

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
    return { typescript: ts?.version ?? null, configs, defaultConfigs: await this.defaultConfigs(root, configs), run: this.runs.get(projectId) ?? null };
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

  /** tsconfig.json; je-li „solution“ (prázdné files + references), jeho reference – jinak by tsc nic nezkontroloval. */
  private async defaultConfigs(root: string, configs: string[]): Promise<string[]> {
    if (!configs.includes('tsconfig.json')) return configs.slice(0, 1);
    try {
      const cfg = JSON.parse(stripJsonc(await readFile(join(root, 'tsconfig.json'), 'utf8'))) as {
        files?: unknown;
        include?: unknown;
        references?: { path?: unknown }[];
      };
      const solution = Array.isArray(cfg.files) && cfg.files.length === 0 && !cfg.include && Array.isArray(cfg.references) && cfg.references.length > 0;
      if (!solution) return ['tsconfig.json'];
      const refs: string[] = [];
      for (const r of cfg.references!) {
        if (typeof r?.path !== 'string') continue;
        let p = posix.normalize(r.path.replace(/\\/g, '/'));
        if (!p.endsWith('.json')) p = posix.join(p, 'tsconfig.json');
        if (p.startsWith('../') || p.startsWith('/')) continue;
        if (
          await this.safeConfig(root, p).then(
            () => true,
            () => false,
          )
        )
          refs.push(p);
      }
      return refs.length ? refs : ['tsconfig.json'];
    } catch {
      return ['tsconfig.json'];
    }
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

  async start(projectId: string, configs?: string[]): Promise<TscRun> {
    if (this.active.has(projectId)) throw new ApiError(409, 'TSC_RUNNING', 'Kontrola TypeScriptu už běží.');
    const root = await this.projects.resolveRoot(projectId);
    const ts = await resolveTypescript(root);
    if (!ts) {
      throw new ApiError(409, 'TYPESCRIPT_NOT_FOUND', 'Projekt nemá nainstalovaný TypeScript (node_modules/typescript) – spusť npm install.');
    }
    const list = configs?.length ? configs : await this.defaultConfigs(root, await this.listConfigs(root));
    if (!list.length) throw new ApiError(404, 'NOT_FOUND', 'Projekt nemá tsconfig.json.');
    for (const c of list) await this.safeConfig(root, c);

    const run: TscRun = {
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
    void this.execute(projectId, root, ts.bin, run, act);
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

  private async execute(projectId: string, root: string, bin: string, run: TscRun, act: Active): Promise<void> {
    const started = Date.now();
    const seen = new Set<string>();
    const diagnostics: TscDiagnostic[] = [];
    let truncated = false;
    let failure: string | null = null;
    try {
      for (const cfg of run.configs) {
        if (act.cancelled) break;
        const res = await this.runOne(root, bin, cfg, act, started);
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
    if (done.state === 'cancelled') this.output.add(projectId, 'info', 'tsc', `Kontrola TypeScriptu zrušena (${cfgs}).`);
    else if (done.state === 'failed') this.output.add(projectId, 'error', 'tsc', `Kontrola TypeScriptu selhala (${cfgs}): ${failure}`);
    else if (done.state === 'ok') this.output.add(projectId, 'info', 'tsc', `tsc --noEmit: bez chyb (${cfgs}, ${secs} s, TypeScript ${run.version}).`);
    else {
      const warns = diagnostics.length - errors;
      this.output.add(projectId, errors ? 'warn' : 'info', 'tsc', `tsc --noEmit: ${errors} chyb${warns ? `, ${warns} varování` : ''} (${cfgs}, ${secs} s).`);
    }
    log.info('tsc', `Kontrola ${projectId}: ${done.state}, ${diagnostics.length} diagnostik`);
  }

  private runOne(
    root: string,
    bin: string,
    cfg: string,
    act: Active,
    started: number,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bin, '--noEmit', '--pretty', 'false', '-p', cfg], {
        cwd: root,
        env: sanitizedEnv(),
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
