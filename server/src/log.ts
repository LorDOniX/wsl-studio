/**
 * Jednoduchý aplikační logger (čas, úroveň, zdroj). Nikdy do něj nepsat tokeny,
 * cookie ani prostředí procesů. Záznamy drží i v omezeném ring bufferu pro panel Výstup.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  seq: number;
  ts: string;
  level: LogLevel;
  source: string;
  message: string;
}

const RING_SIZE = 2000;
const ring: LogEntry[] = [];
const listeners = new Set<(e: LogEntry) => void>();
let quiet = false;
let seq = 0;

const SECRET_ENV_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|PSW|API_?KEY|PRIVATE_KEY|CREDENTIAL|AUTH)/i;
const TOKEN_PATTERNS: RegExp[] = [
  /\bglpat-[A-Za-z0-9_-]{16,}/g, // GitLab
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g, // Anthropic
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI a podobné
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

/** Hodnoty proměnných prostředí, jejichž název naznačuje tajemství (tokeny z env se nesmí objevit v UI ani logu). */
function secretEnvValues(): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 8 && SECRET_ENV_RE.test(k) && !/^(\/|~)/.test(v)) out.push(v);
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * Redakce zjevných tajemství v textu: token/heslo v query, přihlašovací údaje v URL, Bearer/Authorization,
 * známé formáty tokenů a hodnoty tajných proměnných prostředí backendu.
 */
export function redact(text: string): string {
  let out = text
    .replace(/(token|ticket|session|password|passwd|secret|api[_-]?key|access[_-]?key)=([^&\s#]+)/gi, '$1=[redacted]')
    .replace(/#token=[^\s]+/g, '#token=[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/g, '$1[redacted]')
    .replace(/((?:proxy-)?authorization\s*:\s*)(?:[A-Za-z]+\s+)?\S+/gi, '$1[redacted]')
    .replace(/((?:private-token|x-[a-z-]*token|x-api-key)\s*:\s*)\S+/gi, '$1[redacted]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[redacted]@');
  for (const re of TOKEN_PATTERNS) out = out.replace(re, '[redacted]');
  for (const v of secretEnvValues()) if (out.includes(v)) out = out.split(v).join('[redacted]');
  return out;
}

export function setQuiet(value: boolean): void {
  quiet = value;
}

export function onLog(fn: (e: LogEntry) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function recentLogs(): LogEntry[] {
  return ring.slice();
}

function write(level: LogLevel, source: string, message: string): void {
  const entry: LogEntry = { seq: ++seq, ts: new Date().toISOString(), level, source, message: redact(message) };
  ring.push(entry);
  if (ring.length > RING_SIZE) ring.shift();
  for (const fn of listeners) fn(entry);
  if (quiet && level !== 'error') return;
  const line = `${entry.ts.slice(11, 19)} ${level.toUpperCase().padEnd(5)} [${source}] ${entry.message}`;
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

export const log = {
  debug: (source: string, message: string) => {
    if (process.env.WSL_STUDIO_DEBUG) write('debug', source, message);
  },
  info: (source: string, message: string) => write('info', source, message),
  warn: (source: string, message: string) => write('warn', source, message),
  error: (source: string, message: string) => write('error', source, message),
};
