import { spawn } from 'node:child_process';
import { ApiError } from '../errors.js';
import { redact } from '../log.js';
import { sanitizedEnv } from './tmux.js';

/* ---------------- spouštění gitu ---------------- */

export interface GitRunOptions {
  cwd: string;
  /** data na stdin (jinak je stdin zavřený – git se nemůže na nic ptát) */
  stdin?: string;
  timeoutMs?: number;
  /** limit stdout; po překročení se proces ukončí a výsledek má `truncated` */
  maxBytes?: number;
  /** síťová operace (fetch/pull/push): SSH v dávkovém režimu, delší timeout */
  network?: boolean;
  /** jen čtení: GIT_OPTIONAL_LOCKS=0 (status nezapisuje index, nekonkuruje agentům o index.lock) */
  readOnly?: boolean;
  /**
   * Bez GIT_LITERAL_PATHSPECS – jen pro příkazy, které interně používají „magické“ pathspecy
   * (`git stash -u` volá clean s `:/`; s doslovnými pathspecy nesledované soubory uloží, ale nesmaže).
   * Případné cesty pak musí mít explicitní `:(literal)`.
   */
  magicPathspecs?: boolean;
}

export interface GitRunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const NETWORK_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/** Proměnné, které by gitu změnily repozitář nebo ho nechaly čekat na interaktivní přihlášení. */
const ENV_DROP = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
];

export function gitEnv(
  opts: { network?: boolean; readOnly?: boolean; magicPathspecs?: boolean } = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = sanitizedEnv(base);
  for (const k of ENV_DROP) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('VSCODE_GIT_')) delete env[k];
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0',
    // Git Credential Manager (i z Windows) se nesmí ptát v okně – přihlášení patří do terminálu.
    GCM_INTERACTIVE: 'never',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: ':',
    GIT_MERGE_AUTOEDIT: 'no',
    // Názvy s *, ?, [ ] a : se berou doslova, ne jako vzory.
    GIT_LITERAL_PATHSPECS: '1',
    // Hlášky gitu anglicky (rozpoznávání chyb), ale UTF-8.
    LC_ALL: 'C.UTF-8',
    LANG: 'C.UTF-8',
  });
  if (opts.readOnly) env.GIT_OPTIONAL_LOCKS = '0';
  if (opts.magicPathspecs) delete env.GIT_LITERAL_PATHSPECS;
  if (opts.network) {
    const ssh = base.GIT_SSH_COMMAND?.trim() || 'ssh';
    env.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  }
  return env;
}

export function runGit(args: string[], o: GitRunOptions): Promise<GitRunResult> {
  const timeoutMs = o.timeoutMs ?? (o.network ? NETWORK_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'core.pager=cat', ...args], {
      cwd: o.cwd,
      env: gitEnv(o),
      stdio: [o.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      shell: false,
      // vlastní skupina procesů → při timeoutu se ukončí i ssh / hooky
      detached: true,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let done = false;
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        /* už neběží */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 2000).unref();
    }, timeoutMs);
    child.stdout!.on('data', (d: Buffer) => {
      if (truncated) return;
      bytes += d.length;
      if (bytes > maxBytes) {
        truncated = true;
        chunks.push(d.subarray(0, d.length - (bytes - maxBytes)));
        killGroup('SIGTERM');
        return;
      }
      chunks.push(d);
    });
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr += d.toString('utf8');
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') reject(new ApiError(503, 'GIT_UNAVAILABLE', 'Git není nainstalován (sudo apt install git).'));
      else reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr: stderr.slice(0, MAX_STDERR), truncated, timedOut });
    });
    if (o.stdin !== undefined) {
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(o.stdin);
    }
  });
}

/* ---------------- porcelain v2 ---------------- */

export interface RawStatusEntry {
  kind: '1' | '2' | 'u' | '?';
  /** XY: X = index, Y = pracovní strom ('.' = beze změny) */
  xy: string;
  submodule: boolean;
  path: string;
  origPath: string | null;
}

export interface RawStatus {
  oid: string | null;
  initial: boolean;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  entries: RawStatusEntry[];
}

/** Rozdělí řádek na `n` polí oddělených mezerou a zbytek (cesta může obsahovat mezery). */
function fields(line: string, n: number): { parts: string[]; rest: string } | null {
  const parts: string[] = [];
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const sp = line.indexOf(' ', pos);
    if (sp < 0) return null;
    parts.push(line.slice(pos, sp));
    pos = sp + 1;
  }
  return { parts, rest: line.slice(pos) };
}

/** Parser `git status --porcelain=v2 --branch -z`. Neznámé záznamy ignoruje. */
export function parseStatusV2(out: string): RawStatus {
  const res: RawStatus = { oid: null, initial: false, head: null, upstream: null, ahead: null, behind: null, entries: [] };
  const tokens = out.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!t) continue;
    if (t.startsWith('# ')) {
      const [key, ...vals] = t.slice(2).split(' ');
      const val = vals.join(' ');
      if (key === 'branch.oid') {
        res.initial = val === '(initial)';
        res.oid = res.initial ? null : val;
      } else if (key === 'branch.head') res.head = val === '(detached)' ? null : val;
      else if (key === 'branch.upstream') res.upstream = val;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(val);
        if (m) {
          res.ahead = Number(m[1]);
          res.behind = Number(m[2]);
        }
      }
      continue;
    }
    const type = t[0];
    if (type === '1') {
      const f = fields(t, 8);
      if (f) res.entries.push({ kind: '1', xy: f.parts[1]!, submodule: f.parts[2]![0] === 'S', path: f.rest, origPath: null });
    } else if (type === '2') {
      const f = fields(t, 9);
      const orig = tokens[++i] ?? null;
      if (f) res.entries.push({ kind: '2', xy: f.parts[1]!, submodule: f.parts[2]![0] === 'S', path: f.rest, origPath: orig });
    } else if (type === 'u') {
      const f = fields(t, 10);
      if (f) res.entries.push({ kind: 'u', xy: f.parts[1]!, submodule: f.parts[2]![0] === 'S', path: f.rest, origPath: null });
    } else if (type === '?') {
      res.entries.push({ kind: '?', xy: '??', submodule: false, path: t.slice(2), origPath: null });
    }
    // '!' (ignorované) se nevyžadují
  }
  return res;
}

/* ---------------- chyby ---------------- */

const AUTH_RE =
  /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied \(publickey|Host key verification failed|HTTP Basic: Access denied|Invalid username or password|returned error: 40[13]|Repository not found|access denied/i;

/** Text chyby gitu bez šumu (`hint:` řádky), zkrácený. */
export function gitMessage(r: Pick<GitRunResult, 'stderr' | 'stdout'>): string {
  const text = (r.stderr.trim() || r.stdout.toString('utf8').trim())
    .split('\n')
    .filter((l) => !l.startsWith('hint:'))
    .join('\n')
    .trim();
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

/**
 * Převede neúspěšný běh gitu na srozumitelnou chybu API.
 * `op` je popis pro uživatele (např. „git push“).
 */
export function gitError(op: string, r: GitRunResult): ApiError {
  // výstup gitu může obsahovat URL remote s tokenem
  const msg = redact(gitMessage(r));
  const all = `${r.stderr}\n${r.stdout.toString('utf8')}`;
  if (r.timedOut) return new ApiError(504, 'GIT_FAILED', `${op}: vypršel časový limit, operace byla ukončena.`, { output: msg });
  if (AUTH_RE.test(all)) {
    // 403, ne 401 – 401 znamená vypršelé přihlášení do IDE.
    return new ApiError(
      403,
      'GIT_AUTH_REQUIRED',
      `${op}: vyžaduje přihlášení (nebo k repozitáři nemáš přístup). Přihlas se v terminálu – WSL Studio přihlašovací údaje neukládá.`,
      { output: msg },
    );
  }
  if (/index\.lock'?: File exists|Another git process seems to be running/.test(all)) {
    return new ApiError(
      409,
      'GIT_LOCKED',
      `${op}: s repozitářem právě pracuje jiný proces Gitu (index.lock). Zkus to za chvíli; pokud žádný git neběží, smaž .git/index.lock v terminálu.`,
      { output: msg },
    );
  }
  if (/Please tell me who you are|unable to auto-detect email address|empty ident name/.test(all)) {
    return new ApiError(
      400,
      'GIT_IDENTITY_MISSING',
      'Git nezná tvé jméno a e-mail. Nastav je v terminálu: git config --global user.name "Jméno" a git config --global user.email "email@example.com".',
      { output: msg },
    );
  }
  if (/nothing to commit|no changes added to commit|nothing added to commit/.test(all)) {
    return new ApiError(409, 'NOTHING_TO_COMMIT', 'Nic není připraveno k commitu (stage).', { output: msg });
  }
  if (/has no upstream branch|no upstream configured|There is no tracking information/.test(all)) {
    return new ApiError(409, 'GIT_NO_UPSTREAM', `${op}: větev nemá nastavený upstream.`, { output: msg });
  }
  if (/\[rejected\]|Updates were rejected|failed to push some refs/.test(all) && /fetch first|non-fast-forward|behind/.test(all)) {
    return new ApiError(409, 'GIT_FAILED', `${op}: odmítnuto – vzdálená větev obsahuje commity, které lokálně nemáš. Nejdřív stáhni změny (pull).`, {
      output: msg,
    });
  }
  if (/Not possible to fast-forward|diverging branches|Diverging branches/.test(all)) {
    return new ApiError(
      409,
      'GIT_FAILED',
      `${op}: lokální a vzdálená větev se rozešly, fast-forward není možný. Sluč nebo rebasuj je ručně v terminálu.`,
      { output: msg },
    );
  }
  if (/would be overwritten by (merge|checkout)|Please commit your changes or stash them/.test(all)) {
    return new ApiError(409, 'GIT_FAILED', `${op}: neuložené (necommitnuté) změny by se přepsaly. Nejdřív je commitni nebo odlož (stash).`, {
      output: msg,
    });
  }
  return new ApiError(422, 'GIT_FAILED', `${op} selhal: ${msg.split('\n').slice(-3).join(' ') || `kód ${r.code}`}`, { output: msg });
}

/** Výstup pro uživatele (stdout + stderr), zkrácený od začátku – podstatný bývá konec. */
export function gitOutput(r: GitRunResult, max = 4000): string {
  const text = [r.stdout.toString('utf8').trim(), r.stderr.trim()].filter(Boolean).join('\n');
  return text.length > max ? `…${text.slice(-max)}` : text;
}
