import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { writePrivateFile } from '../state-store.js';

/**
 * Nízkoúrovňové ovládání vyhrazeného tmux serveru (`tmux -L <socket>`).
 * Vše přes execFile s polem argumentů – žádný shell, žádné skládání řetězců.
 */

export const TMUX_CONF = `# Vygenerováno WSL Studio – neupravovat ručně, při startu se přepíše.
set -g status off
set -g prefix None
set -g prefix2 None
unbind -a
unbind -a -T copy-mode
unbind -a -T copy-mode-vi
set -g escape-time 0
set -g history-limit 10000
set -g default-terminal "tmux-256color"
set -as terminal-features ",xterm-256color:RGB"
set -g set-clipboard on
set -g focus-events on
set -g mouse off
set -g window-size latest
set -g destroy-unattached off
set -g exit-empty on
set -ga terminal-overrides ",xterm*:smcup@:rmcup@"
`;

/** Proměnné prostředí, které se do shellů v relacích nepropouštějí. */
const ENV_DENY_PREFIXES = ['npm_', 'WSL_STUDIO_', 'VITE_', 'VITEST', 'TSX_'];
const ENV_DENY_EXACT = new Set([
  'INIT_CWD',
  'NODE_ENV',
  'NODE_OPTIONS',
  'PORT',
  'TMUX',
  'TMUX_PANE',
  'NODE_PATH',
  'COLOR',
  // Backend spuštěný z relace Claude Code by jinak předal její identitu (a token kanálu) všem terminálům
  // a agentům v IDE – Claude Code by se pak choval jako vnořená relace.
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
]);
const ENV_DENY_SESSION_PREFIXES = ['CLAUDE_CODE_SESSION_', 'CLAUDE_CODE_CHILD_', 'CLAUDE_CODE_MESSAGING_'];

/** Sanitizované prostředí pro tmux server a klienty. */
export function sanitizedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (ENV_DENY_EXACT.has(k)) continue;
    if (ENV_DENY_PREFIXES.some((p) => k.startsWith(p))) continue;
    if (ENV_DENY_SESSION_PREFIXES.some((p) => k.startsWith(p))) continue;
    env[k] = v;
  }
  return env;
}

export interface TmuxSessionRow {
  name: string;
  wslsId: string;
  projectId: string;
  kind: string;
  createdAt: number; // unix s
  activityAt: number; // unix s
  attachedClients: number;
  profile: string;
  /** proces v (aktivním) panelu skončil – u remain-on-exit relací */
  paneDead: boolean;
  paneExitStatus: number | null;
  paneExitSignal: number | null;
}

export interface NewSessionOptions {
  name: string;
  cwd: string;
  cols: number;
  rows: number;
  /** argv příkazu (≥ 2 prvky → tmux spustí přímo bez shellu) */
  command: string[];
  /** uživatelské volby session (@klíč → hodnota) */
  userOptions: Record<string, string>;
  remainOnExit?: boolean;
  env?: Record<string, string>;
}

export interface PaneStatus {
  dead: boolean;
  exitStatus: number | null;
  exitSignal: number | null;
  pid: number | null;
}

export class TmuxError extends Error {
  constructor(
    message: string,
    public readonly kind: 'missing' | 'no-server' | 'no-session' | 'failed',
    public readonly stderr = '',
  ) {
    super(message);
  }
}

const SESSION_NAME_RE = /^wsls_[a-z0-9]{6,32}$/;
const USER_OPTION_RE = /^@wsls_[a-z_]{1,32}$/;

export class Tmux {
  readonly confPath: string;

  constructor(
    readonly socket: string,
    stateDir: string,
    private readonly env: NodeJS.ProcessEnv = sanitizedEnv(),
  ) {
    this.confPath = join(stateDir, 'tmux.conf');
  }

  async writeConf(): Promise<void> {
    await writePrivateFile(this.confPath, TMUX_CONF);
  }

  /** Základní argumenty pro každé volání (socket + konfigurace). */
  baseArgs(): string[] {
    return ['-L', this.socket, '-f', this.confPath];
  }

  run(args: string[], timeoutMs = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'tmux',
        [...this.baseArgs(), ...args],
        { env: this.env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          const e = err as NodeJS.ErrnoException & { code?: unknown };
          if (e.code === 'ENOENT') return reject(new TmuxError('tmux není nainstalován.', 'missing'));
          const se = String(stderr || '');
          if (/no server running|error connecting to|No such file or directory/i.test(se)) {
            return reject(new TmuxError('tmux server neběží.', 'no-server', se));
          }
          if (/can't find session|session not found/i.test(se)) {
            return reject(new TmuxError('tmux relace neexistuje.', 'no-session', se));
          }
          reject(new TmuxError(`tmux selhal: ${se.trim() || e.message}`, 'failed', se));
        },
      );
    });
  }

  async version(): Promise<string> {
    const out = await new Promise<string>((resolve, reject) => {
      execFile('tmux', ['-V'], { timeout: 3000, encoding: 'utf8' }, (err, stdout) => {
        if (err) {
          const e = err as NodeJS.ErrnoException;
          reject(e.code === 'ENOENT' ? new TmuxError('tmux není nainstalován.', 'missing') : err);
        } else resolve(stdout.trim());
      });
    });
    return out;
  }

  /** Seznam relací WSL Studio. Neběžící server = prázdný seznam. */
  async listSessions(): Promise<TmuxSessionRow[]> {
    const fmt = [
      '#{session_name}',
      '#{@wsls_id}',
      '#{@wsls_project}',
      '#{@wsls_kind}',
      '#{session_created}',
      '#{session_activity}',
      '#{session_attached}',
      '#{@wsls_profile}',
      '#{pane_dead}',
      '#{pane_dead_status}',
      '#{pane_dead_signal}',
    ].join('\t');
    let out: string;
    try {
      out = await this.run(['list-sessions', '-F', fmt]);
    } catch (err) {
      if (err instanceof TmuxError && err.kind === 'no-server') return [];
      throw err;
    }
    const rows: TmuxSessionRow[] = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [
        name = '',
        wslsId = '',
        projectId = '',
        kind = '',
        created = '0',
        activity = '0',
        attached = '0',
        profile = '',
        dead = '0',
        deadStatus = '',
        deadSignal = '',
      ] = line.split('\t');
      if (!SESSION_NAME_RE.test(name)) continue;
      rows.push({
        name,
        wslsId,
        projectId,
        kind,
        createdAt: Number(created) || 0,
        activityAt: Number(activity) || 0,
        attachedClients: Number(attached) || 0,
        profile,
        paneDead: dead === '1',
        paneExitStatus: deadStatus === '' ? null : Number(deadStatus),
        paneExitSignal: deadSignal === '' ? null : Number(deadSignal),
      });
    }
    return rows;
  }

  async newSession(o: NewSessionOptions): Promise<void> {
    if (!SESSION_NAME_RE.test(o.name)) throw new Error(`Neplatný název tmux relace: ${o.name}`);
    if (o.command.length < 2) throw new Error('Příkaz relace musí mít alespoň 2 argumenty (přímé spuštění bez shellu).');
    const args = ['new-session', '-d', '-s', o.name, '-c', o.cwd, '-x', String(o.cols), '-y', String(o.rows)];
    for (const [k, v] of Object.entries(o.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Neplatný název proměnné: ${k}`);
      args.push('-e', `${k}=${v}`);
    }
    args.push(...o.command);
    // Volby nastavíme ve stejném volání tmux (oddělovač ';'), aby nevznikla mezera po vytvoření.
    const target = `=${o.name}:`; // dvojtečka = cíl je session (set-option jinak hledá panel)
    for (const [k, v] of Object.entries(o.userOptions)) {
      if (!USER_OPTION_RE.test(k)) throw new Error(`Neplatná uživatelská volba: ${k}`);
      args.push(';', 'set-option', '-t', target, k, v);
    }
    if (o.remainOnExit) args.push(';', 'set-option', '-t', target, 'remain-on-exit', 'on');
    await this.run(args, 10000);
  }

  async hasSession(name: string): Promise<boolean> {
    try {
      await this.run(['has-session', '-t', `=${name}`]);
      return true;
    } catch (err) {
      if (err instanceof TmuxError && (err.kind === 'no-session' || err.kind === 'no-server')) return false;
      throw err;
    }
  }

  async killSession(name: string): Promise<void> {
    try {
      await this.run(['kill-session', '-t', `=${name}`]);
    } catch (err) {
      if (err instanceof TmuxError && (err.kind === 'no-session' || err.kind === 'no-server')) return;
      throw err;
    }
  }

  async setUserOption(name: string, key: string, value: string): Promise<void> {
    if (!USER_OPTION_RE.test(key)) throw new Error(`Neplatná uživatelská volba: ${key}`);
    await this.run(['set-option', '-t', `=${name}:`, key, value]);
  }

  /** Omezená historie panelu (s ANSI escape sekvencemi). */
  async capturePane(name: string, lines: number): Promise<string> {
    const n = Math.max(1, Math.min(lines, 10000));
    return this.run(['capture-pane', '-p', '-e', '-J', '-S', `-${n}`, '-t', `=${name}:`]);
  }

  /** Text panelu bez escape sekvencí (pro hledání URL ve výstupu). */
  async capturePlain(name: string, lines: number): Promise<string> {
    const n = Math.max(1, Math.min(lines, 10000));
    return this.run(['capture-pane', '-p', '-J', '-S', `-${n}`, '-t', `=${name}:`]);
  }

  /** Stav jediného panelu relace (run relace mají jedno okno s jedním panelem). */
  async paneStatus(name: string): Promise<PaneStatus | null> {
    let out: string;
    try {
      out = await this.run(['list-panes', '-t', `=${name}:`, '-F', '#{pane_dead}\t#{pane_dead_status}\t#{pane_dead_signal}\t#{pane_pid}']);
    } catch (err) {
      if (err instanceof TmuxError && (err.kind === 'no-session' || err.kind === 'no-server')) return null;
      throw err;
    }
    const [dead = '0', status = '', signal = '', pid = ''] = (out.split('\n')[0] ?? '').split('\t');
    return {
      dead: dead === '1',
      exitStatus: status === '' ? null : Number(status),
      exitSignal: signal === '' ? null : Number(signal),
      pid: Number(pid) || null,
    };
  }

  /** Pošle klávesu do panelu jako skutečný vstup TTY (např. C-c → SIGINT popředí). */
  async sendKey(name: string, key: 'C-c'): Promise<void> {
    await this.run(['send-keys', '-t', `=${name}:`, key]);
  }

  /** Pošle pojmenované klávesy (např. Escape) jako vstup TTY. Názvy ověřuje volající (allowlist). */
  async sendKeys(name: string, keys: string[]): Promise<void> {
    if (!keys.length) return;
    await this.run(['send-keys', '-t', `=${name}:`, ...keys]);
  }

  /** Vepíše text do panelu jako vstup z klávesnice (doslovně, bez Enter). */
  async sendLiteral(name: string, text: string): Promise<void> {
    await this.run(['send-keys', '-t', `=${name}:`, '-l', '--', text]);
  }

  /** Znovu spustí příkaz v (mrtvém) panelu – log zůstane v jedné relaci. */
  async respawnPane(name: string, cwd: string, command: string[], env: Record<string, string> = {}): Promise<void> {
    if (command.length < 2) throw new Error('Příkaz musí mít alespoň 2 argumenty.');
    // Historii předchozího běhu smazat dřív, než nový proces začne psát.
    const args = ['clear-history', '-t', `=${name}:`, ';', 'respawn-pane', '-t', `=${name}:`, '-c', cwd];
    for (const [k, v] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Neplatný název proměnné: ${k}`);
      args.push('-e', `${k}=${v}`);
    }
    args.push(...command);
    await this.run(args, 10000);
  }

  /** Argumenty pro `tmux attach-session` (spouští node-pty). */
  attachArgs(name: string, readOnly: boolean): string[] {
    const args = [...this.baseArgs(), 'attach-session', '-t', `=${name}`];
    if (readOnly) args.push('-f', 'read-only,ignore-size');
    return args;
  }

  get clientEnv(): NodeJS.ProcessEnv {
    return this.env;
  }
}
