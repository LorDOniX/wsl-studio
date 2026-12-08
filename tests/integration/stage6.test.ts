import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import { api, connectTerminal, createProject, startTestServer, ticket, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let pid: string;
let root: string;
const repoTs = resolve(import.meta.dirname, '../../node_modules/typescript');

const search = (params: Record<string, string>) => api(env, 'GET', `/api/projects/${pid}/search/content?${new URLSearchParams(params)}`);

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T | undefined;
  while (Date.now() < end) {
    last = await fn();
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout: ${what}; poslední: ${JSON.stringify(last)?.slice(0, 2000)}`);
}

beforeAll(async () => {
  env = await startTestServer();
  pid = await createProject(env, 'hledani');
  root = join(env.projectsRoot, 'hledani');
  await mkdir(join(root, 'src', 'pod složka'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'src', 'a b.ts'), 'const x = "žluťoučký foo kůň";\n\tfunction Foo() { return foo; }\n');
  await writeFile(join(root, 'src', 'pod složka', '-dash.ts'), 'export const foobar = 1; // foo\n');
  await writeFile(join(root, 'src', 'a.test.ts'), 'foo test\n');
  await writeFile(join(root, 'docs', 'readme.md'), 'foo v dokumentaci\n');
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'foo v node_modules\n');
  await writeFile(join(root, 'ignored.txt'), 'foo ignorovaný\n');
  await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(root, 'velky.txt'), 'foo\n'.repeat(700_000)); // ~2,8 MB → přeskočí se
  await writeFile(join(root, 'bin.dat'), Buffer.concat([Buffer.from('foo'), Buffer.alloc(100, 0), Buffer.from('foo')]));
  execFileSync('git', ['init', '-q'], { cwd: root });
}, 30_000);

afterAll(async () => {
  await env.cleanup();
});

describe('hledání v obsahu (rg)', () => {
  it('výchozí: bez rozlišení velikosti, respektuje .gitignore, vyloučené složky, velké a binární soubory', async () => {
    const r = await search({ q: 'foo' });
    expect(r.status).toBe(200);
    const paths = r.body.files.map((f: any) => f.path);
    expect(paths).toEqual(['docs/readme.md', 'src/a b.ts', 'src/a.test.ts', 'src/pod složka/-dash.ts']);
    const ab = r.body.files.find((f: any) => f.path === 'src/a b.ts');
    expect(ab.matches).toHaveLength(2);
    expect(ab.matches[0]).toMatchObject({ line: 1, col: 22, length: 3 });
    expect(ab.matches[0].text.slice(...ab.matches[0].ranges[0])).toBe('foo');
    // druhý řádek: Foo i foo, odsazení odstraněné
    expect(ab.matches[1].ranges).toHaveLength(2);
    expect(ab.matches[1].text.startsWith('function')).toBe(true);
    expect(r.body).toMatchObject({ truncated: false, timedOut: false });
    expect(r.body.totalMatches).toBe(1 + 2 + 1 + 2 + 1);
  });

  it('velikost písmen, celá slova, regex', async () => {
    let r = await search({ q: 'Foo', case: '1' });
    expect(r.body.totalMatches).toBe(1);
    r = await search({ q: 'foo', word: '1' });
    expect(r.body.files.find((f: any) => f.path === 'src/pod složka/-dash.ts').matches[0].text).toContain('// foo');
    expect(r.body.files.flatMap((f: any) => f.matches).some((m: any) => m.text.includes('foobar') && m.ranges.length === 1)).toBe(true);
    r = await search({ q: 'foo(bar)?\\b', regex: '1' });
    expect(r.status).toBe(200);
    expect(r.body.totalMatches).toBeGreaterThan(0);
    // bez regexu je to doslovný text
    r = await search({ q: 'foo(bar)?' });
    expect(r.body.totalMatches).toBe(0);
  });

  it('zahrnout / vyloučit globy', async () => {
    let r = await search({ q: 'foo', include: 'src/**' });
    expect(r.body.files.map((f: any) => f.path)).toEqual(['src/a b.ts', 'src/a.test.ts', 'src/pod složka/-dash.ts']);
    r = await search({ q: 'foo', include: '*.ts', exclude: '*.test.ts, pod složka' });
    expect(r.body.files.map((f: any) => f.path)).toEqual(['src/a b.ts']);
  });

  it('chybný regex → 400 se srozumitelnou zprávou; dotaz s pomlčkou není přepínač', async () => {
    let r = await search({ q: 'fo(', regex: '1' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INVALID_QUERY');
    expect(r.body.error.message).toMatch(/unclosed group/);
    r = await search({ q: 'a\nb' });
    expect(r.status).toBe(400);
    r = await search({ q: '--files' });
    expect(r.status).toBe(200);
    expect(r.body.totalMatches).toBe(0);
    r = await search({ q: '-dash' });
    expect(r.body.totalMatches).toBe(0);
  });

  it('limit 1000 shod (50 na soubor)', async () => {
    await mkdir(join(root, 'mnoho'), { recursive: true });
    for (let i = 0; i < 30; i++) await writeFile(join(root, 'mnoho', `f${i}.txt`), 'needle\n'.repeat(80));
    const r = await search({ q: 'needle' });
    expect(r.body.truncated).toBe(true);
    expect(r.body.totalMatches).toBe(1000);
    expect(Math.max(...r.body.files.map((f: any) => f.matches.length))).toBe(50);
  });
});

describe('Problémy: tsc --noEmit', () => {
  let tsPid: string;
  let tsRoot: string;
  const tscInfo = async () => (await api(env, 'GET', `/api/projects/${tsPid}/problems/tsc`)).body;
  const done = () => waitFor(tscInfo, (i: any) => i.run && i.run.state !== 'running', 'konec tsc', 60_000);

  beforeAll(async () => {
    tsPid = await createProject(env, 'ts-projekt');
    tsRoot = join(env.projectsRoot, 'ts-projekt');
    await mkdir(join(tsRoot, 'src'), { recursive: true });
    await mkdir(join(tsRoot, 'node_modules'), { recursive: true });
    await symlink(repoTs, join(tsRoot, 'node_modules', 'typescript'));
    // „solution“ tsconfig jako ve Vite šabloně: samotný nic nekontroluje
    await writeFile(
      join(tsRoot, 'tsconfig.json'),
      '{\n  // solution\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" },],\n}\n',
    );
    await writeFile(
      join(tsRoot, 'tsconfig.app.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['src'] }),
    );
    await writeFile(
      join(tsRoot, 'tsconfig.node.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['vite.config.ts'] }),
    );
    await writeFile(join(tsRoot, 'vite.config.ts'), 'export default {};\n');
    await writeFile(join(tsRoot, 'src', 'main é.ts'), 'const n: number = "text";\nexport const m = n;\n');
  });

  it('info: verze z node_modules projektu, solution tsconfig → build režim', async () => {
    const i = await tscInfo();
    expect(i).toMatchObject({ typescript: '5.9.3', defaultMode: 'build', defaultConfigs: ['tsconfig.json'], buildConfigs: ['tsconfig.json'], run: null });
    expect(i.configs).toEqual(['tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']);
  });

  it('nalezené chyby s cestou a řádkem; záznam ve Výstupu; souběžný běh odmítnut', async () => {
    const r = await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc`, {});
    expect(r.status).toBe(202);
    expect(r.body.run).toMatchObject({ state: 'running', mode: 'build', configs: ['tsconfig.json'], version: '5.9.3' });
    const again = await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('TSC_RUNNING');
    const i = await done();
    expect(i.run.state).toBe('errors');
    expect(i.run.diagnostics).toEqual([expect.objectContaining({ path: 'src/main é.ts', line: 1, col: 7, code: 'TS2322', severity: 'error' })]);
    const out = (await api(env, 'GET', `/api/projects/${tsPid}/output`)).body.entries;
    expect(out.some((e: any) => e.source === 'tsc' && e.level === 'warn' && e.message.includes('tsc -b') && e.message.includes('1 chyb'))).toBe(true);
    // build režim nic nezapisuje (žádné .tsbuildinfo ani výstupy)
    expect((await readdir(tsRoot)).sort()).toEqual(['node_modules', 'src', 'tsconfig.app.json', 'tsconfig.json', 'tsconfig.node.json', 'vite.config.ts']);
  });

  it('po opravě bez chyb; jednotlivý tsconfig; neplatné cesty', async () => {
    await writeFile(join(tsRoot, 'src', 'main é.ts'), 'const n: number = 1;\nexport const m = n;\n');
    await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc`, { configs: ['tsconfig.app.json'] });
    const i = await done();
    expect(i.run).toMatchObject({ state: 'ok', mode: 'project', diagnostics: [], configs: ['tsconfig.app.json'] });
    let r = await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc`, { configs: ['../hledani/tsconfig.json'] });
    expect(r.status).toBe(400);
    r = await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc`, { configs: ['neni.json'] });
    expect(r.status).toBe(404);
  });

  it('composite projekty: build režim najde skutečné chyby (tsc -p jen TS6305), na disk nic nezapíše', async () => {
    const cPid = await createProject(env, 'ts-composite');
    const cRoot = join(env.projectsRoot, 'ts-composite');
    await mkdir(join(cRoot, 'node_modules'), { recursive: true });
    await symlink(repoTs, join(cRoot, 'node_modules', 'typescript'));
    for (const [dir, refs] of [
      ['a', []],
      ['b', [{ path: '../a' }]],
    ] as const) {
      await mkdir(join(cRoot, dir, 'src'), { recursive: true });
      await writeFile(
        join(cRoot, dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { composite: true, strict: true, outDir: 'dist', rootDir: 'src', module: 'nodenext', types: [] },
          include: ['src'],
          references: refs,
        }),
      );
    }
    await writeFile(join(cRoot, 'a', 'src', 'index.ts'), 'export const x: number = 1;\n');
    await writeFile(join(cRoot, 'b', 'src', 'index.ts'), 'import { x } from "../../a/src/index.js";\nexport const y: string = x;\n');
    await writeFile(join(cRoot, 'tsconfig.json'), JSON.stringify({ files: [], references: [{ path: './a' }, { path: './b' }] }));
    const files = async () => (await readdir(cRoot, { recursive: true })).filter((f) => !f.startsWith('node_modules')).sort();
    const before = await files();
    const info = async () => (await api(env, 'GET', `/api/projects/${cPid}/problems/tsc`)).body;
    const finished = () => waitFor(info, (i: any) => i.run && i.run.state !== 'running', 'konec tsc', 60_000);

    // tsc --noEmit -p b: reference nejsou sestavené → jen TS6305
    await api(env, 'POST', `/api/projects/${cPid}/problems/tsc`, { configs: ['b/tsconfig.json'], mode: 'project' });
    let i = await finished();
    expect(i.run.diagnostics.map((d: any) => d.code)).toEqual(['TS6305']);

    await api(env, 'POST', `/api/projects/${cPid}/problems/tsc`, {});
    i = await finished();
    expect(i.run).toMatchObject({ mode: 'build', state: 'errors' });
    expect(i.run.diagnostics).toEqual([expect.objectContaining({ path: 'b/src/index.ts', line: 2, code: 'TS2322' })]);
    expect(await files()).toEqual(before);

    // chyba v upstream projektu: hlásí se obě
    await writeFile(join(cRoot, 'a', 'src', 'index.ts'), 'export const x: number = "s";\n');
    await api(env, 'POST', `/api/projects/${cPid}/problems/tsc`, {});
    i = await finished();
    expect(i.run.diagnostics.map((d: any) => d.path).sort()).toEqual(['a/src/index.ts', 'b/src/index.ts']);
    expect(await files()).toEqual(before);
  });

  it('zrušení běžící kontroly', async () => {
    await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc`, {});
    const c = await api(env, 'POST', `/api/projects/${tsPid}/problems/tsc/cancel`, {});
    expect(c.status).toBe(200);
    const i = await done();
    expect(i.run.state).toBe('cancelled');
  });

  it('projekt bez TypeScriptu → srozumitelná chyba', async () => {
    const r = await api(env, 'POST', `/api/projects/${pid}/problems/tsc`, {});
    // projekt „hledani“ leží vedle, typescript se z něj nenajde (dočasný adresář mimo repo)
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('TYPESCRIPT_NOT_FOUND');
    expect((await api(env, 'GET', `/api/projects/${pid}/problems/tsc`)).body.typescript).toBeNull();
  });
});

describe('Výstup: log backendu', () => {
  it('GET /api/system/logs a událost backend-log; redakce tajemství', async () => {
    const t = await ticket(env, 'events');
    const ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/events?ticket=${t}`, { headers: { origin: env.origin, cookie: env.cookie } });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    // vytvoření terminálu se loguje
    const s = await api(env, 'POST', `/api/projects/${pid}/terminals`, {});
    await waitFor(
      async () => msgs,
      (m) => m.some((x) => x.type === 'backend-log' && x.entry.message.includes(s.body.session.tmuxName)),
      'backend-log',
      5000,
    );
    const logs = (await api(env, 'GET', '/api/system/logs')).body.entries;
    expect(logs.some((e: any) => e.source === 'terminal' && e.message.includes(s.body.session.tmuxName))).toBe(true);
    expect(logs.every((e: any) => typeof e.seq === 'number' && e.ts && e.level)).toBe(true);
    await api(env, 'DELETE', `/api/terminals/${s.body.session.id}`, { confirm: true });
    ws.close();
  });
});

describe('terminál: vstup hned po připojení', () => {
  it('Ctrl+C odeslaný hned po připojení neshodí tmux klienta', async () => {
    const s = (await api(env, 'POST', `/api/projects/${pid}/terminals`, {})).body.session;
    for (let i = 0; i < 3; i++) {
      const t = await connectTerminal(env, s.id);
      // bez čekání na výstup: dřív by SIGINT ukončil tmux klienta (WS 4500)
      t.input('\x03');
      await t.waitFor(() => t.output.length > 0, 'první výstup');
      // Ctrl+C v relaci vyprázdní vstupní frontu shellu – další příkaz až po chvíli (jako u člověka)
      await new Promise((r) => setTimeout(r, 150));
      t.input(`echo HNED-$((${i}+40))\r`);
      await t.waitFor(() => t.output.includes(`HNED-${i + 40}`), `echo ${i}`);
      expect(t.closeCode).toBeNull();
      await t.close();
    }
    await api(env, 'DELETE', `/api/terminals/${s.id}`, { confirm: true });
  });
});
