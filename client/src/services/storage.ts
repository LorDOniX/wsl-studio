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

const timers = new Map<string, number>();

/** Uloží hodnotu s debounce (ms). */
export function savePref(key: string, value: unknown, debounceMs = 250): void {
  const prev = timers.get(key);
  if (prev) clearTimeout(prev);
  timers.set(
    key,
    window.setTimeout(() => {
      timers.delete(key);
      try {
        localStorage.setItem(PREFIX + key, JSON.stringify(value));
      } catch {
        /* plné úložiště – ignorovat */
      }
    }, debounceMs),
  );
}
