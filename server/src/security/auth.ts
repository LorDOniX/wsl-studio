import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson, writeJsonAtomic, writePrivateFile } from '../state-store.js';

/**
 * Lokální autentizace:
 *  1. bootstrap token (jednorázový, 10 min) – v URL fragmentu, vypsaný do konzole serveru
 *  2. session cookie (HttpOnly, SameSite=Strict); na disku jen SHA-256 hash → přežije restart backendu
 *  3. WS ticket (jednorázový, 30 s, vázaný na session a cíl) – druhá bariéra pro WebSocket
 *
 * Bootstrap tokeny jsou v souboru bootstrap.json, aby je mohl přidat i `npm run token`
 * bez komunikace s běžícím serverem.
 */

const BOOTSTRAP_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TICKET_TTL_MS = 30 * 1000;
const MAX_SESSIONS = 20;
const BOOTSTRAP_RATE_WINDOW_MS = 60 * 1000;
const BOOTSTRAP_RATE_MAX = 5;

const BootstrapFile = z.object({
  schemaVersion: z.literal(1),
  tokens: z.array(z.object({ hash: z.string(), expiresAt: z.number() })),
});
const AuthFile = z.object({
  schemaVersion: z.literal(1),
  sessions: z.array(z.object({ hash: z.string(), createdAt: z.number(), expiresAt: z.number() })),
});
type AuthFileT = z.infer<typeof AuthFile>;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');
const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function bootstrapPaths(stateDir: string) {
  return {
    bootstrap: join(stateDir, 'bootstrap.json'),
    bootstrapUrl: join(stateDir, 'bootstrap-url'),
    auth: join(stateDir, 'auth.json'),
  };
}

/** Přidá nový bootstrap token do souboru a vrátí přihlašovací URL. Používá server i skript `npm run token`. */
export async function issueBootstrapToken(stateDir: string, publicPort: number): Promise<string> {
  const paths = bootstrapPaths(stateDir);
  const now = Date.now();
  const data = await readJson(paths.bootstrap, BootstrapFile, () => ({ schemaVersion: 1 as const, tokens: [] }));
  const token = randomToken();
  const tokens = data.tokens.filter((t) => t.expiresAt > now).slice(-4);
  tokens.push({ hash: sha256(token), expiresAt: now + BOOTSTRAP_TTL_MS });
  await writeJsonAtomic(paths.bootstrap, { schemaVersion: 1, tokens });
  const url = `http://localhost:${publicPort}/#token=${token}`;
  await writePrivateFile(paths.bootstrapUrl, url + '\n');
  return url;
}

export class AuthService {
  private sessions: AuthFileT['sessions'] = [];
  private tickets = new Map<string, { sessionHash: string; target: string; expiresAt: number }>();
  private bootstrapAttempts: number[] = [];
  private readonly paths;

  constructor(private readonly stateDir: string) {
    this.paths = bootstrapPaths(stateDir);
  }

  async init(): Promise<void> {
    const data = await readJson(this.paths.auth, AuthFile, () => ({ schemaVersion: 1 as const, sessions: [] }));
    const now = Date.now();
    this.sessions = data.sessions.filter((s) => s.expiresAt > now);
  }

  /** Vrátí false, pokud je překročen limit pokusů o bootstrap. */
  private rateOk(): boolean {
    const now = Date.now();
    this.bootstrapAttempts = this.bootstrapAttempts.filter((t) => now - t < BOOTSTRAP_RATE_WINDOW_MS);
    if (this.bootstrapAttempts.length >= BOOTSTRAP_RATE_MAX) return false;
    this.bootstrapAttempts.push(now);
    return true;
  }

  /** Spotřebuje bootstrap token. Vrací nové session ID (do cookie), nebo chybový důvod. */
  async consumeBootstrap(token: string): Promise<{ ok: true; sessionId: string } | { ok: false; reason: 'rate' | 'invalid' }> {
    if (!this.rateOk()) return { ok: false, reason: 'rate' };
    const now = Date.now();
    const data = await readJson(this.paths.bootstrap, BootstrapFile, () => ({ schemaVersion: 1 as const, tokens: [] }));
    const hash = sha256(token);
    const valid = data.tokens.filter((t) => t.expiresAt > now);
    const match = valid.find((t) => safeEqual(t.hash, hash));
    // Spotřebovaný i expirované tokeny odstranit.
    const rest = valid.filter((t) => t !== match);
    if (rest.length !== data.tokens.length) {
      await writeJsonAtomic(this.paths.bootstrap, { schemaVersion: 1, tokens: rest });
    }
    if (!match) return { ok: false, reason: 'invalid' };

    const sessionId = randomToken();
    this.sessions.push({ hash: sha256(sessionId), createdAt: now, expiresAt: now + SESSION_TTL_MS });
    this.sessions = this.sessions.slice(-MAX_SESSIONS);
    await this.persist();
    return { ok: true, sessionId };
  }

  /** Vrátí hash platné session, nebo null. */
  validateSession(sessionId: string | undefined): string | null {
    if (!sessionId || sessionId.length > 256) return null;
    const hash = sha256(sessionId);
    const now = Date.now();
    const s = this.sessions.find((x) => safeEqual(x.hash, hash) && x.expiresAt > now);
    return s ? s.hash : null;
  }

  async revokeSession(sessionHash: string): Promise<void> {
    this.sessions = this.sessions.filter((s) => s.hash !== sessionHash);
    for (const [k, t] of this.tickets) if (t.sessionHash === sessionHash) this.tickets.delete(k);
    await this.persist();
  }

  createTicket(sessionHash: string, target: string): string {
    const now = Date.now();
    for (const [k, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(k);
    if (this.tickets.size > 1000) throw new Error('Příliš mnoho nevyužitých WS ticketů.');
    const ticket = randomToken(24);
    this.tickets.set(ticket, { sessionHash, target, expiresAt: now + TICKET_TTL_MS });
    return ticket;
  }

  /** Jednorázově ověří ticket pro daný cíl a session. */
  consumeTicket(ticket: string | undefined, target: string, sessionHash: string): boolean {
    if (!ticket) return false;
    const t = this.tickets.get(ticket);
    if (!t) return false;
    this.tickets.delete(ticket);
    return t.expiresAt > Date.now() && t.target === target && t.sessionHash === sessionHash;
  }

  private async persist(): Promise<void> {
    await writeJsonAtomic(this.paths.auth, { schemaVersion: 1, sessions: this.sessions });
  }
}

export function cookieName(port: number): string {
  return `wsls_${port}`;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && !(k in out)) out[k] = v;
  }
  return out;
}

export function sessionCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

export const SESSION_COOKIE_MAX_AGE_SEC = Math.floor(SESSION_TTL_MS / 1000);
