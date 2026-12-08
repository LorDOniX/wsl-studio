import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileService, decodeText, detectEol, revisionOf } from '../../server/src/services/file-service.js';
import { IgnoreRules } from '../../server/src/services/ignore.js';
import { ApiError } from '../../server/src/errors.js';

let dir: string;
let root: string;
let svc: FileService;
const rules = new IgnoreRules(['.git'], ['node_modules', 'dist']);

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'wsls-fs-')));
  root = join(dir, 'proj');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, '.git'));
  await mkdir(join(root, 'node_modules', 'x'), { recursive: true });
  await mkdir(join(dir, 'outside'));
  await writeFile(join(dir, 'outside', 'secret.txt'), 'tajné');
  await writeFile(join(root, 'src', 'main.ts'), 'console.log(1);\n');
  await writeFile(join(root, 'src', 'b10.ts'), '');
  await writeFile(join(root, 'src', 'b2.ts'), '');
  await writeFile(join(root, 'čeština s mezerou.md'), '# Ahoj\r\nsvěte\r\n');
  await writeFile(join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
  await writeFile(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await symlink(join(dir, 'outside'), join(root, 'escape'));
  await symlink(join(dir, 'outside', 'secret.txt'), join(root, 'secret-link.txt'));
  await symlink(join(root, 'src', 'main.ts'), join(root, 'inner-link.ts'));
  svc = new FileService(root, rules, 1024 * 1024);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (err) {
    return err instanceof ApiError ? err.code : String(err);
  }
}

describe('pomocné funkce', () => {
  it('detekce EOL, BOM a binárního obsahu', () => {
    expect(detectEol('a\nb\n')).toBe('LF');
    expect(detectEol('a\r\nb\r\n')).toBe('CRLF');
    expect(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61]))).toEqual({ text: 'a', bom: true });
    expect(decodeText(Buffer.from([0x61, 0, 0x62]))).toBeNull();
    expect(decodeText(Buffer.from([0xc3, 0x28]))).toBeNull(); // neplatné UTF-8
    expect(decodeText(Buffer.from('žluťoučký', 'utf8'))).toEqual({ text: 'žluťoučký', bom: false });
  });
});

describe('FileService – čtení', () => {
  it('výpis adresáře: složky první, přirozené řazení, skryté .git, šedé node_modules', async () => {
    const root1 = await svc.listDir('');
    const names = root1.entries.map((e) => e.name);
    expect(names).not.toContain('.git');
    expect(names.indexOf('node_modules')).toBeLessThan(names.indexOf('bin.dat'));
    expect(root1.entries.find((e) => e.name === 'node_modules')!.excluded).toBe(true);
    expect(root1.entries.find((e) => e.name === 'escape')).toMatchObject({ type: 'symlink', targetType: null });
    expect(root1.entries.find((e) => e.name === 'inner-link.ts')).toMatchObject({ type: 'symlink', targetType: 'file' });
    expect((await svc.listDir('src')).entries.map((e) => e.name)).toEqual(['b2.ts', 'b10.ts', 'main.ts']);
  });

  it('text, CRLF, Unicode název, revize', async () => {
    const f = await svc.readFile('čeština s mezerou.md');
    expect(f.kind).toBe('text');
    if (f.kind !== 'text') return;
    expect(f.eol).toBe('CRLF');
    expect(f.content).toBe('# Ahoj\r\nsvěte\r\n');
    expect(f.revision).toBe(revisionOf(Buffer.from('# Ahoj\r\nsvěte\r\n')));
  });

  it('binární, obrázek a příliš velký soubor nejsou text', async () => {
    expect((await svc.readFile('bin.dat')).kind).toBe('binary');
    expect((await svc.readFile('logo.png')).kind).toBe('image');
    await writeFile(join(root, 'big.txt'), 'x'.repeat(2 * 1024 * 1024));
    expect((await svc.readFile('big.txt')).kind).toBe('too-large');
  });

  it('odmítne traversal, absolutní cesty a únik přes symlink', async () => {
    expect(await code(svc.readFile('../outside/secret.txt'))).toBe('PATH_INVALID');
    expect(await code(svc.readFile(join(dir, 'outside', 'secret.txt')))).toBe('PATH_INVALID');
    expect(await code(svc.readFile('escape/secret.txt'))).toBe('PATH_OUTSIDE_ROOT');
    expect(await code(svc.readFile('secret-link.txt'))).toBe('PATH_OUTSIDE_ROOT');
    expect(await code(svc.listDir('escape'))).toBe('PATH_OUTSIDE_ROOT');
    expect((await svc.readFile('inner-link.ts')).kind).toBe('text'); // symlink uvnitř projektu
  });
});

describe('FileService – zápis', () => {
  it('zápis s očekávanou revizí; konflikt nikdy nepřepíše disk', async () => {
    const f = await svc.readFile('src/main.ts');
    if (f.kind !== 'text') throw new Error('text');
    const w = await svc.writeFile('src/main.ts', 'console.log(2);\n', f.revision);
    expect(await readFile(join(root, 'src/main.ts'), 'utf8')).toBe('console.log(2);\n');
    // externí změna (agent) → starší revize musí selhat
    await writeFile(join(root, 'src/main.ts'), 'AGENT\n');
    let err: ApiError | null = null;
    try {
      await svc.writeFile('src/main.ts', 'moje\n', w.revision);
    } catch (e) {
      err = e as ApiError;
    }
    expect(err?.code).toBe('REVISION_CONFLICT');
    expect((err?.details as { currentRevision: string }).currentRevision).toBe(revisionOf(Buffer.from('AGENT\n')));
    expect(await readFile(join(root, 'src/main.ts'), 'utf8')).toBe('AGENT\n');
  });

  it('atomický zápis zachová oprávnění a BOM', async () => {
    await writeFile(join(root, 'run.sh'), '#!/bin/sh\n');
    await chmod(join(root, 'run.sh'), 0o755);
    const f = await svc.readFile('run.sh');
    if (f.kind !== 'text') throw new Error('text');
    await svc.writeFile('run.sh', '#!/bin/sh\necho hi\n', f.revision, true);
    expect((await stat(join(root, 'run.sh'))).mode & 0o777).toBe(0o755);
    const bytes = await readFile(join(root, 'run.sh'));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('expectedRevision null vytvoří soubor jen pokud neexistuje', async () => {
    await svc.writeFile('src/novy.ts', 'x', null);
    expect(await readFile(join(root, 'src/novy.ts'), 'utf8')).toBe('x');
    expect(await code(svc.writeFile('src/novy.ts', 'y', null))).toBe('ENTRY_EXISTS');
  });

  it('zápis přes symlink, do .git a mimo projekt je odmítnut', async () => {
    const link = await svc.readFile('inner-link.ts');
    if (link.kind !== 'text') throw new Error('text');
    expect(await code(svc.writeFile('inner-link.ts', 'x', link.revision))).toBe('SYMLINK_NOT_SUPPORTED');
    expect(await code(svc.writeFile('escape/secret.txt', 'x', null))).toBe('PATH_OUTSIDE_ROOT');
    expect(await code(svc.writeFile('.git/config', 'x', null))).toBe('READ_ONLY_PATH');
    expect(await code(svc.createEntry('.git/hooks', 'dir'))).toBe('READ_ONLY_PATH');
    expect(await readFile(join(dir, 'outside', 'secret.txt'), 'utf8')).toBe('tajné');
  });

  it('vytvoření, přejmenování bez přepsání, přesun do sebe sama, smazání', async () => {
    await svc.createEntry('nová složka', 'dir');
    await svc.createEntry('nová složka/-soubor.ts', 'file');
    expect(await code(svc.createEntry('nová složka', 'dir'))).toBe('ENTRY_EXISTS');
    expect(await code(svc.createEntry('neni/x.ts', 'file'))).toBe('NOT_FOUND');
    expect(await code(svc.renameEntry('src/b2.ts', 'src/main.ts'))).toBe('ENTRY_EXISTS');
    expect(await code(svc.renameEntry('src', 'src/vnoreny'))).toBe('PATH_INVALID');
    await svc.renameEntry('nová složka', 'src/přesunuto');
    expect((await svc.listDir('src/přesunuto')).entries.map((e) => e.name)).toEqual(['-soubor.ts']);
    const info = await svc.entryInfo('src');
    expect(info).toMatchObject({ type: 'dir', countTruncated: false });
    expect(info.count).toBe(5);
    await svc.deleteEntry('src');
    expect(await code(svc.listDir('src'))).toBe('NOT_FOUND');
    expect(await code(svc.deleteEntry(''))).toBe('PATH_INVALID');
  });

  it('smazání symlinku smaže jen odkaz, ne cíl mimo projekt', async () => {
    await svc.deleteEntry('escape');
    expect(await readFile(join(dir, 'outside', 'secret.txt'), 'utf8')).toBe('tajné');
  });
});
