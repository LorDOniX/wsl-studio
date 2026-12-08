import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { api, createProject, startTestServer, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let pid: string;
let root: string;

const search = async (params: Record<string, string>) => (await api(env, 'GET', `/api/projects/${pid}/search/content?${new URLSearchParams(params)}`)).body;
/** Požadavek na nahrazení přesně jako z UI: soubory a počty shod z výsledku hledání. */
const filesOf = (res: any) =>
  res.files.map((f: any, i: number) => ({
    path: f.path,
    expected: f.matches.reduce((a: number, m: any) => a + Math.max(1, m.count), 0),
    capped: f.matches.length >= 50 || (i === res.files.length - 1 && res.truncated),
  }));
const replace = (body: Record<string, unknown>) => api(env, 'POST', `/api/projects/${pid}/search/replace`, { confirm: true, ...body });

beforeAll(async () => {
  env = await startTestServer();
  pid = await createProject(env, 'nahrazovani');
  root = join(env.projectsRoot, 'nahrazovani');
  await mkdir(join(root, 'src', 'pod složka'), { recursive: true });
  await writeFile(join(root, 'src', 'a b.ts'), 'const kůň = "kůň";\nexport { kůň };\n');
  await writeFile(join(root, 'src', 'pod složka', 'crlf.ts'), Buffer.from('﻿kůň\r\nkoňský kůň\r\n', 'utf8'));
  await writeFile(join(root, 'src', 'skript.sh'), '#!/bin/sh\necho kůň\n');
  await chmod(join(root, 'src', 'skript.sh'), 0o755);
  await writeFile(join(root, 'src', 'dlouhy.ts'), `${'x'.repeat(3000)} kůň ${'y'.repeat(3000)} kůň\n`);
});
afterAll(async () => {
  await env?.cleanup();
});

describe('nahrazení v projektu', () => {
  it('celá slova: zápis po souborech, zachová BOM, CRLF i práva; záznam ve Výstupu', async () => {
    const res = await search({ q: 'kůň', word: '1', case: '1' });
    // dlouhý řádek: náhled ukáže jen první shodu, count je skutečný počet
    const long = res.files.find((f: any) => f.path === 'src/dlouhy.ts');
    expect(long.matches[0].count).toBe(2);
    const r = await replace({ q: 'kůň', word: true, case: true, replacement: 'pes', files: filesOf(res) });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ replacedFiles: 4, replacedMatches: 8 });
    expect(await readFile(join(root, 'src', 'a b.ts'), 'utf8')).toBe('const pes = "pes";\nexport { pes };\n');
    const crlf = await readFile(join(root, 'src', 'pod složka', 'crlf.ts'));
    expect(crlf.toString('utf8')).toBe('﻿pes\r\nkoňský pes\r\n');
    expect((await stat(join(root, 'src', 'skript.sh'))).mode & 0o777).toBe(0o755);
    const out = (await api(env, 'GET', `/api/projects/${pid}/output`)).body.entries;
    expect(out.some((e: any) => e.source === 'replace' && e.level === 'info' && e.message.includes('Nahrazeno „kůň“ → „pes“: 8 shod v 4 souborech'))).toBe(
      true,
    );
  });

  it('regex se skupinami; soubor změněný od hledání se přeskočí', async () => {
    await writeFile(join(root, 'src', 'v.ts'), 'let a = 1;\nlet b = 2;\n');
    await writeFile(join(root, 'src', 'w.ts'), 'let c = 3;\n');
    const res = await search({ q: 'let (\\w+) = (\\d+)', regex: '1', include: 'src/v.ts,src/w.ts' });
    expect(res.files).toHaveLength(2);
    // mezi hledáním a nahrazením přibude v w.ts další shoda
    await writeFile(join(root, 'src', 'w.ts'), 'let c = 3;\nlet d = 4;\n');
    const r = await replace({ q: 'let (\\w+) = (\\d+)', regex: true, replacement: 'const $1 = $2', files: filesOf(res) });
    expect(r.body.replacedFiles).toBe(1);
    expect(await readFile(join(root, 'src', 'v.ts'), 'utf8')).toBe('const a = 1;\nconst b = 2;\n');
    expect(await readFile(join(root, 'src', 'w.ts'), 'utf8')).toBe('let c = 3;\nlet d = 4;\n');
    expect(r.body.results.find((x: any) => x.path === 'src/w.ts')).toMatchObject({ status: 'skipped', count: 2 });
    expect(r.body.results.find((x: any) => x.path === 'src/w.ts').reason).toMatch(/nesouhlasí/);
  });

  it('neplatné požadavky: bez potvrzení, cesta mimo projekt, regex pro JS, prázdná shoda', async () => {
    let r = await api(env, 'POST', `/api/projects/${pid}/search/replace`, { q: 'a', replacement: 'b', files: [{ path: 'src/v.ts', expected: 1 }] });
    expect(r.status).toBe(400);
    r = await replace({ q: 'const', replacement: 'x', files: [{ path: '../mimo.ts', expected: 1 }] });
    expect(r.status === 400 || r.body.results?.[0]?.status === 'error').toBe(true);
    expect(await readFile(join(root, 'src', 'v.ts'), 'utf8')).toBe('const a = 1;\nconst b = 2;\n');
    r = await replace({ q: '(?P<x>a)', regex: true, replacement: 'b', files: [{ path: 'src/v.ts', expected: 1 }] });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INVALID_QUERY');
    r = await replace({ q: 'z*', regex: true, replacement: 'b', files: [{ path: 'src/v.ts', expected: 1 }] });
    expect(r.body.results[0]).toMatchObject({ status: 'skipped' });
    expect(r.body.results[0].reason).toMatch(/prázdnému/);
  });
});
