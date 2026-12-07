/** Omezený exponenciální backoff s jitterem ±20 %. */
export const BACKOFF = { baseMs: 500, maxMs: 10_000, maxAttempts: 10 } as const;

export function backoffDelay(attempt: number): number {
  const raw = Math.min(BACKOFF.maxMs, BACKOFF.baseMs * 2 ** attempt);
  const jitter = raw * 0.2 * (Math.random() * 2 - 1);
  return Math.round(raw + jitter);
}
