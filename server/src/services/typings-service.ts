import { spawn } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, posix, sep } from 'node:path';
import type { ProjectTypings } from '@wsls/shared';
import { log } from '../log.js';
import { sanitizedEnv } from './tmux.js';
import { resolveTypescript, stripJsonc } from './tsc-service.js';

/*
 * IntelliSense v Monacu bez LSP: backend posbírá deklarace (.d.ts) balíčků z node_modules projektu a výsledné
 * compilerOptions z tsconfigu; klient je přidá TS workeru Monaca jako „extra libs“ pod virtuální cestou projektu.
 * Jen čtení; jen node_modules uvnitř nakonfigurovaných kořenů projektů; s limity (velké monorepo nesmí zahltit prohlížeč).
 */

const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_PACKAGES = 400;
const DTS_RE = /\.d\.[cm]?ts$/;
/** Balíčky, které nemá smysl posílat (Monaco má vlastní TypeScript a jeho knihovny). */
const SKIP_PACKAGES = new Set(['typescript']);

/** Specifikátory modulů v deklaraci: import/export from, import('x'), require('x'), /// <reference path|types>. */
export function scanSpecifiers(text: string): { relative: string[]; bare: string[]; refPaths: string[]; refTypes: string[] } {
  const relativeSpecs: string[] = [];
  const bare: string[] = [];
  const refPaths: string[] = [];
  const refTypes: string[] = [];
  const add = (s: string) => (s.startsWith('.') ? relativeSpecs.push(s) : bare.push(s));
  for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"\n]+)['"]/g)) add(m[1]!);
  for (const m of text.matchAll(/^\s*\/\/\/\s*<reference\s+(path|types)\s*=\s*['"]([^'"\n]+)['"]/gm)) (m[1] === 'path' ? refPaths : refTypes).push(m[2]!);
  return { relative: relativeSpecs, bare, refPaths, refTypes };
}

/** Název balíčku a podcesta z holého specifikátoru (`@a/b/c` → `@a/b` + `c`); null pro node: a URL. */
export function packageOf(spec: string): { name: string; sub: string } | null {
  if (spec.startsWith('node:') || /^[a-z]+:\/\//i.test(spec) || spec.startsWith('/')) return null;
  const parts = spec.split('/');
  const n = spec.startsWith('@') ? 2 : 1;
  if (parts.length < n || parts.slice(0, n).some((p) => !p || p === '.' || p === '..')) return null;
  return { name: parts.slice(0, n).join('/'), sub: parts.slice(n).join('/') };
}

const typesName = (name: string) => `@types/${name.startsWith('@') ? name.slice(1).replace('/', '__') : name}`;

/** Všechny cesty k typům z `exports` (podmínky `types`, případně řetězce .d.ts); vzory s * se přeskočí. */
export function exportTypes(exp: unknown, subpath?: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown, key: string | null) => {
    if (typeof v === 'string') {
      if (!v.includes('*') && (key === 'types' || key === 'typings' || DTS_RE.test(v))) out.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
    const entries = Object.entries(exp);
    const isMap = entries.some(([k]) => k.startsWith('.'));
    if (isMap) {
      for (const [k, v] of entries) if (subpath === undefined || k === (subpath ? `./${subpath}` : '.')) walk(v, null);
      return out;
    }
  }
  if (!subpath) walk(exp, null);
  return out;
}

interface PkgJson {
  name?: unknown;
  version?: unknown;
  types?: unknown;
  typings?: unknown;
  exports?: unknown;
  typesVersions?: unknown;
  main?: unknown;
  type?: unknown;
}

/**
 * Výsledné compilerOptions přes TypeScript projektu (`convertToTSConfig` vrací názvy, ne čísla enumů – Monaco má
 * vlastní verzi TS). Výstup JSON na stdout.
 */
const OPTIONS_SCRIPT = `
const ts = require(process.env.WSLS_TS_DIR);
const path = require('path');
const file = path.resolve(process.env.WSLS_TS_CONFIG);
const host = Object.assign({}, ts.sys, { onUnRecoverableConfigFileDiagnostic() {} });
const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, host);
if (!parsed) process.exit(3);
const opts = ts.convertToTSConfig(parsed, file, ts.sys).compilerOptions || {};
if (parsed.options.baseUrl) opts.baseUrl = path.relative(process.cwd(), parsed.options.baseUrl).split(path.sep).join('/');
else if (opts.paths) opts.baseUrl = path.relative(process.cwd(), path.dirname(file)).split(path.sep).join('/');
process.stdout.write(JSON.stringify(opts));
`;

function runOptionsScript(root: string, tsDir: string, cfg: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', OPTIONS_SCRIPT], {
      cwd: root,
      env: { ...sanitizedEnv(), WSLS_TS_DIR: tsDir, WSLS_TS_CONFIG: cfg },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (out.length < 1024 * 1024) out += d;
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve(code === 0 ? (JSON.parse(out) as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

async function readJson(p: string): Promise<unknown> {
  return JSON.parse(stripJsonc(await readFile(p, 'utf8')));
}

/** tsconfig.json; u „solution“ (files: [] + references) první reference (např. tsconfig.app.json ve Vite). */
async function pickTsconfig(root: string): Promise<string | null> {
  try {
    const cfg = (await readJson(join(root, 'tsconfig.json'))) as { files?: unknown; include?: unknown; references?: { path?: unknown }[] };
    if (Array.isArray(cfg.files) && cfg.files.length === 0 && !cfg.include && Array.isArray(cfg.references)) {
      for (const r of cfg.references) {
        if (typeof r?.path !== 'string') continue;
        let p = posix.normalize(r.path.replace(/\\/g, '/'));
        if (!p.endsWith('.json')) p = posix.join(p, 'tsconfig.json');
        if (p.startsWith('../') || p.startsWith('/')) continue;
        if (await isFile(join(root, p))) return p;
      }
    }
    return 'tsconfig.json';
  } catch {
    if (await isFile(join(root, 'jsconfig.json'))) return 'jsconfig.json';
    return (await isFile(join(root, 'tsconfig.json'))) ? 'tsconfig.json' : null;
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function collectTypings(root: string, allowedRoots: string[]): Promise<ProjectTypings> {
  const started = Date.now();
  const allowed = (await Promise.all(allowedRoots.map((r) => realpath(r).catch(() => null)))).filter((r): r is string => !!r);
  const inAllowed = (p: string) => allowed.some((r) => p === r || p.startsWith(r + sep));

  /* ---- volby z tsconfigu ---- */
  const tsconfig = await pickTsconfig(root);
  let compilerOptions: Record<string, unknown> | null = null;
  let optionsSource: ProjectTypings['optionsSource'] = null;
  if (tsconfig) {
    const ts = await resolveTypescript(root);
    if (ts) {
      compilerOptions = await runOptionsScript(root, ts.dir, tsconfig);
      if (compilerOptions) optionsSource = 'typescript';
    }
    if (!compilerOptions) {
      try {
        const raw = (await readJson(join(root, tsconfig))) as { compilerOptions?: Record<string, unknown> };
        compilerOptions = raw.compilerOptions && typeof raw.compilerOptions === 'object' ? { ...raw.compilerOptions } : null;
        if (compilerOptions) {
          optionsSource = 'raw';
          if (typeof compilerOptions.baseUrl === 'string') compilerOptions.baseUrl = posix.join(posix.dirname(tsconfig), compilerOptions.baseUrl);
          else if (compilerOptions.paths) compilerOptions.baseUrl = posix.dirname(tsconfig);
        }
      } catch {
        /* nečitelný tsconfig */
      }
    }
  }

  /* ---- balíčky ---- */
  const files: ProjectTypings['files'] = [];
  const packages: ProjectTypings['packages'] = [];
  const skipped: ProjectTypings['skipped'] = [];
  let totalBytes = 0;
  let truncated = false;
  const seenPkg = new Set<string>();
  const queue: { name: string; from: string; subs: Set<string>; optional: boolean }[] = [];
  const pending = new Map<string, (typeof queue)[number]>();
  const enqueue = (name: string, from: string, sub = '', optional = false) => {
    if (seenPkg.has(name)) return;
    let q = pending.get(name);
    if (!q) {
      q = { name, from, subs: new Set(), optional };
      pending.set(name, q);
      queue.push(q);
    } else if (!optional) q.optional = false;
    if (sub) q.subs.add(sub);
  };

  let pkg: { dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object } = {};
  try {
    pkg = (await readJson(join(root, 'package.json'))) as typeof pkg;
  } catch {
    /* bez package.json */
  }
  for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    const deps = pkg[k];
    if (deps && typeof deps === 'object') for (const n of Object.keys(deps)) if (packageOf(n)?.name === n) enqueue(n, root);
  }
  // @types: podle compilerOptions.types, jinak vše z node_modules/@types (jako tsc)
  const typesOpt = compilerOptions?.types;
  if (Array.isArray(typesOpt)) {
    for (const t of typesOpt) {
      if (typeof t !== 'string') continue;
      const p = packageOf(t);
      if (!p) continue;
      enqueue(typesName(p.name), root, p.sub, true);
      enqueue(p.name, root, p.sub, true);
    }
  } else {
    for (let dir = root; inAllowed(dir); dir = dirname(dir)) {
      try {
        for (const e of await readdir(join(dir, 'node_modules', '@types'))) if (!e.startsWith('.')) enqueue(`@types/${e}`, root);
      } catch {
        /* není */
      }
      if (dirname(dir) === dir) break;
    }
  }

  /** Adresář balíčku (node resolution směrem nahoru); 'outside' = existuje, ale vede mimo kořeny projektů. */
  const findPkgDir = async (name: string, from: string): Promise<string | 'outside' | null> => {
    let outsideFound = false;
    for (let dir = from; ; dir = dirname(dir)) {
      const cand = join(dir, 'node_modules', name);
      if (await isFile(join(cand, 'package.json'))) {
        const real = await realpath(cand).catch(() => null);
        if (real && inAllowed(real)) return real;
        if (real) outsideFound = true;
      }
      if (dirname(dir) === dir || !inAllowed(dirname(dir))) return outsideFound ? 'outside' : null;
    }
  };
  /** balíčky bez vlastních typů – hlásí se, jen když se nenačetly ani jejich @types */
  const noTypes: string[] = [];

  while (queue.length) {
    const q = queue.shift()!;
    pending.delete(q.name);
    if (seenPkg.has(q.name)) continue;
    seenPkg.add(q.name);
    if (SKIP_PACKAGES.has(q.name)) continue;
    if (packages.length >= MAX_PACKAGES || files.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) {
      truncated = true;
      break;
    }
    const dir = await findPkgDir(q.name, q.from);
    if (dir === 'outside') {
      if (!q.optional) skipped.push({ name: q.name, reason: 'odkaz mimo kořeny projektů (nečte se)' });
      continue;
    }
    if (!dir) {
      // bez nainstalovaného balíčku zkusit @types (např. import 'lodash' → @types/lodash)
      if (!q.name.startsWith('@types/')) enqueue(typesName(q.name), q.from, [...q.subs][0] ?? '', true);
      if (!q.optional) skipped.push({ name: q.name, reason: 'není v node_modules' });
      continue;
    }
    let pj: PkgJson;
    try {
      pj = (await readJson(join(dir, 'package.json'))) as PkgJson;
    } catch {
      skipped.push({ name: q.name, reason: 'nečitelný package.json' });
      continue;
    }
    const base = `node_modules/${q.name}`;
    const entries = new Set<string>();
    for (const f of [pj.types, pj.typings]) if (typeof f === 'string') entries.add(f);
    for (const t of exportTypes(pj.exports)) entries.add(t);
    entries.add('index.d.ts');
    if (typeof pj.main === 'string') entries.add(pj.main.replace(/\.(m|c)?js$/, '.d.$1ts'));
    for (const sub of q.subs) {
      for (const t of exportTypes(pj.exports, sub)) entries.add(t);
      entries.add(`${sub}.d.ts`);
      entries.add(`${sub}/index.d.ts`);
    }

    let pkgBytes = 0;
    let pkgFiles = 0;
    const seenFile = new Set<string>();
    const fileQueue: string[] = [];
    const addCandidate = (relPath: string) => {
      const norm = posix.normalize(relPath.replace(/^\.\//, ''));
      if (norm.startsWith('..') || norm.startsWith('/') || norm.includes('node_modules/')) return;
      if (!seenFile.has(norm)) {
        seenFile.add(norm);
        fileQueue.push(norm);
      }
    };
    for (const e of entries) addCandidate(e);

    while (fileQueue.length) {
      const rel = fileQueue.shift()!;
      const abs = join(dir, rel);
      let real: string;
      try {
        real = await realpath(abs);
        if (!real.startsWith(dir + sep) || !(await stat(real)).isFile()) continue;
      } catch {
        continue;
      }
      const size = (await stat(real)).size;
      if (size > MAX_FILE_BYTES) {
        skipped.push({ name: `${q.name}/${rel}`, reason: `soubor nad ${MAX_FILE_BYTES / 1024 / 1024} MB` });
        continue;
      }
      if (pkgBytes + size > MAX_PACKAGE_BYTES || totalBytes + size > MAX_TOTAL_BYTES || files.length >= MAX_FILES) {
        truncated = true;
        if (pkgBytes + size > MAX_PACKAGE_BYTES)
          skipped.push({ name: q.name, reason: `deklarace nad ${MAX_PACKAGE_BYTES / 1024 / 1024} MB – načtena jen část` });
        break;
      }
      let content: string;
      try {
        content = await readFile(real, 'utf8');
      } catch {
        continue;
      }
      files.push({ path: `${base}/${rel}`, content });
      pkgBytes += size;
      pkgFiles++;
      totalBytes += size;
      const relDir = posix.dirname(rel);
      const sp = scanSpecifiers(content);
      // balíček s typy jako .ts zdrojáky (workspace) – sledovat i importy .ts
      const source = !DTS_RE.test(rel) && /\.[cm]?tsx?$/.test(rel);
      for (const r of [...sp.relative, ...sp.refPaths]) {
        const p = posix.join(relDir, r);
        if (DTS_RE.test(p)) addCandidate(p);
        else if (/\.(m|c)?js$/.test(p)) {
          addCandidate(p.replace(/\.(m|c)?js$/, '.d.$1ts'));
          if (source) addCandidate(p.replace(/\.(m|c)?js$/, '.$1ts'));
        } else if (/\.[cm]?tsx?$/.test(p)) {
          if (source) addCandidate(p);
          else addCandidate(p.replace(/\.ts$/, '.d.ts'));
        } else {
          addCandidate(`${p}.d.ts`);
          addCandidate(`${p}/index.d.ts`);
          if (source) {
            addCandidate(`${p}.ts`);
            addCandidate(`${p}/index.ts`);
          }
        }
      }
      for (const b of sp.bare) {
        const p = packageOf(b);
        if (p && p.name !== q.name) enqueue(p.name, dir, p.sub, true);
        else if (p && p.sub) {
          for (const t of exportTypes(pj.exports, p.sub)) addCandidate(t);
          addCandidate(`${p.sub}.d.ts`);
          addCandidate(`${p.sub}/index.d.ts`);
        }
      }
      for (const t of sp.refTypes) {
        const p = packageOf(t);
        if (!p) continue;
        enqueue(typesName(p.name), dir, p.sub, true);
        enqueue(p.name, dir, p.sub, true);
      }
    }
    if (!pkgFiles) {
      if (!q.name.startsWith('@types/')) enqueue(typesName(q.name), dir, [...q.subs][0] ?? '', true);
      if (!q.optional) noTypes.push(q.name);
      continue;
    }
    // zkrácený package.json – podle něj Monaco rozliší vstupní bod (types / exports)
    const slim = {
      name: pj.name,
      version: pj.version,
      type: pj.type,
      types: pj.types,
      typings: pj.typings,
      exports: pj.exports,
      typesVersions: pj.typesVersions,
    };
    const slimText = JSON.stringify(slim);
    files.push({ path: `${base}/package.json`, content: slimText });
    totalBytes += slimText.length;
    packages.push({ name: q.name, version: typeof pj.version === 'string' ? pj.version.slice(0, 40) : null, files: pkgFiles, bytes: pkgBytes });
  }

  const loaded = new Set(packages.map((p) => p.name));
  for (const n of noTypes) if (!loaded.has(typesName(n))) skipped.push({ name: n, reason: 'bez deklarací typů' });

  const elapsedMs = Date.now() - started;
  log.info('typings', `Typy pro ${root}: ${packages.length} balíčků, ${files.length} souborů, ${(totalBytes / 1024 / 1024).toFixed(1)} MB, ${elapsedMs} ms`);
  return {
    tsconfig,
    compilerOptions,
    optionsSource,
    files,
    packages,
    skipped: skipped.slice(0, 200),
    truncated,
    totalBytes,
    elapsedMs,
  };
}
