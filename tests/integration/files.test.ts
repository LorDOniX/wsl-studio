import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import WebSocket from 'ws';
import { api, createProject, http, startTestServer, ticket, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let projectId: string;
let root: string;

beforeAll(async () => {
  env = await startTestServer();
  projectId = await createProject(env, 'soubory');
  root = join(env.projectsRoot, 'soubory');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(root, 'src', 'main.ts'), 'export const a = 1;\n');
  await writeFile(join(root, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await mkdir(join(root, 'node_modules', 'typescript'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'typescript', 'package.json'), '{"version":"5.9.3"}');
});
afterAll(async () => {
  await env.cleanup();
});

const P = () => `/api/projects/${projectId}`;

describe('souborové API', () => {
  it('strom, čtení, uložení s revizí a konflikt 409', async () => {
    const tree = await api(env, 'GET', `${P()}/tree?path=`);
    expect(tree.status).toBe(200);
    expect(tree.body.entries.map((e: any) => e.name)).toEqual(['node_modules', 'src', 'logo.svg']);

    const f = await api(env, 'GET', `${P()}/file?path=src/main.ts`);
    expect(f.body).toMatchObject({ kind: 'text', content: 'export const a = 1;\n', eol: 'LF' });

    const w = await api(env, 'PUT', `${P()}/file`, { path: 'src/main.ts', content: 'export const a = 2;\n', expectedRevision: f.body.revision });
    expect(w.status).toBe(200);
    expect(await readFile(join(root, 'src/main.ts'), 'utf8')).toBe('export const a = 2;\n');

    // stará revize → konflikt, disk zůstane
    const c = await api(env, 'PUT', `${P()}/file`, { path: 'src/main.ts', content: 'stare\n', expectedRevision: f.body.revision });
    expect(c.status).toBe(409);
    expect(c.body.error.code).toBe('REVISION_CONFLICT');
    expect(c.body.error.details.currentRevision).toBe(w.body.revision);
    expect(await readFile(join(root, 'src/main.ts'), 'utf8')).toBe('export const a = 2;\n');
  });

  it('cesty mimo projekt jsou odmítnuty', async () => {
    expect((await api(env, 'GET', `${P()}/file?path=../../config/config.json`)).status).toBe(400);
    expect((await api(env, 'GET', `${P()}/file?path=/etc/passwd`)).status).toBe(400);
    expect((await api(env, 'GET', `${P()}/tree?path=..`)).status).toBe(400);
  });

  it('CRUD položek, smazání vyžaduje potvrzení', async () => {
    expect((await api(env, 'POST', `${P()}/entries`, { path: 'src/nový soubor.ts', kind: 'file' })).status).toBe(201);
    expect((await api(env, 'PATCH', `${P()}/entries`, { from: 'src/nový soubor.ts', to: 'src/přejmenovaný.ts' })).status).toBe(200);
    expect((await api(env, 'DELETE', `${P()}/entries`, { path: 'src/přejmenovaný.ts' })).status).toBe(400);
    const info = await api(env, 'GET', `${P()}/entries/info?path=src`);
    expect(info.body).toMatchObject({ type: 'dir', count: 2 });
    expect((await api(env, 'DELETE', `${P()}/entries`, { path: 'src/přejmenovaný.ts', confirm: true })).status).toBe(200);
  });

  it('raw: obrázek s bezpečnými hlavičkami (SVG skript neběží v originu IDE)', async () => {
    const r = await http(env, 'GET', `${P()}/raw?path=logo.svg`, { headers: { cookie: env.cookie } });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('image/svg+xml');
    expect(r.headers['content-security-policy']).toContain('sandbox');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    const t = await http(env, 'GET', `${P()}/raw?path=src/main.ts`, { headers: { cookie: env.cookie } });
    expect(t.headers['content-disposition']).toBe('attachment');
  });

  it('hledání souborů nevrací node_modules', async () => {
    await writeFile(join(root, 'node_modules', 'pkg', 'main.js'), '');
    const r = await api(env, 'GET', `${P()}/search/files?q=main`);
    expect(r.status).toBe(200);
    expect(r.body.results.map((x: any) => x.path)).toEqual(['src/main.ts']);
  });

  it('meta projektu: jen skutečně nalezené verze', async () => {
    const r = await api(env, 'GET', `${P()}/meta`);
    expect(r.body).toMatchObject({ typescript: '5.9.3', vite: null, packageManager: null });
  });

  it('terminál lze otevřít v podadresáři projektu, ne mimo něj', async () => {
    const ok = await api(env, 'POST', `${P()}/terminals`, { cwd: 'src' });
    expect(ok.status).toBe(201);
    const bad = await api(env, 'POST', `${P()}/terminals`, { cwd: '../..' });
    expect(bad.status).toBe(400);
  });
});

describe('watcher přes /ws/events', () => {
  it('externí změna dorazí jako fs událost; node_modules se ignoruje; po odhlášení nic nechodí', async () => {
    const t = await ticket(env, 'events');
    const ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/events?ticket=${t}`, {
      headers: { origin: env.origin, cookie: env.cookie },
    });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'subscribe', projectId }));
    const waitFor = async (pred: (m: any) => boolean, ms = 8000) => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        const m = msgs.find(pred);
        if (m) return m;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timeout; zprávy: ${JSON.stringify(msgs)}`);
    };
    await waitFor((m) => m.type === 'watch-status' && m.mode === 'native');
    // Až je watcher připravený, přijde "subscribed" (klient si dorovná změny z mezidobí).
    const sub = await waitFor((m) => m.type === 'subscribed');
    expect(sub).toMatchObject({ projectId, watching: true });

    await writeFile(join(root, 'node_modules', 'pkg', 'ignored.js'), 'x');
    await writeFile(join(root, 'src', 'externi.ts'), 'sed');
    const ev = await waitFor((m) => m.type === 'fs' && m.changes.some((c: any) => c.path === 'src/externi.ts'));
    expect(ev.projectId).toBe(projectId);
    expect(msgs.filter((m) => m.type === 'fs').flatMap((m) => m.changes).some((c: any) => c.path.startsWith('node_modules'))).toBe(false);

    // sekvence bez děr
    const seqs = msgs.map((m) => m.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));

    // dávka > 500 změn → fs-resync
    await mkdir(join(root, 'hromada'));
    await Promise.all(Array.from({ length: 700 }, (_, i) => writeFile(join(root, 'hromada', `f${i}.txt`), String(i))));
    await waitFor((m) => m.type === 'fs-resync');
    await rm(join(root, 'hromada'), { recursive: true });

    ws.send(JSON.stringify({ type: 'unsubscribe', projectId }));
    await new Promise((r) => setTimeout(r, 300));
    const before = msgs.length;
    await writeFile(join(root, 'src', 'po-odhlaseni.ts'), 'x');
    await new Promise((r) => setTimeout(r, 600));
    expect(msgs.slice(before).filter((m) => m.type === 'fs')).toEqual([]);
    ws.close();
  });
});
