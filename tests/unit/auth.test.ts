import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, issueBootstrapToken, parseCookies } from '../../server/src/security/auth.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wsls-auth-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const tokenOf = (url: string) => url.split('#token=')[1]!;

describe('AuthService', () => {
  it('bootstrap token je jednorázový a session přežije restart', async () => {
    const url = await issueBootstrapToken(dir, 4170);
    expect(url).toMatch(/^http:\/\/localhost:4170\/#token=/);
    const a = new AuthService(dir);
    await a.init();
    const r1 = await a.consumeBootstrap(tokenOf(url));
    expect(r1.ok).toBe(true);
    const r2 = await a.consumeBootstrap(tokenOf(url));
    expect(r2).toEqual({ ok: false, reason: 'invalid' });

    const sessionId = (r1 as { sessionId: string }).sessionId;
    const b = new AuthService(dir);
    await b.init();
    expect(b.validateSession(sessionId)).toBeTruthy();
    expect(b.validateSession('nesmysl')).toBeNull();
    expect(b.validateSession(undefined)).toBeNull();
  });

  it('soubory s tajemstvím mají oprávnění 0600', async () => {
    await issueBootstrapToken(dir, 4170);
    for (const f of ['bootstrap.json', 'bootstrap-url']) {
      expect((await stat(join(dir, f))).mode & 0o777).toBe(0o600);
    }
  });

  it('rate limit bootstrapu', async () => {
    const a = new AuthService(dir);
    await a.init();
    for (let i = 0; i < 5; i++) expect((await a.consumeBootstrap('x'.repeat(20))).ok).toBe(false);
    expect(await a.consumeBootstrap('x'.repeat(20))).toEqual({ ok: false, reason: 'rate' });
  });

  it('WS ticket je jednorázový a vázaný na cíl i session', async () => {
    const a = new AuthService(dir);
    await a.init();
    const t1 = a.createTicket('s1', 'terminal:abcdef');
    expect(a.consumeTicket(t1, 'terminal:abcdef', 's1')).toBe(true);
    expect(a.consumeTicket(t1, 'terminal:abcdef', 's1')).toBe(false);
    const t2 = a.createTicket('s1', 'terminal:abcdef');
    expect(a.consumeTicket(t2, 'terminal:zzzzzz', 's1')).toBe(false);
    const t3 = a.createTicket('s1', 'events');
    expect(a.consumeTicket(t3, 'events', 's2')).toBe(false);
  });

  it('logout zneplatní session', async () => {
    const url = await issueBootstrapToken(dir, 4170);
    const a = new AuthService(dir);
    await a.init();
    const r = (await a.consumeBootstrap(tokenOf(url))) as { ok: true; sessionId: string };
    const hash = a.validateSession(r.sessionId)!;
    await a.revokeSession(hash);
    expect(a.validateSession(r.sessionId)).toBeNull();
  });
});

describe('parseCookies', () => {
  it('parsuje a bere první výskyt', () => {
    expect(parseCookies('a=1; b=2; a=3')).toEqual({ a: '1', b: '2' });
    expect(parseCookies(undefined)).toEqual({});
  });
});
