import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectService } from '../../server/src/services/project-service.js';
import { ApiError } from '../../server/src/errors.js';

let dir: string;
let svc: ProjectService;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wsls-proj-'));
  await mkdir(join(dir, 'root', 'alpha', 'nested'), { recursive: true });
  await mkdir(join(dir, 'outside'), { recursive: true });
  await writeFile(join(dir, 'root', 'alpha', 'package.json'), '{}');
  await mkdir(join(dir, 'root', 'čeština s mezerou'));
  await symlink(join(dir, 'outside'), join(dir, 'root', 'escape'));
  svc = new ProjectService(join(dir, 'state'), [join(dir, 'root'), join(dir, 'missing')]);
  await svc.init();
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

describe('ProjectService', () => {
  it('vypíše kořeny včetně neexistujících', async () => {
    const roots = await svc.listRoots();
    expect(roots.map((r) => r.exists)).toEqual([true, false]);
  });

  it('browse vrací jen adresáře s příznaky', async () => {
    const res = await svc.browse(0, '');
    const alpha = res.entries.find((e) => e.name === 'alpha')!;
    expect(alpha.hasPackageJson).toBe(true);
    expect(res.entries.some((e) => e.name === 'čeština s mezerou')).toBe(true);
  });

  it('přidá projekt a odmítne duplicitu', async () => {
    const p = await svc.add(0, 'alpha');
    expect(p.name).toBe('alpha');
    expect(await code(svc.add(0, './alpha/'))).toBe('PROJECT_EXISTS');
    const svc2 = new ProjectService(join(dir, 'state'), [join(dir, 'root')]);
    await svc2.init();
    expect((await svc2.list()).map((x) => x.id)).toEqual([p.id]);
  });

  it('odmítne traversal, absolutní cestu a únik přes symlink', async () => {
    expect(await code(svc.add(0, '../outside'))).toBe('PATH_INVALID');
    expect(await code(svc.add(0, join(dir, 'outside')))).toBe('PATH_INVALID');
    expect(await code(svc.add(0, 'escape'))).toBe('PATH_OUTSIDE_ROOT');
    expect(await code(svc.browse(0, 'escape'))).toBe('PATH_OUTSIDE_ROOT');
    expect(await code(svc.add(1, 'x'))).toBe('NOT_FOUND');
    expect(await code(svc.add(0, 'neexistuje'))).toBe('NOT_FOUND');
  });

  it('odebrání registrace nemaže soubory', async () => {
    const p = await svc.add(0, 'alpha');
    await svc.remove(p.id);
    expect(await svc.list()).toEqual([]);
    expect((await svc.browse(0, '')).entries.some((e) => e.name === 'alpha')).toBe(true);
  });
});
