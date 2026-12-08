/**
 * Zátěžové testy proti produkčnímu buildu (samostatný proces – měří se jeho RSS).
 * Spuštění: `npm run test:stress` (sestaví projekt). Trvají jednotky minut; výsledky vypisují do konzole.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import WebSocket from 'ws';
import { startServer, type E2EServer } from '../e2e/fixture';
import { api as apiCall, http, type TestEnv } from '../helpers/server.js';

let srv: E2EServer;
let env: TestEnv;
let pid: string;
let root: string;

const MB = 1024 * 1024;
const api = (method: string, path: string, body?: unknown) => apiCall(env, method, path, body);

async function rssMb(): Promise<number> {
  const s = await readFile(`/proc/${srv.proc.pid}/status`, 'utf8');
  return Number(/VmRSS:\s+(\d+)/.exec(s)![1]) / 1024;
}

/** Vzorkuje RSS backendu, dokud běží `fn`. */
async function measure<T>(label: string, fn: () => Promise<T>): Promise<{ value: T; base: number; peak: number; end: number; ms: number }> {
  const base = await rssMb();
  let peak = base;
  let running = true;
  const sampler = (async () => {
    while (running) {
      peak = Math.max(peak, await rssMb());
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  const t0 = Date.now();
  try {
    const value = await fn();
    return { value, base, peak, end: await rssMb(), ms: Date.now() - t0 };
  } finally {
    running = false;
    await sampler;
    console.log(
      `[stress] ${label}: RSS ${base.toFixed(0)} → špička ${peak.toFixed(0)} → ${(await rssMb()).toFixed(0)} MB, ${((Date.now() - t0) / 1000).toFixed(1)} s`,
    );
  }
}

async function wsTicket(target: string): Promise<string> {
  return (await api('POST', '/api/ws-ticket', { target })).body.ticket;
}

/** Terminálový klient, který jen počítá bajty (volitelně bez ACK = pomalý klient). */
async function rawTerminal(sessionId: string, opts: { ack: boolean }) {
  const t = await wsTicket(`terminal:${sessionId}`);
  const ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/terminal/${sessionId}?ticket=${t}&cols=120&rows=40`, {
    headers: { origin: env.origin, cookie: env.cookie, host: `localhost:${env.port}` },
  });
  const st = { bytes: 0, tail: '', closed: null as number | null };
  let pending = 0;
  ws.on('message', (data, isBinary) => {
    if (!isBinary) return;
    const buf = data as Buffer;
    st.bytes += buf.length;
    st.tail = (st.tail + buf.toString('latin1')).slice(-4096);
    pending += buf.length;
    if (opts.ack && pending > 64 * 1024) {
      ws.send(JSON.stringify({ type: 'ack', bytes: pending }));
      pending = 0;
    }
  });
  ws.on('close', (code) => (st.closed = code));
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  const input = (data: string) => ws.send(JSON.stringify({ type: 'input', data }));
  const waitTail = async (re: RegExp, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (re.test(st.tail)) return;
      if (st.closed !== null) throw new Error(`WS zavřeno ${st.closed}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timeout ${re}; tail: ${JSON.stringify(st.tail.slice(-300))}`);
  };
  return { ws, st, input, waitTail };
}

beforeAll(async () => {
  srv = await startServer();
  const token = srv.loginUrl.split('#token=')[1]!;
  const res = await http({ port: srv.port }, 'POST', '/api/auth/bootstrap', {
    headers: { origin: `http://localhost:${srv.port}`, 'x-wsl-studio': '1' },
    body: { token },
  });
  env = {
    port: srv.port,
    origin: `http://localhost:${srv.port}`,
    cookie: res.headers['set-cookie']![0]!.split(';')[0]!,
  } as TestEnv;
  root = join(srv.projectsRoot, 'zatez');
  await mkdir(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  pid = (await api('POST', '/api/projects', { rootIndex: 0, path: 'zatez' })).body.project.id;
}, 60_000);

afterAll(async () => {
  await srv?.stop();
});

describe('zátěž: terminál', () => {
  it('yes | head -c 500M v terminálu: backend s flow control nenaroste, relace dál reaguje', async () => {
    const s = (await api('POST', `/api/projects/${pid}/terminals`, {})).body.session;
    const t = await rawTerminal(s.id, { ack: true });
    t.input('echo READY-$((1+1))\r');
    await t.waitTail(/READY-2/, 10_000);
    const r = await measure('500 MB výstupu (klient s ACK)', async () => {
      t.input(`yes "$(printf '%0100d' 0)" | head -c 500000000; printf 'FLOOD-%s\\n' DONE\r`);
      await t.waitTail(/FLOOD-DONE/, 240_000);
    });
    console.log(`[stress]   klient přijal ${(t.st.bytes / MB).toFixed(1)} MB (s ACK potvrzováním)`);
    expect(r.peak - r.base).toBeLessThan(150);
    t.input('echo ALIVE-$((40+2))\r');
    await t.waitTail(/ALIVE-42/, 10_000);
    t.ws.close();
    await api('DELETE', `/api/terminals/${s.id}`, { confirm: true });
  }, 300_000);

  it('pomalý klient bez ACK: server pozastaví čtení, paměť omezená; nové okno relaci normálně převezme', async () => {
    const s = (await api('POST', `/api/projects/${pid}/terminals`, {})).body.session;
    const slow = await rawTerminal(s.id, { ack: false });
    slow.input('echo READY-$((1+1))\r');
    await slow.waitTail(/READY-2/, 10_000);
    const r = await measure('200 MB výstupu (klient bez ACK, 15 s)', async () => {
      slow.input(`yes "$(printf '%0100d' 0)" | head -c 200000000; printf 'SLOW-%s\\n' DONE\r`);
      await new Promise((res) => setTimeout(res, 15_000));
    });
    console.log(`[stress]   pomalý klient přijal ${(slow.st.bytes / MB).toFixed(1)} MB bez potvrzení`);
    // server přestane číst PTY nad 2 MB nepotvrzených dat
    expect(slow.st.bytes).toBeLessThan(8 * MB);
    expect(r.peak - r.base).toBeLessThan(100);
    slow.ws.close();
    await new Promise((res) => setTimeout(res, 500));
    const fresh = await rawTerminal(s.id, { ack: true });
    fresh.input('\x03');
    await new Promise((res) => setTimeout(res, 300));
    fresh.input('echo FRESH-$((1+1))\r');
    await fresh.waitTail(/FRESH-2/, 60_000);
    fresh.ws.close();
    await api('DELETE', `/api/terminals/${s.id}`, { confirm: true });
  }, 120_000);
});

describe('zátěž: soubory, Git, hledání', () => {
  const N = 10_000;
  let ws: WebSocket;
  const msgs: any[] = [];

  beforeAll(async () => {
    const t = await wsTicket('events');
    ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/events?ticket=${t}`, { headers: { origin: env.origin, cookie: env.cookie } });
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'subscribe', projectId: pid }));
    const end = Date.now() + 15_000;
    while (!msgs.some((m) => m.type === 'subscribed') && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  });
  afterAll(() => ws?.close());

  it(`${N} nových souborů najednou → fs-resync místo záplavy událostí, paměť omezená`, async () => {
    const before = msgs.length;
    const r = await measure(`vytvoření ${N} souborů`, async () => {
      for (let d = 0; d < 100; d++) {
        const dir = join(root, 'gen', `d${d}`);
        await mkdir(dir, { recursive: true });
        await Promise.all(Array.from({ length: N / 100 }, (_, i) => writeFile(join(dir, `f${i}.ts`), `export const needle${i} = ${i};\n`)));
      }
      const end = Date.now() + 30_000;
      while (!msgs.slice(before).some((m) => m.type === 'fs-resync') && Date.now() < end) await new Promise((res) => setTimeout(res, 100));
      await new Promise((res) => setTimeout(res, 2000));
    });
    const after = msgs.slice(before);
    const fsChanges = after.filter((m) => m.type === 'fs').reduce((n, m) => n + m.changes.length, 0);
    console.log(`[stress]   události: ${after.filter((m) => m.type === 'fs-resync').length}× fs-resync, ${fsChanges} jednotlivých změn`);
    expect(after.some((m) => m.type === 'fs-resync')).toBe(true);
    expect(fsChanges).toBeLessThan(N / 2);
    expect(r.peak - r.base).toBeLessThan(200);
  }, 120_000);

  it('Git status s 10 000 nesledovanými soubory: omezený seznam, rozumný čas', async () => {
    const r = await measure('git status', () => api('GET', `/api/projects/${pid}/git/status`));
    const st = r.value.body.status ?? r.value.body;
    expect(r.value.status).toBe(200);
    expect(st.truncated).toBe(true);
    expect(st.untracked.length).toBeLessThanOrEqual(5000);
    expect(r.ms).toBeLessThan(15_000);
  }, 60_000);

  it('hledání v obsahu přes 10 000 souborů: limit 1000 shod, do 10 s; Ctrl+P a výpis adresáře', async () => {
    const r = await measure('hledání v obsahu', () => api('GET', `/api/projects/${pid}/search/content?q=needle`));
    expect(r.value.status).toBe(200);
    expect(r.value.body.totalMatches).toBe(1000);
    expect(r.value.body.truncated).toBe(true);
    expect(r.ms).toBeLessThan(10_000);
    const f = await measure('hledání názvů', () => api('GET', `/api/projects/${pid}/search/files?q=d99/f99`));
    expect(f.value.body.results.length).toBeGreaterThan(0);
    const d = await api('GET', `/api/projects/${pid}/tree?path=gen/d1`);
    expect(d.body.entries).toHaveLength(100);
  }, 60_000);

  it(`smazání ${N} souborů → resync; backend dál odpovídá`, async () => {
    const before = msgs.length;
    await rm(join(root, 'gen'), { recursive: true, force: true });
    const end = Date.now() + 30_000;
    while (!msgs.slice(before).some((m) => m.type === 'fs-resync') && Date.now() < end) await new Promise((res) => setTimeout(res, 100));
    expect(msgs.slice(before).some((m) => m.type === 'fs-resync')).toBe(true);
    const st = await api('GET', `/api/projects/${pid}/git/status`);
    expect(st.status).toBe(200);
    console.log(`[stress] RSS na konci: ${(await rssMb()).toFixed(0)} MB`);
  }, 60_000);
});

describe('zátěž: opakované vlny změn', () => {
  it('4× vytvoření a smazání 10 000 souborů: paměť backendu se ustálí (bez úniku)', async () => {
    const t = await wsTicket('events');
    const ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/events?ticket=${t}`, { headers: { origin: env.origin, cookie: env.cookie } });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'subscribe', projectId: pid }));
    const waitResync = async (from: number) => {
      const end = Date.now() + 30_000;
      while (!msgs.slice(from).some((m) => m.type === 'fs-resync') && Date.now() < end) await new Promise((res) => setTimeout(res, 100));
      await new Promise((res) => setTimeout(res, 3000));
    };
    const ends: number[] = [];
    for (let round = 0; round < 4; round++) {
      let from = msgs.length;
      for (let d = 0; d < 100; d++) {
        const dir = join(root, 'vlna', `d${d}`);
        await mkdir(dir, { recursive: true });
        await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(join(dir, `f${i}.txt`), 'x')));
      }
      await waitResync(from);
      from = msgs.length;
      await rm(join(root, 'vlna'), { recursive: true, force: true });
      await waitResync(from);
      ends.push(await rssMb());
    }
    console.log(`[stress] RSS po vlnách: ${ends.map((x) => x.toFixed(0)).join(' → ')} MB`);
    ws.close();
    // první dvě vlny zvětší haldu (V8 a chokidar si paměť ponechají); další už ji nesmí dál zvedat
    expect(ends[3]! - ends[1]!).toBeLessThan(30);
  }, 240_000);
});
