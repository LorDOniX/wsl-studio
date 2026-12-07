import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, http, rawUpgrade, startTestServer, ticket, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startTestServer();
});
afterAll(async () => {
  await env.cleanup();
});

describe('HTTP autorizace', () => {
  it('neautorizované API vrací 401, /healthz je veřejné bez detailů', async () => {
    expect((await http(env, 'GET', '/api/projects')).status).toBe(401);
    expect((await http(env, 'GET', '/api/health')).status).toBe(401);
    const h = await http(env, 'GET', '/healthz');
    expect(h.status).toBe(200);
    expect(h.body).toEqual({ ok: true });
  });

  it('nepovolený Host (DNS rebinding) → 403', async () => {
    const r = await http(env, 'GET', '/api/projects', { headers: { host: `evil.example:${env.port}`, cookie: env.cookie } });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('HOST_NOT_ALLOWED');
  });

  it('přihlášený požadavek projde', async () => {
    const r = await api(env, 'GET', '/api/projects');
    expect(r.status).toBe(200);
    expect(r.body.projects).toEqual([]);
  });

  it('mutace z cizího originu (preview na jiném portu) je odmítnuta i s platnou cookie', async () => {
    const r = await api(env, 'POST', '/api/ws-ticket', { target: 'events' }, { origin: 'http://localhost:5173' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('mutace bez Origin nebo bez X-WSL-Studio je odmítnuta', async () => {
    const noOrigin = await http(env, 'POST', '/api/ws-ticket', {
      headers: { cookie: env.cookie, 'x-wsl-studio': '1' },
      body: { target: 'events' },
    });
    expect(noOrigin.status).toBe(403);
    const noHeader = await http(env, 'POST', '/api/ws-ticket', {
      headers: { cookie: env.cookie, origin: env.origin },
      body: { target: 'events' },
    });
    expect(noHeader.status).toBe(403);
  });

  it('text/plain tělo (simple CORS request) je odmítnuto', async () => {
    const r = await http(env, 'POST', '/api/ws-ticket', {
      headers: { cookie: env.cookie, origin: env.origin, 'x-wsl-studio': '1', 'content-type': 'text/plain' },
      body: { target: 'events' },
    });
    expect(r.status).toBe(415);
  });

  it('Sec-Fetch-Site: same-site / cross-site je odmítnut i pro GET', async () => {
    for (const site of ['same-site', 'cross-site']) {
      const r = await http(env, 'GET', '/api/projects', { headers: { cookie: env.cookie, 'sec-fetch-site': site } });
      expect(r.status).toBe(403);
    }
  });

  it('odpovědi nemají CORS hlavičky a mají bezpečnostní hlavičky', async () => {
    const r = await api(env, 'GET', '/api/projects', undefined, { origin: 'http://localhost:5173' });
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(String(r.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
  });

  it('neplatný bootstrap token → 401', async () => {
    const r = await http(env, 'POST', '/api/auth/bootstrap', {
      headers: { origin: env.origin, 'x-wsl-studio': '1' },
      body: { token: 'neplatny-token-xxxxxxxxxxxx' },
    });
    expect(r.status).toBe(401);
  });
});

describe('WebSocket autorizace', () => {
  const ok = () => ({ host: `localhost:${env.port}`, origin: env.origin, cookie: env.cookie });

  it('platný ticket + origin + cookie → 101', async () => {
    const t = await ticket(env, 'events');
    expect(await rawUpgrade(env, `/ws/events?ticket=${t}`, ok())).toBe(101);
  });

  it('cizí Origin → 403', async () => {
    const t = await ticket(env, 'events');
    expect(await rawUpgrade(env, `/ws/events?ticket=${t}`, { ...ok(), origin: 'http://localhost:5173' })).toBe(403);
  });

  it('bez cookie → 401', async () => {
    const t = await ticket(env, 'events');
    expect(await rawUpgrade(env, `/ws/events?ticket=${t}`, { ...ok(), cookie: '' })).toBe(401);
  });

  it('bez ticketu nebo s použitým ticketem → 401', async () => {
    expect(await rawUpgrade(env, '/ws/events', ok())).toBe(401);
    const t = await ticket(env, 'events');
    expect(await rawUpgrade(env, `/ws/events?ticket=${t}`, ok())).toBe(101);
    expect(await rawUpgrade(env, `/ws/events?ticket=${t}`, ok())).toBe(401);
  });

  it('ticket pro jiný cíl → 401', async () => {
    const t = await ticket(env, 'events');
    expect(await rawUpgrade(env, `/ws/terminal/abcdefghij?ticket=${t}`, ok())).toBe(401);
  });

  it('nepovolený Host → 403', async () => {
    const t = await ticket(env, 'events');
    expect(await rawUpgrade(env, `/ws/events?ticket=${t}`, { ...ok(), host: `evil.example:${env.port}` })).toBe(403);
  });
});
