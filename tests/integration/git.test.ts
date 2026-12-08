import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import WebSocket from 'ws';
import { api, createProject, startTestServer, ticket, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let pid: string;
let root: string;
const savedEnv = { ...process.env };

/** Git v testu: izolovaná globální konfigurace (žádné credential helpery ani identita uživatele). */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env });
}

const status = async (id = pid) => {
  const r = await api(env, 'GET', `/api/projects/${id}/git/status`);
  expect(r.status).toBe(200);
  return r.body;
};
const names = (list: { path: string; status: string }[]) => list.map((c) => `${c.status} ${c.path}`);

beforeAll(async () => {
  env = await startTestServer();
  const gitconfig = join(env.dir, 'gitconfig');
  await writeFile(gitconfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_ASKPASS;
  delete process.env.SSH_ASKPASS;

  pid = await createProject(env, 'repo');
  root = join(env.projectsRoot, 'repo');
}, 30_000);

afterAll(async () => {
  process.env = savedEnv;
  await env.cleanup();
});

describe('git', () => {
  it('projekt bez repozitáře', async () => {
    expect(await status()).toEqual({ isRepo: false, reason: null });
    const r = await api(env, 'GET', `/api/projects/${pid}/git/diff?path=a&mode=unstaged`);
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_A_GIT_REPO');
  });

  it('status a diff s mezerami, pomlčkou, češtinou a znaky vzorů v názvech', async () => {
    git(root, 'init', '-q');
    await mkdir(join(root, 'src'));
    const files: Record<string, string> = {
      'a b.ts': 'a\n',
      '-dash.ts': 'dash\n',
      'čeština.ts': 'žluťoučký\n',
      'x*.ts': 'hvězda\n',
      'xa.ts': 'xa\n',
      'xy.ts': 'přejmenuj mě\n',
      'src/main.ts': 'main\n',
    };
    for (const [n, c] of Object.entries(files)) await writeFile(join(root, n), c);
    await writeFile(join(root, 'img.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'init');

    await writeFile(join(root, 'a b.ts'), 'a\nzměna\n');
    await unlink(join(root, '-dash.ts'));
    await writeFile(join(root, 'nový soubor.ts'), 'nový\n');
    git(root, 'mv', 'xy.ts', 'src/yz.ts');
    await writeFile(join(root, 'čeština.ts'), 'žluťoučký\nkůň\n');
    git(root, 'add', '--', 'čeština.ts');
    await writeFile(join(root, 'čeština.ts'), 'žluťoučký\nkůň\núpěl\n');
    await writeFile(join(root, 'img.bin'), Buffer.from([0, 9, 9, 0]));

    const st = await status();
    expect(st).toMatchObject({ isRepo: true, branch: 'main', initial: false, upstream: null, prefix: '', operation: null });
    expect(st.head).toMatch(/^[0-9a-f]{7}$/);
    expect(names(st.staged)).toEqual(['M čeština.ts', 'R src/yz.ts']);
    expect(st.staged[1].origPath).toBe('xy.ts');
    expect(names(st.unstaged)).toEqual(['D -dash.ts', 'M a b.ts', 'M čeština.ts', 'M img.bin']);
    expect(names(st.untracked)).toEqual(['? nový soubor.ts']);

    const diff = async (path: string, mode: string, origPath?: string) => {
      const q = new URLSearchParams({ path, mode, ...(origPath ? { origPath } : {}) });
      const r = await api(env, 'GET', `/api/projects/${pid}/git/diff?${q}`);
      expect(r.status).toBe(200);
      return r.body;
    };
    expect(await diff('a b.ts', 'unstaged')).toMatchObject({ original: 'a\n', modified: 'a\nzměna\n', binary: false });
    // staged: HEAD ↔ index, pracovní strom: index ↔ disk
    expect(await diff('čeština.ts', 'staged')).toMatchObject({ original: 'žluťoučký\n', modified: 'žluťoučký\nkůň\n' });
    expect(await diff('čeština.ts', 'unstaged')).toMatchObject({ original: 'žluťoučký\nkůň\n', modified: 'žluťoučký\nkůň\núpěl\n' });
    expect(await diff('src/yz.ts', 'staged', 'xy.ts')).toMatchObject({ original: 'přejmenuj mě\n', modified: 'přejmenuj mě\n' });
    expect(await diff('-dash.ts', 'unstaged')).toMatchObject({ original: 'dash\n', modified: null });
    expect(await diff('nový soubor.ts', 'untracked')).toMatchObject({ original: null, modified: 'nový\n' });
    expect(await diff('img.bin', 'unstaged')).toMatchObject({ binary: true, original: null, modified: null });
  });

  it('stage/unstage: doslovné cesty, smazání, přejmenování; cesty mimo projekt a .git odmítnuty', async () => {
    await writeFile(join(root, 'x*.ts'), 'hvězda 2\n');
    await writeFile(join(root, 'xa.ts'), 'xa 2\n');
    let r = await api(env, 'POST', `/api/projects/${pid}/git/stage`, { paths: ['x*.ts', '-dash.ts', 'nový soubor.ts', 'a b.ts'] });
    expect(r.status).toBe(200);
    let st = await status();
    // „x*.ts“ se nebere jako vzor → xa.ts zůstane nepřipravený
    expect(names(st.staged)).toEqual(['D -dash.ts', 'M a b.ts', 'M čeština.ts', 'A nový soubor.ts', 'R src/yz.ts', 'M x*.ts']);
    expect(names(st.unstaged)).toEqual(['M čeština.ts', 'M img.bin', 'M xa.ts']);

    // unstage přejmenování = obě cesty
    r = await api(env, 'POST', `/api/projects/${pid}/git/unstage`, { paths: ['src/yz.ts', 'xy.ts', 'a b.ts'] });
    expect(r.status).toBe(200);
    st = await status();
    expect(names(st.staged)).toEqual(['D -dash.ts', 'M čeština.ts', 'A nový soubor.ts', 'M x*.ts']);
    expect(names(st.unstaged)).toEqual(['M a b.ts', 'M čeština.ts', 'M img.bin', 'M xa.ts', 'D xy.ts']);
    expect(names(st.untracked)).toEqual(['? src/yz.ts']);

    for (const [paths, code] of [
      [['../mimo'], 'PATH_INVALID'],
      [['/etc/passwd'], 'PATH_INVALID'],
      [['.git/config'], 'READ_ONLY_PATH'],
    ] as const) {
      r = await api(env, 'POST', `/api/projects/${pid}/git/stage`, { paths });
      expect(r.body.error.code).toBe(code);
    }
    r = await api(env, 'POST', `/api/projects/${pid}/git/stage`, { paths: [] });
    expect(r.status).toBe(400);
  });

  it('commit: prázdná zpráva odmítnuta, zpráva beze změny (i řádky s #), nic připraveno → 409', async () => {
    let r = await api(env, 'POST', `/api/projects/${pid}/git/commit`, { message: '   \n' });
    expect(r.status).toBe(400);
    const message = 'Oprava: „čeština“ a mezery\n\n# tento řádek není komentář\n- bod';
    r = await api(env, 'POST', `/api/projects/${pid}/git/commit`, { message });
    expect(r.status).toBe(200);
    expect(r.body.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(git(root, 'log', '-1', '--format=%B').trim()).toBe(message);
    const st = await status();
    expect(st.staged).toEqual([]);
    expect(st.head).toBe(r.body.commit.slice(0, 7));

    r = await api(env, 'POST', `/api/projects/${pid}/git/commit`, { message: 'nic' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('NOTHING_TO_COMMIT');
    // výsledek je i ve Výstupu
    const out = await api(env, 'GET', `/api/projects/${pid}/output`);
    expect(out.body.entries.some((e: any) => e.source === 'git' && e.message.includes('Oprava'))).toBe(true);
  });

  it('větve: založení, přepnutí, neplatné názvy', async () => {
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'vše');
    let r = await api(env, 'POST', `/api/projects/${pid}/git/switch`, { branch: 'feature/čeština-1', create: true });
    expect(r.status).toBe(200);
    expect((await status()).branch).toBe('feature/čeština-1');
    r = await api(env, 'GET', `/api/projects/${pid}/git/branches`);
    expect(r.body.current).toBe('feature/čeština-1');
    expect(r.body.local.map((b: any) => b.name)).toEqual(['feature/čeština-1', 'main']);

    r = await api(env, 'POST', `/api/projects/${pid}/git/switch`, { branch: 'a..b', create: true });
    expect(r.body.error.code).toBe('INVALID_BRANCH');
    r = await api(env, 'POST', `/api/projects/${pid}/git/switch`, { branch: '-f', create: false });
    expect(r.status).toBe(400);
    r = await api(env, 'POST', `/api/projects/${pid}/git/switch`, { branch: 'neexistuje' });
    expect(r.body.error.code).toBe('GIT_FAILED');

    // Změna, kterou by přepnutí přepsalo → git odmítne, nic se neztratí
    git(root, 'switch', '-q', 'main');
    git(root, 'switch', '-q', 'feature/čeština-1');
    await writeFile(join(root, 'a b.ts'), 'jen ve feature\n');
    git(root, 'commit', '-qam', 'feature');
    await writeFile(join(root, 'a b.ts'), 'rozdělaná práce\n');
    r = await api(env, 'POST', `/api/projects/${pid}/git/switch`, { branch: 'main' });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/přepsaly/);
    git(root, 'checkout', '-q', '--', 'a b.ts');
    r = await api(env, 'POST', `/api/projects/${pid}/git/switch`, { branch: 'main' });
    expect(r.status).toBe(200);
  });

  it('push/fetch/pull s lokálním remote; bez upstreamu 409 a pak -u', async () => {
    const remote = join(env.dir, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git(root, 'remote', 'add', 'origin', remote);

    let r = await api(env, 'POST', `/api/projects/${pid}/git/push`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('GIT_NO_UPSTREAM');
    r = await api(env, 'POST', `/api/projects/${pid}/git/push`, { setUpstream: true });
    expect(r.status).toBe(200);
    let st = await status();
    expect(st).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 0 });

    // Někdo jiný pushne → fetch ukáže behind 1, pull --ff-only dorovná
    const other = join(env.dir, 'other');
    execFileSync('git', ['clone', '-q', remote, other]);
    await writeFile(join(other, 'cizí.ts'), 'x\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-qm', 'cizí');
    git(other, 'push', '-q');
    r = await api(env, 'POST', `/api/projects/${pid}/git/fetch`, {});
    expect(r.status).toBe(200);
    expect(await status()).toMatchObject({ ahead: 0, behind: 1 });
    r = await api(env, 'POST', `/api/projects/${pid}/git/pull`, {});
    expect(r.status).toBe(200);
    st = await status();
    expect(st).toMatchObject({ ahead: 0, behind: 0 });

    // Rozejité větve: push odmítnut, pull --ff-only odmítnut, nic se nepřepíše (žádný force)
    await writeFile(join(other, 'cizí.ts'), 'y\n');
    git(other, 'commit', '-qam', 'cizí 2');
    git(other, 'push', '-q');
    await writeFile(join(root, 'lokální.ts'), 'l\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'lokální');
    r = await api(env, 'POST', `/api/projects/${pid}/git/push`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/pull/);
    r = await api(env, 'POST', `/api/projects/${pid}/git/pull`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/fast-forward/);
    expect(git(remote, 'log', '-1', '--format=%s', 'main').trim()).toBe('cizí 2');
  }, 30_000);

  it('vzdálený repozitář vyžaduje přihlášení → GIT_AUTH_REQUIRED (žádný dotaz na heslo, nic neuloženo)', async () => {
    const srv: Server = createServer((_req, res) => {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' });
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    git(root, 'remote', 'add', 'secured', `http://127.0.0.1:${port}/repo.git`);
    git(root, 'config', 'branch.main.remote', 'secured');
    try {
      const r = await api(env, 'POST', `/api/projects/${pid}/git/fetch`, {});
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('GIT_AUTH_REQUIRED');
    } finally {
      git(root, 'config', 'branch.main.remote', 'origin');
      srv.close();
    }
  }, 20_000);

  it('projekt jako podadresář repozitáře: cesty relativní k projektu, změny mimo projekt jen jako počet', async () => {
    const mono = join(env.projectsRoot, 'mono');
    const sub = await createProject(env, 'mono/packages/app');
    git(mono, 'init', '-q');
    await writeFile(join(mono, 'packages/app/index.ts'), 'app\n');
    await writeFile(join(mono, 'root.ts'), 'root\n');
    git(mono, 'add', '-A');
    git(mono, 'commit', '-qm', 'init');
    await writeFile(join(mono, 'packages/app/index.ts'), 'app 2\n');
    await writeFile(join(mono, 'root.ts'), 'root 2\n');
    git(mono, 'add', 'root.ts');
    await writeFile(join(mono, 'mimo.ts'), 'x\n');

    const st = await status(sub);
    expect(st.prefix).toBe('packages/app/');
    expect(names(st.unstaged)).toEqual(['M index.ts']);
    expect(st.staged).toEqual([]);
    expect(st.outside).toEqual({ staged: 1, other: 1 });
    let r = await api(env, 'GET', `/api/projects/${sub}/git/diff?path=index.ts&mode=unstaged`);
    expect(r.body).toMatchObject({ original: 'app\n', modified: 'app 2\n' });
    r = await api(env, 'POST', `/api/projects/${sub}/git/stage`, { paths: ['index.ts'] });
    expect(r.status).toBe(200);
    expect(git(mono, 'diff', '--cached', '--name-only').trim().split('\n')).toEqual(['packages/app/index.ts', 'root.ts']);
  });

  it('repozitář bez commitu: unstage jen vyjme z indexu', async () => {
    const id = await createProject(env, 'novy');
    const dir = join(env.projectsRoot, 'novy');
    git(dir, 'init', '-q');
    await writeFile(join(dir, 'první.ts'), '1\n');
    let r = await api(env, 'POST', `/api/projects/${id}/git/stage`, { paths: ['první.ts'] });
    expect(r.status).toBe(200);
    let st = await status(id);
    expect(st).toMatchObject({ initial: true, head: null, branch: 'main' });
    expect(names(st.staged)).toEqual(['A první.ts']);
    r = await api(env, 'POST', `/api/projects/${id}/git/unstage`, { paths: ['první.ts'] });
    expect(r.status).toBe(200);
    st = await status(id);
    expect(st.staged).toEqual([]);
    expect(names(st.untracked)).toEqual(['? první.ts']);
  });

  it('konflikt při merge: sekce Konflikty, porovnání se značkami, označení jako vyřešené, commit', async () => {
    const id = await createProject(env, 'konflikt');
    const dir = join(env.projectsRoot, 'konflikt');
    git(dir, 'init', '-q');
    await writeFile(join(dir, 'spor.ts'), 'základ\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'základ');
    git(dir, 'switch', '-qc', 'druha');
    await writeFile(join(dir, 'spor.ts'), 'druhá\n');
    git(dir, 'commit', '-qam', 'druhá');
    git(dir, 'switch', '-q', 'main');
    await writeFile(join(dir, 'spor.ts'), 'hlavní\n');
    git(dir, 'commit', '-qam', 'hlavní');
    expect(() => git(dir, 'merge', 'druha')).toThrow();

    let st = await status(id);
    expect(st.operation).toBe('merge');
    expect(st.conflicted).toEqual([{ path: 'spor.ts', origPath: null, status: 'U', conflict: 'UU', submodule: false }]);
    expect(st.staged).toEqual([]);
    expect(st.unstaged).toEqual([]);
    const d = await api(env, 'GET', `/api/projects/${id}/git/diff?path=spor.ts&mode=conflict`);
    expect(d.body.original).toBe('hlavní\n');
    expect(d.body.modified).toContain('<<<<<<< HEAD');

    // commit s nevyřešeným konfliktem git odmítne
    let r = await api(env, 'POST', `/api/projects/${id}/git/commit`, { message: 'merge' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    await writeFile(join(dir, 'spor.ts'), 'vyřešeno\n');
    r = await api(env, 'POST', `/api/projects/${id}/git/stage`, { paths: ['spor.ts'] });
    expect(r.status).toBe(200);
    st = await status(id);
    expect(st.conflicted).toEqual([]);
    expect(names(st.staged)).toEqual(['M spor.ts']);
    r = await api(env, 'POST', `/api/projects/${id}/git/commit`, { message: 'Merge druha' });
    expect(r.status).toBe(200);
    st = await status(id);
    expect(st.operation).toBeNull();
    expect(git(dir, 'log', '-1', '--format=%P').split(' ')).toHaveLength(2);
  });

  it('změna indexu zvenku (git v terminálu) pošle git-changed', async () => {
    const t = await ticket(env, 'events');
    const ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/events?ticket=${t}`, { headers: { origin: env.origin, cookie: env.cookie } });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'subscribe', projectId: pid }));
    const waitFor = async (pred: (m: any) => boolean, ms = 8000) => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        if (msgs.some(pred)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timeout; zprávy: ${JSON.stringify(msgs.map((m) => m.type))}`);
    };
    await waitFor((m) => m.type === 'subscribed');
    await new Promise((r) => setTimeout(r, 500));
    msgs.length = 0;
    await writeFile(join(root, 'zvenku.ts'), 'z\n');
    git(root, 'add', 'zvenku.ts');
    await waitFor((m) => m.type === 'git-changed' && m.projectId === pid);
    ws.close();
  });

  it('terminál s předvyplněným příkazem: text se jen vepíše, nespustí se', async () => {
    let r = await api(env, 'POST', `/api/projects/${pid}/terminals`, { prefill: 'git push\n' });
    expect(r.status).toBe(400);
    r = await api(env, 'POST', `/api/projects/${pid}/terminals`, { prefill: 'echo PREFILL_$((40+2))' });
    expect(r.status).toBe(201);
    const id = r.body.session.id;
    let screen = '';
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      screen = execFileSync('tmux', ['-L', env.tmuxSocket, 'capture-pane', '-p', '-t', `=${r.body.session.tmuxName}:`], { encoding: 'utf8' });
      if (screen.includes('echo PREFILL_$((40+2))')) break;
      await new Promise((res) => setTimeout(res, 200));
    }
    expect(screen).toContain('echo PREFILL_$((40+2))');
    await new Promise((res) => setTimeout(res, 500));
    screen = execFileSync('tmux', ['-L', env.tmuxSocket, 'capture-pane', '-p', '-t', `=${r.body.session.tmuxName}:`], { encoding: 'utf8' });
    // Bez Enter: výsledek příkazu (PREFILL_42) se neobjevil.
    expect(screen).not.toContain('PREFILL_42');
    await api(env, 'DELETE', `/api/terminals/${id}`, { confirm: true });
    await rm(join(root, 'zvenku.ts'), { force: true });
  });
});
