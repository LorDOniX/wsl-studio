import type { z } from 'zod';

/** Verzované klíče v localStorage. Neplatná/zastaralá data se tiše zahodí. */
const PREFIX = 'wsls:v1:';

export function loadPref<T>(key: string, schema: z.ZodType<T>, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw == null) return fallback;
    const res = schema.safeParse(JSON.parse(raw));
    return res.success ? res.data : fallback;
  } catch {
    return fallback;
  }
}

const pending = new Map<string, { timer: number; value: unknown }>();

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* plné úložiště – ignorovat */
  }
}

/** Uloží hodnotu s debounce (ms). */
export function savePref(key: string, value: unknown, debounceMs = 250): void {
  const prev = pending.get(key);
  if (prev) clearTimeout(prev.timer);
  const timer = window.setTimeout(() => {
    pending.delete(key);
    write(key, value);
  }, debounceMs);
  pending.set(key, { timer, value });
}

/** Zapíše všechny odložené hodnoty hned (zavření/reload stránky). */
export function flushPrefs(): void {
  for (const [key, { timer, value }] of pending) {
    clearTimeout(timer);
    write(key, value);
  }
  pending.clear();
}

window.addEventListener('pagehide', flushPrefs);
