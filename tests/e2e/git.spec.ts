import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let proj: string;
let remote: string;
let ctx: BrowserContext;
let savedGitEnv: { global?: string; nosystem?: string } | undefined;
let page: Page;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env }).trim();

test.beforeAll(async () => {
  srv = await startServer();
  // Izolovaná konfigurace gitu pro test i pro server (dědí prostředí): identita, výchozí větev, žádné helpery.
  const gitconfig = join(srv.dir, 'gitconfig');
  await writeFile(gitconfig, '[user]\n\tname = E2E\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n');
  savedGitEnv = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  await srv.restart();

  proj = join(srv.projectsRoot, 'git-projekt');
  await mkdir(join(proj, 'src'), { recursive: true });
  await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 1;\n');
  await writeFile(join(proj, 'a b.ts'), 'mezera\n');
  await writeFile(join(proj, 'čeština.ts'), 'žluťoučký kůň\n');
  git(proj, 'init', '-q');
  git(proj, 'add', '-A');
  git(proj, 'commit', '-qm', 'init');
  remote = join(srv.dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(proj, 'remote', 'add', 'origin', remote);
});
test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await ctx.newPage();
  await page.goto(await srv.newLoginUrl());
  await expect(page.locator('.topbar')).toBeVisible();
  await page.evaluate(async () => {
    await fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
      body: JSON.stringify({ rootIndex: 0, path: 'git-projekt' }),
    });
  });
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
});
test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
  // nenechat ukazovat GIT_CONFIG_GLOBAL na smazaný soubor dalším specům ve stejném workeru
  for (const [k, v] of [
    ['GIT_CONFIG_GLOBAL', savedGitEnv?.global],
    ['GIT_CONFIG_NOSYSTEM', savedGitEnv?.nosystem],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const gitRow = (mode: string, path: string) => page.locator(`.sidebar .git-row[data-git-mode="${mode}"][data-git-path="${path}"]`);
const treeRow = (path: string) => page.locator(`.tree-row[data-path="${path}"]`);

test.describe.serial('WSL Studio – etapa 4 (Git)', () => {
  test('externí změny: dekorace v Exploreru, počet v railu, seznamy v panelu Git', async () => {
    await expect(page.locator('.statusbar')).toContainText('⎇ main');
    // změny „od agenta“ (zvenku) se objeví samy
    await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 2; // změna\n');
    await writeFile(join(proj, 'nový soubor.ts'), 'nový\n');
    await writeFile(join(proj, 'čeština.ts'), 'žluťoučký kůň úpěl\n');

    await expect(treeRow('nový soubor.ts').locator('.git-letter')).toHaveText('U');
    await expect(treeRow('čeština.ts').locator('.git-letter')).toHaveText('M');
    await expect(treeRow('src').locator('.git-dirdot')).toBeVisible();
    await expect(page.locator('.rail-btn[aria-label="Git"] .rail-badge')).toHaveText('3');

    await page.locator('.rail-btn[aria-label="Git"]').click();
    await expect(gitRow('unstaged', 'src/main.ts')).toBeVisible();
    await expect(gitRow('unstaged', 'čeština.ts')).toBeVisible();
    await expect(gitRow('untracked', 'nový soubor.ts')).toBeVisible();
    await expect(page.locator('.git-commit-btn')).toHaveText(/Commit \(0\)/);
    await expect(page.locator('.git-commit-btn')).toBeDisabled();
  });

  test('klik na změnu otevře DiffEditor (index ↔ pracovní strom) jako záložku', async () => {
    await gitRow('unstaged', 'src/main.ts').click();
    const pane = page.locator('.git-diff');
    await expect(pane).toContainText('vlevo: Index (připraveno)');
    await expect(pane).toContainText('vpravo: Pracovní strom');
    await expect(pane.locator('.monaco-diff-editor')).toBeVisible();
    await expect(pane.locator('.modified .view-lines')).toContainText('změna');
    await expect(pane.locator('.original .view-lines')).toContainText('a = 1');
    await expect(page.locator('.git-diff-tab.active')).toContainText('main.ts');
    await page.screenshot({ path: 'test-results/git-diff.png' });

    // nový soubor: vlevo nic
    await gitRow('untracked', 'nový soubor.ts').click();
    await expect(pane).toContainText('Soubor je nový');
  });

  test('stage zaškrtnutím, commit Ctrl+Enter; nic se necommituje samo', async () => {
    await gitRow('unstaged', 'src/main.ts').locator('input[type=checkbox]').check();
    await expect(gitRow('staged', 'src/main.ts')).toBeVisible();
    await gitRow('untracked', 'nový soubor.ts').locator('input[type=checkbox]').check();
    await expect(gitRow('staged', 'nový soubor.ts')).toBeVisible();
    await expect(page.locator('.git-commit-btn')).toHaveText(/Commit \(2\)/);
    // bez zprávy commit nejde
    await expect(page.locator('.git-commit-btn')).toBeDisabled();
    // vrácení z připravených
    await gitRow('staged', 'nový soubor.ts').locator('input[type=checkbox]').uncheck();
    await expect(gitRow('untracked', 'nový soubor.ts')).toBeVisible();
    await expect(page.locator('.git-commit-btn')).toHaveText(/Commit \(1\)/);
    expect(git(proj, 'log', '--format=%s')).toBe('init');

    const msg = page.locator('.git-message');
    await msg.fill('Úprava main.ts – „čeština“');
    await msg.press('Control+Enter');
    await expect(page.locator('.git-section-head', { hasText: 'Připravené' }).locator('.git-count')).toHaveText('0');
    expect(git(proj, 'log', '-1', '--format=%s')).toBe('Úprava main.ts – „čeština“');
    await expect(msg).toHaveValue('');
    // nepřipravené změny zůstaly nedotčené
    await expect(gitRow('unstaged', 'čeština.ts')).toBeVisible();
    await expect(gitRow('untracked', 'nový soubor.ts')).toBeVisible();
    // výsledek je i ve Výstupu
    await page.locator('.panel-tab', { hasText: 'Výstup' }).click();
    await expect(page.locator('.output-list')).toContainText('Commit');
  });

  test('nová větev a push bez upstreamu s potvrzením', async () => {
    await page.locator('.git-branch-btn').click();
    await page.locator('.context-menu').getByRole('menuitem', { name: 'Nová větev…' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.locator('input').fill('feature/č-1');
    await dlg.getByRole('button', { name: 'Vytvořit' }).click();
    await expect(page.locator('.statusbar')).toContainText('⎇ feature/č-1');
    expect(git(proj, 'branch', '--show-current')).toBe('feature/č-1');

    await page.locator('.sidebar .pane-actions button[title="Push"]').click();
    const confirm = page.getByRole('dialog');
    await expect(confirm).toContainText('nemá upstream');
    await confirm.getByRole('button', { name: 'Odeslat a sledovat' }).click();
    await expect(page.locator('.statusbar')).toContainText('↑0 ↓0');
    expect(git(remote, 'log', '-1', '--format=%s', 'feature/č-1')).toBe('Úprava main.ts – „čeština“');
  });

  test('remote vyžaduje přihlášení → dialog → terminál s předvyplněným příkazem (heslo se do IDE nezadává)', async () => {
    const http = createServer((_req, res) => {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="e2e"' });
      res.end();
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as { port: number }).port;
    git(proj, 'remote', 'set-url', 'origin', `http://127.0.0.1:${port}/repo.git`);
    try {
      await page.locator('.sidebar .pane-actions button[title^="Fetch"]').click();
      const dlg = page.getByRole('dialog');
      await expect(dlg).toContainText('Vyžaduje přihlášení');
      await dlg.getByRole('button', { name: 'Otevřít terminál' }).click();
      await expect(page.locator('.session-list li', { hasText: 'Git přihlášení' }).first()).toBeVisible();
      const sid = await page.evaluate(async () => {
        const r = await fetch('/api/terminals');
        return ((await r.json()).sessions as { id: string; name: string }[]).find((x) => x.name === 'Git přihlášení')!.id;
      });
      await expect
        .poll(async () => page.evaluate(async (id) => (await (await fetch(`/api/terminals/${id}/history`)).json()).data as string, sid), { timeout: 10_000 })
        .toContain('git fetch');
    } finally {
      git(proj, 'remote', 'set-url', 'origin', remote);
      http.close();
    }
  });

  test('spodní záložka Git ukazuje stejný stav; úprava v Monacu se projeví', async () => {
    await page.locator('.panel-tab', { hasText: 'Git' }).click();
    const bottom = page.locator('.bottom-panel .git-view');
    await expect(bottom.locator('.git-row[data-git-path="čeština.ts"][data-git-mode="unstaged"]')).toBeVisible();

    await page.locator('.rail-btn[aria-label="Průzkumník"]').click();
    await treeRow('a b.ts').click();
    await expect(page.locator('.tab.active .tab-name')).toHaveText('a b.ts');
    const lines = page.locator('.monaco-host .view-lines');
    await lines.click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('End');
    await page.keyboard.type(' upraveno');
    await page.keyboard.press('Control+s');
    await expect(bottom.locator('.git-row[data-git-path="a b.ts"][data-git-mode="unstaged"]')).toBeVisible();
    await expect(treeRow('a b.ts').locator('.git-letter')).toHaveText('M');
    await page.screenshot({ path: 'test-results/git-bottom.png' });
  });
});
