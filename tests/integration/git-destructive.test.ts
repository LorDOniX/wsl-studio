import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { api, createProject, startTestServer, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let pid: string;
let root: string;
let remote: string;
const savedEnv = { ...process.env };

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env }).trim();
const status = async () => (await api(env, 'GET', `/api/projects/${pid}/git/status`)).body;
const paths = (list: { path: string }[]) => list.map((c) => c.path);

beforeAll(async () => {
  env = await startTestServer();
  const gitconfig = join(env.dir, 'gitconfig');
  await writeFile(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';

  pid = await createProject(env, 'repo');
  root = join(env.projectsRoot, 'repo');
  remote = join(env.dir, 'remote.git');
  git(env.dir, 'init', '-q', '--bare', remote);
  git(root, 'init', '-q');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'a b.ts'), 'původní\n');
  await writeFile(join(root, '-dash.ts'), 'dash\n');
  await writeFile(join(root, 'src', 'čeština.ts'), 'žluťoučký\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', '-u', 'origin', 'main');
}, 30_000);

afterAll(async () => {
  process.env = savedEnv;
  await env.cleanup();
});

describe('zahodit změny', () => {
  it('bez potvrzení odmítnuto; sledované se vrátí podle indexu, připravené zůstanou, nesledované do koše', async () => {
    await writeFile(join(root, 'a b.ts'), 'změna\n');
    await writeFile(join(root, '-dash.ts'), 'připraveno\n');
    git(root, 'add', '--', '-dash.ts');
    await writeFile(join(root, '-dash.ts'), 'připraveno + další\n');
    await writeFile(join(root, 'nový.txt'), 'nový\n');
    await mkdir(join(root, 'gen', 'x'), { recursive: true });
    await writeFile(join(root, 'gen', 'x', 'y.txt'), 'y\n');
    await symlink('/etc/passwd', join(root, 'odkaz'));

    let r = await api(env, 'POST', `/api/projects/${pid}/git/discard`, { paths: ['a b.ts'] });
    expect(r.status).toBe(400);
    r = await api(env, 'POST', `/api/projects/${pid}/git/discard`, { paths: ['../mimo'], confirm: true });
    expect(r.status).toBe(400);
    r = await api(env, 'POST', `/api/projects/${pid}/git/discard`, { paths: ['.git/config'], confirm: true });
    expect(r.status).toBe(403);

    r = await api(env, 'POST', `/api/projects/${pid}/git/discard`, {
      paths: ['a b.ts', '-dash.ts', 'nový.txt', 'gen/x/y.txt', 'odkaz'],
      confirm: true,
    });
    expect(r.status).toBe(200);
    expect(await readFile(join(root, 'a b.ts'), 'utf8')).toBe('původní\n');
    // připravená verze zůstala v indexu i na disku
    expect(await readFile(join(root, '-dash.ts'), 'utf8')).toBe('připraveno\n');
    expect(existsSync(join(root, 'nový.txt'))).toBe(false);
    expect(existsSync(join(root, 'odkaz'))).toBe(false);
    expect(existsSync('/etc/passwd')).toBe(true);
    const trash = r.body.trashDir as string;
    expect(trash.startsWith(join(env.stateDir, 'trash'))).toBe(true);
    expect(await readFile(join(trash, 'nový.txt'), 'utf8')).toBe('nový\n');
    expect(await readFile(join(trash, 'gen', 'x', 'y.txt'), 'utf8')).toBe('y\n');
    const st = await status();
    expect(paths(st.unstaged)).toEqual([]);
    expect(paths(st.staged)).toEqual(['-dash.ts']);
    expect(paths(st.untracked)).toEqual([]);
    const out = (await api(env, 'GET', `/api/projects/${pid}/output`)).body.entries;
    expect(out.some((e: any) => e.source === 'git' && e.message.includes('do koše'))).toBe(true);
  });

  it('soubor bez nepřipravených změn → 409', async () => {
    const r = await api(env, 'POST', `/api/projects/${pid}/git/discard`, { paths: ['-dash.ts'], confirm: true });
    expect(r.status).toBe(409);
    git(root, 'commit', '-qm', 'dash');
    git(root, 'push', '-q');
  });
});

describe('stash', () => {
  it('uložit (i nesledované), seznam, apply, pop, drop s ověřením hashe', async () => {
    let r = await api(env, 'POST', `/api/projects/${pid}/git/stash`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('NOTHING_TO_STASH');

    await writeFile(join(root, 'a b.ts'), 'stash 1\n');
    r = await api(env, 'POST', `/api/projects/${pid}/git/stash`, { message: 'první' });
    expect(r.status).toBe(200);
    await writeFile(join(root, 'src', 'čeština.ts'), 'stash 2\n');
    await writeFile(join(root, 'nesledovaný.txt'), 'u\n');
    r = await api(env, 'POST', `/api/projects/${pid}/git/stash`, { message: 'druhý; rm -rf /', includeUntracked: true });
    expect(r.status).toBe(200);
    expect(existsSync(join(root, 'nesledovaný.txt'))).toBe(false);

    const list = (await api(env, 'GET', `/api/projects/${pid}/git/stashes`)).body.stashes;
    expect(list.map((s: any) => [s.index, s.message])).toEqual([
      [0, 'On main: druhý; rm -rf /'],
      [1, 'On main: první'],
    ]);

    // špatný hash → 409 (indexy se mohly posunout)
    r = await api(env, 'POST', `/api/projects/${pid}/git/stash/apply`, { index: 0, hash: list[1].hash });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('STATE_CHANGED');

    r = await api(env, 'POST', `/api/projects/${pid}/git/stash/apply`, { index: 0, hash: list[0].hash, pop: true });
    expect(r.status).toBe(200);
    expect(await readFile(join(root, 'nesledovaný.txt'), 'utf8')).toBe('u\n');
    expect(await readFile(join(root, 'src', 'čeština.ts'), 'utf8')).toBe('stash 2\n');
    let after = (await api(env, 'GET', `/api/projects/${pid}/git/stashes`)).body.stashes;
    expect(after).toHaveLength(1);

    r = await api(env, 'POST', `/api/projects/${pid}/git/stash/drop`, { index: 0, hash: after[0].hash });
    expect(r.status).toBe(400); // bez potvrzení
    r = await api(env, 'POST', `/api/projects/${pid}/git/stash/drop`, { index: 0, hash: after[0].hash, confirm: true });
    expect(r.status).toBe(200);
    after = (await api(env, 'GET', `/api/projects/${pid}/git/stashes`)).body.stashes;
    expect(after).toEqual([]);
    git(root, 'checkout', '-q', '--', '.');
    await api(env, 'POST', `/api/projects/${pid}/git/discard`, { paths: ['nesledovaný.txt'], confirm: true });
  });
});

describe('stash v projektu, který je podadresářem repozitáře', () => {
  it('uloží jen soubory projektu (i s * a [ ] v názvu adresáře)', async () => {
    const subRoot = join(root, 'sub [*]');
    await mkdir(subRoot, { recursive: true });
    await writeFile(join(subRoot, 'x.ts'), 'x\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'sub');
    git(root, 'push', '-q');
    const sub = await createProject(env, 'repo/sub [*]');
    await writeFile(join(subRoot, 'x.ts'), 'změna v sub\n');
    await writeFile(join(subRoot, 'nový.ts'), 'n\n');
    await writeFile(join(root, 'a b.ts'), 'změna mimo sub\n');
    const r = await api(env, 'POST', `/api/projects/${sub}/git/stash`, { includeUntracked: true });
    expect(r.status).toBe(200);
    expect(await readFile(join(subRoot, 'x.ts'), 'utf8')).toBe('x\n');
    expect(existsSync(join(subRoot, 'nový.ts'))).toBe(false);
    // mimo projekt zůstalo
    expect(await readFile(join(root, 'a b.ts'), 'utf8')).toBe('změna mimo sub\n');
    const list = (await api(env, 'GET', `/api/projects/${sub}/git/stashes`)).body.stashes;
    const p = await api(env, 'POST', `/api/projects/${sub}/git/stash/apply`, { index: 0, hash: list[0].hash, pop: true });
    expect(p.status).toBe(200);
    expect(await readFile(join(subRoot, 'nový.ts'), 'utf8')).toBe('n\n');
    git(root, 'checkout', '-q', '--', '.');
    await api(env, 'POST', `/api/projects/${sub}/git/discard`, { paths: ['nový.ts'], confirm: true });
    expect((await status()).untracked).toEqual([]);
  });
});

describe('srovnat s remote (reset --hard @{upstream})', () => {
  it('náhled vyjmenuje ztracené commity a změny; zastaralý náhled se odmítne; záloha do stash, nesledované do koše', async () => {
    // remote má nový commit, lokálně jiné dva commity + změny
    const other = join(env.dir, 'other');
    git(env.dir, 'clone', '-q', remote, other);
    await writeFile(join(other, 'remote.txt'), 'z remote\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-qm', 'remote commit');
    git(other, 'push', '-q');
    git(root, 'fetch', '-q');
    await writeFile(join(root, 'lokální.txt'), '1\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'lokální 1');
    await writeFile(join(root, 'lokální.txt'), '2\n');
    git(root, 'commit', '-qam', 'lokální 2');
    await writeFile(join(root, 'a b.ts'), 'necommitnuto\n');
    await writeFile(join(root, 'smetí.log'), 'x\n');

    const pv = (await api(env, 'GET', `/api/projects/${pid}/git/reset-preview`)).body;
    expect(pv).toMatchObject({ branch: 'main', upstream: 'origin/main', lostTotal: 2, behind: 1, changed: ['a b.ts'], untracked: ['smetí.log'], prefix: '' });
    expect(pv.lost.map((c: any) => c.subject)).toEqual(['lokální 2', 'lokální 1']);
    const oldHead = git(root, 'rev-parse', 'HEAD');
    expect(pv.head).toBe(oldHead);

    let r = await api(env, 'POST', `/api/projects/${pid}/git/reset-upstream`, { head: pv.head, upstreamHash: pv.upstreamHash });
    expect(r.status).toBe(400);
    // mezitím nový commit → náhled je zastaralý
    git(root, 'commit', '-q', '--allow-empty', '-m', 'lokální 3');
    r = await api(env, 'POST', `/api/projects/${pid}/git/reset-upstream`, { confirm: true, head: pv.head, upstreamHash: pv.upstreamHash });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('STATE_CHANGED');
    expect(git(root, 'log', '-1', '--format=%s')).toBe('lokální 3');

    const pv2 = (await api(env, 'GET', `/api/projects/${pid}/git/reset-preview`)).body;
    r = await api(env, 'POST', `/api/projects/${pid}/git/reset-upstream`, {
      confirm: true,
      head: pv2.head,
      upstreamHash: pv2.upstreamHash,
      backup: true,
      removeUntracked: true,
    });
    expect(r.status).toBe(200);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'origin/main'));
    expect(await readFile(join(root, 'remote.txt'), 'utf8')).toBe('z remote\n');
    expect(existsSync(join(root, 'lokální.txt'))).toBe(false);
    expect(await readFile(join(root, 'a b.ts'), 'utf8')).toBe('původní\n');
    expect(existsSync(join(root, 'smetí.log'))).toBe(false);
    expect(await readFile(join(r.body.trashDir, 'smetí.log'), 'utf8')).toBe('x\n');
    // záloha necommitnutých změn ve stash
    const stashes = (await api(env, 'GET', `/api/projects/${pid}/git/stashes`)).body.stashes;
    expect(stashes[0].message).toContain('záloha před reset --hard na origin/main');
    expect(git(root, 'show', `${stashes[0].hash}:a b.ts`)).toBe('necommitnuto');
    // ve Výstupu je předchozí HEAD pro návrat
    const out = (await api(env, 'GET', `/api/projects/${pid}/output`)).body.entries;
    expect(out.some((e: any) => e.message.includes(`git reset --hard ${pv2.head.slice(0, 12)}`))).toBe(true);
    expect((await readdir(join(env.stateDir, 'trash'))).length).toBeGreaterThanOrEqual(2);
  });

  it('bez upstreamu → srozumitelná chyba', async () => {
    git(root, 'switch', '-q', '-c', 'bez-upstreamu');
    const r = await api(env, 'GET', `/api/projects/${pid}/git/reset-preview`);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('GIT_NO_UPSTREAM');
    git(root, 'switch', '-q', 'main');
  });
});
