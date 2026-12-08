import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let proj: string;
let ctx: BrowserContext;
let savedGitEnv: { global?: string; nosystem?: string } | undefined;
let page: Page;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env }).trim();

test.beforeAll(async () => {
  srv = await startServer();
  const gitconfig = join(srv.dir, 'gitconfig');
  await writeFile(gitconfig, '[user]\n\tname = E2E\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n');
  savedGitEnv = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  await srv.restart();

  proj = join(srv.projectsRoot, 'git-destr');
  await mkdir(join(proj, 'src'), { recursive: true });
  await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 1;\n');
  await writeFile(join(proj, 'čeština.ts'), 'kůň\n');
  git(proj, 'init', '-q');
  git(proj, 'add', '-A');
  git(proj, 'commit', '-qm', 'init');
  const remote = join(srv.dir, 'remote-destr.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git(proj, 'remote', 'add', 'origin', remote);
  git(proj, 'push', '-q', '-u', 'origin', 'main');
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
      body: JSON.stringify({ rootIndex: 0, path: 'git-destr' }),
    });
  });
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
  await page.locator('.rail-btn[aria-label="Git"]').click();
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
const menu = (name: string | RegExp) => page.locator('.context-menu').getByRole('menuitem', { name });
const modal = () => page.locator('.modal');
const moreMenu = () => page.locator('.sidebar').getByRole('button', { name: 'Další akce Gitu' });

test.describe.serial('Git – zahodit změny, stash, srovnat s remote', () => {
  test('zahodit změny: potvrzení s výčtem, sledovaný soubor obnoven, nesledovaný v koši', async () => {
    await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 2;\n');
    await writeFile(join(proj, 'nový.txt'), 'nový\n');
    await expect(gitRow('unstaged', 'src/main.ts')).toBeVisible();
    await expect(gitRow('untracked', 'nový.txt')).toBeVisible();

    await gitRow('unstaged', 'src/main.ts').click({ button: 'right' });
    await menu('Zahodit změny…').click();
    await expect(modal()).toContainText('src/main.ts');
    await expect(modal()).toContainText('nevratně');
    // zrušení nic nezmění
    await modal().getByRole('button', { name: 'Zrušit' }).click();
    expect(await readFile(join(proj, 'src', 'main.ts'), 'utf8')).toBe('export const a = 2;\n');

    await gitRow('unstaged', 'src/main.ts').click({ button: 'right' });
    await menu('Zahodit změny…').click();
    await modal().getByRole('button', { name: 'Zahodit změny' }).click();
    await expect(gitRow('unstaged', 'src/main.ts')).toHaveCount(0);
    expect(await readFile(join(proj, 'src', 'main.ts'), 'utf8')).toBe('export const a = 1;\n');

    // nesledované – tlačítko v hlavičce sekce
    await page.getByRole('button', { name: 'Přesunout vše do koše (Nesledované)' }).click();
    await expect(modal()).toContainText('nový.txt');
    await expect(modal()).toContainText('koše IDE');
    await modal().getByRole('button', { name: 'Přesunout do koše' }).click();
    await expect(gitRow('untracked', 'nový.txt')).toHaveCount(0);
    expect(existsSync(join(proj, 'nový.txt'))).toBe(false);
    const trash = join(srv.dir, 'state', 'trash');
    const entries = readdirSync(trash);
    expect(entries).toHaveLength(1);
    expect(await readFile(join(trash, entries[0]!, 'nový.txt'), 'utf8')).toBe('nový\n');
    await expect(page.locator('.toast', { hasText: 'Nesledované položky jsou v koši' })).toBeVisible();
  });

  test('stash: uložit i nesledované, pop, drop s potvrzením', async () => {
    await writeFile(join(proj, 'čeština.ts'), 'kůň úpěl\n');
    await writeFile(join(proj, 'tmp.txt'), 'x\n');
    await expect(gitRow('unstaged', 'čeština.ts')).toBeVisible();
    await expect(gitRow('untracked', 'tmp.txt')).toBeVisible();

    await moreMenu().click();
    await menu(/^Stash/).click();
    const dlg = page.locator('[data-git-dialog="stash"]');
    await expect(dlg).toContainText('Žádné uložené stashe');
    await dlg.getByLabel('Popis stashe').fill('rozdělaná práce – „čeština“');
    await dlg.getByLabel(/i nesledované soubory/).check();
    await dlg.getByRole('button', { name: 'Uložit do stash' }).click();
    await expect(dlg.locator('.git-stash-row')).toHaveCount(1);
    await expect(dlg.locator('.git-stash-row')).toContainText('rozdělaná práce – „čeština“');
    expect(await readFile(join(proj, 'čeština.ts'), 'utf8')).toBe('kůň\n');
    expect(existsSync(join(proj, 'tmp.txt'))).toBe(false);

    await dlg.getByRole('button', { name: 'Pop' }).click();
    await expect(dlg).toContainText('Žádné uložené stashe');
    expect(await readFile(join(proj, 'čeština.ts'), 'utf8')).toBe('kůň úpěl\n');
    expect(existsSync(join(proj, 'tmp.txt'))).toBe(true);

    // znovu uložit (bez nesledovaných) a smazat
    await dlg.getByRole('button', { name: 'Uložit do stash' }).click();
    await expect(dlg.locator('.git-stash-row')).toHaveCount(1);
    expect(existsSync(join(proj, 'tmp.txt'))).toBe(true);
    await dlg.getByRole('button', { name: 'Smazat…' }).click();
    await expect(dlg).toContainText('Smazat nevratně?');
    await dlg.getByRole('button', { name: 'Smazat', exact: true }).click();
    await expect(dlg).toContainText('Žádné uložené stashe');
    expect(git(proj, 'stash', 'list')).toBe('');
    await page.keyboard.press('Escape');
    await expect(modal()).toHaveCount(0);
  });

  test('srovnat s remote: náhled ztracených commitů a změn, záloha do stash, reset --hard', async () => {
    await writeFile(join(proj, 'lokální.ts'), 'commit jen lokálně\n');
    git(proj, 'add', 'lokální.ts');
    git(proj, 'commit', '-qm', 'lokální commit');
    await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 3;\n');
    const upstream = git(proj, 'rev-parse', 'origin/main');
    const before = git(proj, 'rev-parse', 'HEAD');
    await expect(gitRow('unstaged', 'src/main.ts')).toBeVisible();

    await moreMenu().click();
    await menu(/^Srovnat s origin\/main/).click();
    const dlg = page.locator('[data-git-dialog="reset"]');
    await expect(dlg.locator('[data-reset-section="lost"]')).toContainText('(1)');
    await expect(dlg).toContainText('lokální commit');
    await expect(dlg.locator('[data-reset-section="changed"]')).toContainText('(1)');
    await expect(dlg).toContainText('src/main.ts');
    await expect(dlg.locator('[data-reset-section="untracked"]')).toContainText('(1)');
    await expect(dlg.getByLabel(/zálohovat do stash/)).toBeChecked();
    await expect(dlg.getByLabel(/přesunout je/)).not.toBeChecked();
    await page.screenshot({ path: 'test-results/git-reset.png' });

    await modal().getByRole('button', { name: 'Srovnat s origin/main' }).click();
    await expect(modal()).toHaveCount(0);
    expect(git(proj, 'rev-parse', 'HEAD')).toBe(upstream);
    expect(await readFile(join(proj, 'src', 'main.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(existsSync(join(proj, 'lokální.ts'))).toBe(false);
    // nesledovaný soubor zůstal, změny jsou v záložním stashi, předchozí HEAD v hlášce
    expect(existsSync(join(proj, 'tmp.txt'))).toBe(true);
    expect(git(proj, 'stash', 'list')).toContain('WSL Studio: záloha před reset --hard');
    await expect(page.locator('.toast', { hasText: before.slice(0, 12) })).toBeVisible();
    await expect(gitRow('unstaged', 'src/main.ts')).toHaveCount(0);

    // už srovnáno → tlačítko neaktivní
    await moreMenu().click();
    await menu(/^Srovnat s origin\/main/).click();
    await expect(dlg.locator('[data-reset-section="lost"]')).toContainText('Žádné lokální commity');
    await expect(modal().getByRole('button', { name: 'Srovnat s origin/main' })).toBeDisabled();
    await modal().getByRole('button', { name: 'Zrušit' }).click();
  });
});
