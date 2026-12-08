import type { ApiErrorBody, ErrorCode } from '@wsls/shared';

/** Chyba z API s kódem a českou zprávou ze serveru. */
export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode | 'NETWORK',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();

/** Zavolá se při jakékoli odpovědi 401 (vypršelá / zrušená session). */
export function onUnauthorized(fn: Listener): () => void {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

/**
 * Volání API stejného originu. Mutace nesou hlavičku X-WSL-Studio a JSON tělo
 * (vynutí CORS preflight – cizí originy tak nemohou poslat ani "simple" požadavek).
 */
export async function api<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const init: RequestInit = { method, headers, credentials: 'same-origin', cache: 'no-store', signal: opts.signal };
  if (method !== 'GET') {
    headers['x-wsl-studio'] = '1';
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    // zrušený požadavek (AbortController) není chyba spojení
    if (opts.signal?.aborted) throw err;
    throw new ApiRequestError(0, 'NETWORK', 'Backend není dostupný.');
  }
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!res.ok) {
    const err = (data as ApiErrorBody | undefined)?.error;
    if (res.status === 401 && path !== '/api/auth/bootstrap') unauthorizedListeners.forEach((fn) => fn());
    throw new ApiRequestError(res.status, err?.code ?? 'INTERNAL', err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return data as T;
}

export async function wsTicket(target: string): Promise<string> {
  const r = await api<{ ticket: string }>('POST', '/api/ws-ticket', { target });
  return r.ticket;
}

export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${path}`;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiRequestError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
