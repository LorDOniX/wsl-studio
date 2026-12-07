/**
 * Jednoduchý aplikační logger (čas, úroveň, zdroj). Nikdy do něj nepsat tokeny,
 * cookie ani prostředí procesů. Záznamy drží i v omezeném ring bufferu pro panel Výstup.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  ts: string;
  level: LogLevel;
  source: string;
  message: string;
}

const RING_SIZE = 2000;
const ring: LogEntry[] = [];
const listeners = new Set<(e: LogEntry) => void>();
let quiet = false;

/** Redakce zjevných tajemství v textu (token/ticket v URL, Bearer, cookie). */
export function redact(text: string): string {
  return text
    .replace(/(token|ticket|session|password|passwd|secret)=([^&\s#]+)/gi, '$1=[redacted]')
    .replace(/#token=[^\s]+/g, '#token=[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/g, '$1[redacted]');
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
  const entry: LogEntry = { ts: new Date().toISOString(), level, source, message: redact(message) };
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
