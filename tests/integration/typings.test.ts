import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { collectTypings, exportTypes, packageOf, scanSpecifiers } from '../../server/src/services/typings-service.js';

let dir: string;
let root: string;
let outside: string;
const repoTs = resolve(import.meta.dirname, '../../node_modules/typescript');

const w = async (p: string, content: string) => {
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wsls-typings-'));
  root = join(dir, 'projects', 'app');
  outside = join(dir, 'mimo');
  const nm = join(root, 'node_modules');
  await w(
    join(root, 'package.json'),
    JSON.stringify({
      dependencies: { 'with-types': '1', 'exp-only': '1', untyped: '1', 'ws-src': '1', leak: '1', missing: '1' },
      devDependencies: { typescript: '5' },
    }),
  );
  await w(
    join(root, 'tsconfig.base.json'),
    '{ // komentář\n "compilerOptions": { "strict": true, "target": "ES2022", "jsx": "react-jsx", "lib": ["ES2023", "DOM"], "paths": { "@/*": ["./src/*"] } } }',
  );
  await w(join(root, 'tsconfig.json'), JSON.stringify({ extends: './tsconfig.base.json', compilerOptions: { noUnusedLocals: true }, include: ['src'] }));
  await mkdir(nm, { recursive: true });
  await symlink(repoTs, join(nm, 'typescript'));
  // types + relativní importy + holý import jiného balíčku + /// reference
  await w(join(nm, 'with-types', 'package.json'), JSON.stringify({ name: 'with-types', version: '1.2.3', types: 'dist/index.d.ts' }));
  await w(
    join(nm, 'with-types', 'dist', 'index.d.ts'),
    "/// <reference types=\"node\" />\nexport * from './a.js';\nimport type { Dep } from 'dep-pkg/sub';\nexport declare const d: Dep;\n",
  );
  await w(join(nm, 'with-types', 'dist', 'a.d.ts'), 'export declare const a: number;\n');
  await w(join(nm, 'with-types', 'dist', 'nepouzity.d.ts'), 'export declare const z: number;\n');
  await w(
    join(nm, 'dep-pkg', 'package.json'),
    JSON.stringify({ name: 'dep-pkg', exports: { '.': { types: './i.d.ts' }, './sub': { types: './sub.d.ts', default: './sub.js' } } }),
  );
  await w(join(nm, 'dep-pkg', 'sub.d.ts'), 'export type Dep = { x: 1 };\n');
  await w(join(nm, 'dep-pkg', 'i.d.ts'), 'export {};\n');
  await w(join(nm, '@types', 'node', 'package.json'), JSON.stringify({ name: '@types/node', version: '22.0.0', types: 'index.d.ts' }));
  await w(join(nm, '@types', 'node', 'index.d.ts'), 'declare var process: { env: Record<string, string> };\n');
  // typy jen v exports (podmínka types, vnořená import/require)
  await w(
    join(nm, 'exp-only', 'package.json'),
    JSON.stringify({
      name: 'exp-only',
      exports: { '.': { import: { types: './esm/index.d.mts' }, require: { types: './cjs/index.d.cts' } }, './*': { types: './x/*.d.ts' } },
    }),
  );
  await w(join(nm, 'exp-only', 'esm', 'index.d.mts'), 'export declare const e: 1;\n');
  await w(join(nm, 'exp-only', 'cjs', 'index.d.cts'), 'export declare const e: 1;\n');
  // bez typů → @types/untyped
  await w(join(nm, 'untyped', 'package.json'), JSON.stringify({ name: 'untyped', main: 'index.js' }));
  await w(join(nm, 'untyped', 'index.js'), 'module.exports = 1;\n');
  await w(join(nm, '@types', 'untyped', 'package.json'), JSON.stringify({ name: '@types/untyped', types: 'index.d.ts' }));
  await w(join(nm, '@types', 'untyped', 'index.d.ts'), 'declare const u: number; export = u;\n');
  // workspace balíček s typy jako .ts zdroji
  await w(join(dir, 'projects', 'ws-src', 'package.json'), JSON.stringify({ name: 'ws-src', types: './src/index.ts' }));
  await w(join(dir, 'projects', 'ws-src', 'src', 'index.ts'), "export * from './b.js';\n");
  await w(join(dir, 'projects', 'ws-src', 'src', 'b.ts'), 'export const b = 1;\n');
  await symlink(join(dir, 'projects', 'ws-src'), join(nm, 'ws-src'));
  // symlink mimo povolené kořeny → nečte se
  await w(join(outside, 'leak', 'package.json'), JSON.stringify({ name: 'leak', types: 'index.d.ts' }));
  await w(join(outside, 'leak', 'index.d.ts'), 'export declare const tajne: 1;\n');
  await symlink(join(outside, 'leak'), join(nm, 'leak'));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('typy z node_modules pro Monaco', () => {
  it('pomocné funkce: specifikátory, název balíčku, exports', () => {
    const sp = scanSpecifiers(
      'import a from \'./a\';\nexport * from "b/c";\nimport(\'./d.js\');\nimport x = require(\'e\');\n/// <reference path="./f.d.ts" />\n/// <reference types="node" />\n',
    );
    expect(sp).toEqual({ relative: ['./a', './d.js'], bare: ['b/c', 'e'], refPaths: ['./f.d.ts'], refTypes: ['node'] });
    expect(packageOf('@a/b/c/d')).toEqual({ name: '@a/b', sub: 'c/d' });
    expect(packageOf('react')).toEqual({ name: 'react', sub: '' });
    expect(packageOf('node:fs')).toBeNull();
    expect(packageOf('@a')).toBeNull();
    expect(exportTypes({ '.': { types: './i.d.ts' }, './s': { import: { types: './s.d.mts' } }, './*': { types: './*.d.ts' } }).sort()).toEqual([
      './i.d.ts',
      './s.d.mts',
    ]);
    expect(exportTypes({ '.': { types: './i.d.ts' }, './s': { types: './s.d.ts' } }, 's')).toEqual(['./s.d.ts']);
    expect(exportTypes('./index.d.ts')).toEqual(['./index.d.ts']);
  });

  it('sběr: vstupy, relativní a holé importy, @types, exports, workspace .ts, nic mimo kořeny', async () => {
    const t = await collectTypings(root, [join(dir, 'projects')]);
    const paths = t.files.map((f) => f.path).sort();
    expect(paths).toEqual(
      [
        'node_modules/@types/node/index.d.ts',
        'node_modules/@types/node/package.json',
        'node_modules/@types/untyped/index.d.ts',
        'node_modules/@types/untyped/package.json',
        'node_modules/dep-pkg/i.d.ts',
        'node_modules/dep-pkg/package.json',
        'node_modules/dep-pkg/sub.d.ts',
        'node_modules/exp-only/cjs/index.d.cts',
        'node_modules/exp-only/esm/index.d.mts',
        'node_modules/exp-only/package.json',
        'node_modules/with-types/dist/a.d.ts',
        'node_modules/with-types/dist/index.d.ts',
        'node_modules/with-types/package.json',
        'node_modules/ws-src/package.json',
        'node_modules/ws-src/src/b.ts',
        'node_modules/ws-src/src/index.ts',
      ].sort(),
    );
    expect(t.files.some((f) => f.content.includes('tajne'))).toBe(false);
    expect(t.skipped).toEqual([
      { name: 'leak', reason: 'odkaz mimo kořeny projektů (nečte se)' },
      { name: 'missing', reason: 'není v node_modules' },
    ]);
    expect(t.packages.find((p) => p.name === 'with-types')).toMatchObject({ version: '1.2.3', files: 2 });
    // zkrácený package.json bez main/skriptů
    expect(JSON.parse(t.files.find((f) => f.path === 'node_modules/untyped/package.json')?.content ?? 'null')).toBeNull();
    // volby přes TypeScript projektu (extends, JSONC), baseUrl pro paths relativně k projektu
    expect(t).toMatchObject({ tsconfig: 'tsconfig.json', optionsSource: 'typescript', truncated: false });
    expect(t.compilerOptions).toMatchObject({
      strict: true,
      target: 'es2022',
      jsx: 'react-jsx',
      noUnusedLocals: true,
      lib: ['es2023', 'dom'],
      baseUrl: '',
      paths: { '@/*': ['./src/*'] },
    });
  });

  it('bez TypeScriptu v projektu: volby přečtené ze souboru (bez extends)', async () => {
    const r2 = join(dir, 'projects', 'bez-ts');
    await w(join(r2, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "baseUrl": "src", "paths": { "~/*": ["*"] } } }');
    const t = await collectTypings(r2, [join(dir, 'projects')]);
    expect(t).toMatchObject({ optionsSource: 'raw', compilerOptions: { strict: true, baseUrl: 'src' }, files: [], packages: [] });
  });
});
