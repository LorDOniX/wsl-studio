import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { api, createProject, startTestServer, tmuxHasSession, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let projectId: string;
let root: string;
const bystanders: ChildProcess[] = [];

/** Testovací „dev server“: HTTP, vypíše adresu jako Vite, volitelně ignoruje signály a má potomka. */
const SERVER_JS = `
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const a = process.argv.slice(2);
const port = Number(a[a.indexOf('--port') + 1]);
if (a.includes('--ignore-int')) process.on('SIGINT', () => console.log('SIGINT ignorován'));
if (a.includes('--ignore-term')) process.on('SIGTERM', () => console.log('SIGTERM ignorován'));
// Po smrti vedoucího procesu relace (npm) pošle jádro skupině na popředí SIGHUP.
if (a.includes('--ignore-hup')) process.on('SIGHUP', () => {});
if (a.includes('--child')) {
  const c = spawn('sh', ['-c', 'trap "" INT TERM; sleep 300 & echo $! > grandchild.pid; wait'], { stdio: 'ignore' });
  fs.writeFileSync('child.pid', String(c.pid));
}
const deny = a.includes('--deny');
http.createServer((req, res) => {
  const h = { 'content-type': 'text/html' };
  if (deny) h['x-frame-options'] = 'DENY';
  res.writeHead(200, h);
  res.end('<h1>ahoj</h1>');
}).listen(port, '127.0.0.1', () => console.log('\\n  \\x1b[32m➜\\x1b[39m  Local:   \\x1b[36mhttp://localhost:' + port + '/\\x1b[39m'));
`;

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

async function waitRun(id: string, pred: (r: any) => boolean, ms = 20_000): Promise<any> {
  const end = Date.now() + ms;
  let last: any;
  while (Date.now() < end) {
    const res = await api(env, 'GET', `/api/projects/${projectId}/runs`);
    last = res.body.runs.find((r: any) => r.id === id);
    if (last && pred(last)) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout; poslední stav: ${JSON.stringify(last)}`);
}

async function newConfig(name: string, args: string[], previewPort: number | null, script = 'serve') {
  const r = await api(env, 'POST', `/api/projects/${projectId}/run-configs`, { name, script, args, previewPort });
  expect(r.status).toBe(201);
  return r.body.config as { id: string };
}

async function start(body: Record<string, unknown>) {
  return api(env, 'POST', `/api/projects/${projectId}/runs`, body);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(async () => {
  env = await startTestServer();
  projectId = await createProject(env, 'run-projekt');
  root = join(env.projectsRoot, 'run-projekt');
  await writeFile(join(root, 'server.js'), SERVER_JS);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'run-projekt', private: true, scripts: { serve: 'node server.js', fail: 'node -e "process.exit(3)"' } }),
  );
  // Nezávislé procesy, které Stop nesmí zasáhnout (i stejného jména).
  bystanders.push(spawn('node', ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  bystanders.push(spawn('sleep', ['300'], { stdio: 'ignore' }));
}, 30_000);

afterAll(async () => {
  for (const b of bystanders) b.kill('SIGKILL');
  await env.cleanup();
});

describe('run manager', () => {
  it('skripty z package.json', async () => {
    const r = await api(env, 'GET', `/api/projects/${projectId}/scripts`);
    expect(r.body).toMatchObject({ hasPackageJson: true, packageManager: 'npm', packageManagerSource: 'default' });
    expect(r.body.scripts.map((s: any) => s.name)).toEqual(['serve', 'fail']);
  });

  it('spuštění: running → ready, detekce URL, log v run relaci, kontrola náhledu', async () => {
    const port = await freePort();
    const cfg = await newConfig('server', ['--port', String(port)], port);
    const res = await start({ configId: cfg.id });
    expect(res.status).toBe(201);
    expect(res.body.run).toMatchObject({ state: 'starting', ready: false, previewPort: port });
    expect(res.body.run.command).toEqual(['npm', 'run', 'serve', '--', '--port', String(port)]);
    const run = await waitRun(res.body.run.id, (r) => r.ready && !!r.detectedUrl);
    expect(run).toMatchObject({ state: 'running', detectedUrl: `http://localhost:${port}/` });

    const sessions = await api(env, 'GET', `/api/projects/${projectId}/terminals`);
    const sess = sessions.body.sessions.find((s: any) => s.id === run.sessionId);
    expect(sess).toMatchObject({ kind: 'run', name: 'server' });

    const ok = await api(env, 'GET', `/api/projects/${projectId}/preview-check?port=${port}&path=/`);
    expect(ok.body).toEqual({ reachable: true, frameable: true, reason: null, status: 200 });
    // Jiné porty (včetně portu IDE) náhled nesmí sondovat.
    expect((await api(env, 'GET', `/api/projects/${projectId}/preview-check?port=${env.port}`)).status).toBe(403);
    expect((await api(env, 'GET', `/api/projects/${projectId}/preview-check?port=22`)).status).toBe(400);
    expect((await api(env, 'GET', `/api/projects/${projectId}/preview-check?port=${port + 1}`)).status).toBe(403);

    const out = await api(env, 'GET', `/api/projects/${projectId}/output`);
    expect(out.body.entries.map((e: any) => e.message).join('\n')).toMatch(/připraveno na http:\/\/localhost:\d+\//);

    // Druhé spuštění stejné konfigurace bez restartu → 409.
    const again = await start({ configId: cfg.id });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('RUN_ACTIVE');

    // Stop = Ctrl+C; port se uvolní, cizí procesy žijí.
    const stop = await api(env, 'POST', `/api/runs/${run.id}/stop`, {});
    expect(stop.body.run.state).toBe('stopping');
    const stopped = await waitRun(run.id, (r) => r.state === 'stopped');
    expect(stopped.stopMethod).toBe('sigint');
    expect(stopped.ready).toBe(false);
    for (const b of bystanders) expect(alive(b.pid!)).toBe(true);
    const tmuxName = sess.tmuxName as string;
    expect(tmuxHasSession(env.tmuxSocket, tmuxName)).toBe(true); // log zůstává

    // Opětovné spuštění použije stejnou relaci (respawn), starý záznam zmizí.
    const re = await start({ configId: cfg.id });
    expect(re.status).toBe(201);
    expect(re.body.run.sessionId).toBe(run.sessionId);
    const list = await api(env, 'GET', `/api/projects/${projectId}/runs`);
    expect(list.body.runs.some((r: any) => r.id === run.id)).toBe(false);
    await waitRun(re.body.run.id, (r) => r.ready);

    // Restart běžící úlohy.
    const rs = await start({ configId: cfg.id, restart: true });
    expect(rs.status).toBe(201);
    await waitRun(rs.body.run.id, (r) => r.ready);
    await api(env, 'POST', `/api/runs/${rs.body.run.id}/stop`, {});
    await waitRun(rs.body.run.id, (r) => r.state === 'stopped');

    // Zavření úlohy ukončí i relaci s logem; běžící úlohu zavřít nelze.
    expect((await api(env, 'DELETE', `/api/runs/${rs.body.run.id}`, {})).status).toBe(400);
    expect((await api(env, 'DELETE', `/api/runs/${rs.body.run.id}`, { confirm: true })).status).toBe(200);
    expect(tmuxHasSession(env.tmuxSocket, tmuxName)).toBe(false);
  }, 60_000);

  it('Stop eskaluje SIGTERM a SIGKILL jen na strom úlohy (včetně vnuků)', async () => {
    const p1 = await freePort();
    const c1 = await newConfig('tvrdohlavý', ['--port', String(p1), '--ignore-int', '--child'], p1);
    const r1 = (await start({ configId: c1.id })).body.run;
    await waitRun(r1.id, (r) => r.ready);
    const child = Number(await readFile(join(root, 'child.pid'), 'utf8'));
    const grandchild = Number((await readFile(join(root, 'grandchild.pid'), 'utf8')).trim());
    expect(alive(child) && alive(grandchild)).toBe(true);

    // Souběžně běžící jiná úloha musí Stop první přežít.
    const p2 = await freePort();
    const c2 = await newConfig('soused', ['--port', String(p2)], p2);
    const r2 = (await start({ configId: c2.id })).body.run;
    await waitRun(r2.id, (r) => r.ready);

    await api(env, 'POST', `/api/runs/${r1.id}/stop`, {});
    const done = await waitRun(r1.id, (r) => r.state === 'stopped', 20_000);
    // Server ignoruje Ctrl+C → eskalace; potomek i vnuk (sh s trap) patří do stromu a musí zaniknout taky.
    expect(['sigterm', 'sigkill']).toContain(done.stopMethod);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(child)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    expect((await api(env, 'GET', `/api/projects/${projectId}/runs`)).body.runs.find((r: any) => r.id === r2.id).state).toBe('running');
    for (const b of bystanders) expect(alive(b.pid!)).toBe(true);

    const p3 = await freePort();
    const c3 = await newConfig('nesmrtelný', ['--port', String(p3), '--ignore-int', '--ignore-term', '--ignore-hup'], p3);
    const r3 = (await start({ configId: c3.id })).body.run;
    await waitRun(r3.id, (r) => r.ready);
    await api(env, 'POST', `/api/runs/${r3.id}/stop`, {});
    const d3 = await waitRun(r3.id, (r) => r.state === 'stopped', 25_000);
    expect(d3.stopMethod).toBe('sigkill');
    const out = (await api(env, 'GET', `/api/projects/${projectId}/output`)).body.entries.map((e: any) => e.message).join('\n');
    expect(out).toMatch(/nereaguje na Ctrl\+C – SIGTERM/);
    expect(out).toMatch(/nereaguje na SIGTERM – SIGKILL/);

    await api(env, 'POST', `/api/runs/${r2.id}/stop`, {});
    await waitRun(r2.id, (r) => r.state === 'stopped');
    for (const b of bystanders) expect(alive(b.pid!)).toBe(true);
  }, 90_000);

  it('nenulový kód → failed; skript bez konfigurace ji vytvoří', async () => {
    const res = await start({ script: 'fail' });
    expect(res.status).toBe(201);
    const r = await waitRun(res.body.run.id, (x) => x.state === 'failed');
    expect(r.exitCode).toBe(3);
    const cfgs = await api(env, 'GET', `/api/projects/${projectId}/run-configs`);
    expect(cfgs.body.configs.some((c: any) => c.script === 'fail' && c.previewPort === null)).toBe(true);
    expect((await start({ script: 'neexistuje' })).body.error.code).toBe('SCRIPT_NOT_FOUND');
  }, 30_000);

  it('obsazený port: 409, se souhlasem se spustí; port IDE nelze nastavit', async () => {
    const port = await freePort();
    const blocker = createServer().listen(port, '127.0.0.1');
    try {
      await new Promise((r) => blocker.once('listening', r));
      const cfg = await newConfig('kolize', ['--port', String(await freePort())], port);
      const res = await start({ configId: cfg.id });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'PORT_IN_USE', details: { port } });
      const forced = await start({ configId: cfg.id, ignorePortInUse: true });
      expect(forced.status).toBe(201);
      await waitRun(forced.body.run.id, (r) => r.state === 'running');
      await api(env, 'POST', `/api/runs/${forced.body.run.id}/stop`, {});
      await waitRun(forced.body.run.id, (r) => r.state === 'stopped');
    } finally {
      blocker.close();
    }
    const bad = await api(env, 'POST', `/api/projects/${projectId}/run-configs`, { name: 'x', script: 'serve', previewPort: env.port });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('PORT_NOT_ALLOWED');
  }, 40_000);

  it('stránka s X-Frame-Options: DENY → náhled ji nevloží', async () => {
    const port = await freePort();
    const cfg = await newConfig('deny', ['--port', String(port), '--deny'], port);
    const run = (await start({ configId: cfg.id })).body.run;
    await waitRun(run.id, (r) => r.ready);
    const chk = await api(env, 'GET', `/api/projects/${projectId}/preview-check?port=${port}`);
    expect(chk.body).toMatchObject({ reachable: true, frameable: false });
    expect(chk.body.reason).toMatch(/X-Frame-Options: DENY/);
    await api(env, 'POST', `/api/runs/${run.id}/stop`, {});
    await waitRun(run.id, (r) => r.state === 'stopped');
  }, 30_000);

  it('úloha přežije restart backendu a lze ji pak zastavit', async () => {
    const port = await freePort();
    const cfg = await newConfig('přežije', ['--port', String(port)], port);
    const run = (await start({ configId: cfg.id })).body.run;
    await waitRun(run.id, (r) => r.ready);
    await env.restart();
    const after = await waitRun(run.id, (r) => r.state === 'running');
    expect(after.sessionId).toBe(run.sessionId);
    await api(env, 'POST', `/api/runs/${run.id}/stop`, {});
    await waitRun(run.id, (r) => r.state === 'stopped');
  }, 40_000);

  it('ukončení relace úlohy z panelu terminálů úlohu ukončí a odebere', async () => {
    const port = await freePort();
    const cfg = await newConfig('zavřená', ['--port', String(port)], port);
    const run = (await start({ configId: cfg.id })).body.run;
    await waitRun(run.id, (r) => r.state === 'running');
    expect((await api(env, 'DELETE', `/api/terminals/${run.sessionId}`, { confirm: true })).status).toBe(200);
    const list = await api(env, 'GET', `/api/projects/${projectId}/runs`);
    expect(list.body.runs.some((r: any) => r.id === run.id)).toBe(false);
    // Konfiguraci s běžící úlohou nelze smazat, jinak ano.
    expect((await api(env, 'DELETE', `/api/projects/${projectId}/run-configs/${cfg.id}`, { confirm: true })).status).toBe(200);
  }, 30_000);
});
