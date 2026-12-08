import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let ctx: BrowserContext;
let page: Page;
let alfa: string;
let beta: string;
const ids: Record<string, string> = {};
const repoTs = resolve(import.meta.dirname, '../../node_modules/typescript');

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });

test.beforeAll(async () => {
  srv = await startServer();
  alfa = join(srv.projectsRoot, 'alfa');
  beta = join(srv.projectsRoot, 'beta');
  await mkdir(join(alfa, 'src'), { recursive: true });
  await mkdir(join(alfa, 'node_modules'), { recursive: true });
  await symlink(repoTs, join(alfa, 'node_modules', 'typescript'));
  await writeFile(join(alfa, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['src'] }));
  await writeFile(join(alfa, 'src', 'main.ts'), 'export const needle = 1;\nconst n: number = "Needle";\nexport const m = n;\n');
  await writeFile(join(alfa, 'src', 'other.ts'), '// needle v komentáři\n');
  await writeFile(join(alfa, '.gitignore'), 'node_modules\n');
  git(alfa, 'init', '-q');
  git(alfa, 'add', '-A');
  git(alfa, 'commit', '-qm', 'init');
  await writeFile(join(alfa, 'src', 'other.ts'), '// needle v komentáři – změna\n');
  await writeFile(join(alfa, 'novy.ts'), 'x\n');

  await mkdir(join(beta, 'lib'), { recursive: true });
  await writeFile(join(beta, 'lib', 'beta.js'), 'const needle = "beta";\n');
  git(beta, 'init', '-q');
  git(beta, 'add', '-A');
  git(beta, 'commit', '-qm', 'init');
  await writeFile(join(beta, 'lib', 'beta.js'), 'const needle = "beta2";\n');
});
test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await ctx.newPage();
  await page.goto(srv.loginUrl);
  await expect(page.locator('.topbar')).toBeVisible();
  for (const name of ['alfa', 'beta']) {
    ids[name] = await page.evaluate(async (path) => {
      const r = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
        body: JSON.stringify({ rootIndex: 0, path }),
      });
      return (await r.json()).project.id as string;
    }, name);
  }
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
});
test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
});

async function selectProject(name: string) {
  await page.locator('.picker-btn').click();
  await page.locator('.dropdown [role="option"]', { hasText: name }).first().click();
  await expect(page.locator('.picker-value')).toHaveText(name);
}

const panelTab = (name: string) => page.locator('.panel-tab', { hasText: name });

test.describe.serial('WSL Studio – etapa 6', () => {
  test('hledání v obsahu: Ctrl+Shift+F, výsledky po souborech, skok na shodu s výběrem, volby a chyby', async () => {
    await selectProject('alfa');
    await page.locator('.statusbar').click();
    await page.keyboard.press('Control+Shift+F');
    const input = page.getByPlaceholder('Hledat v obsahu (Ctrl+Shift+F)…');
    await expect(input).toBeFocused();
    await input.fill('needle');
    const summary = page.locator('.search-summary');
    await expect(summary).toContainText('3 shody v 2 souborech');
    await expect(page.locator('[data-search-file="src/main.ts"] .content-match')).toHaveCount(2);
    // node_modules ani .gitignore se neprohledávají
    await expect(page.locator('[data-search-file^="node_modules"]')).toHaveCount(0);

    await page.locator('[data-search-file="src/main.ts"] .content-match').nth(1).click();
    await expect(page.locator('.tab.active .tab-name')).toHaveText('main.ts');
    await expect(page.locator('.statusbar')).toContainText('Ř 2,');
    await expect(page.locator('.statusbar')).toContainText('(vybráno 6)');

    await page.getByRole('button', { name: 'Rozlišovat velikost písmen' }).click();
    await expect(summary).toContainText('2 shody v 2 souborech');
    await page.getByRole('button', { name: 'Rozlišovat velikost písmen' }).click();

    await page.getByRole('button', { name: 'Regulární výraz (syntaxe ripgrep / Rust regex)' }).click();
    await input.fill('need(le');
    await expect(summary.locator('.field-error')).toContainText('unclosed group');
    await input.fill('need(le)?\\b');
    await expect(summary).toContainText('3 shody');
    await page.getByRole('button', { name: 'Regulární výraz (syntaxe ripgrep / Rust regex)' }).click();

    await page.getByRole('button', { name: 'Zahrnout / vyloučit' }).click();
    await page.getByLabel('Soubory k vyloučení').fill('other.ts');
    await input.fill('needle');
    await expect(summary).toContainText('2 shody v 1 souboru');
    await page.screenshot({ path: 'test-results/content-search.png' });
    await page.getByLabel('Soubory k vyloučení').fill('');

    // Ctrl+P přepne zpět na názvy souborů
    await page.keyboard.press('Control+p');
    await expect(page.getByPlaceholder('Název souboru (Ctrl+P)…')).toBeFocused();
  });

  test('Problémy: tsc --noEmit z node_modules projektu, skok na chybu, zastaralý výsledek, oprava', async () => {
    await panelTab('Problémy').click();
    const tsc = page.locator('.tsc-section');
    await expect(tsc).toContainText('TypeScriptem 5.9.3');
    await tsc.getByRole('button', { name: 'Kontrola TypeScriptu' }).click();
    const item = page.locator('[data-problem-source="tsc"]');
    await expect(item).toHaveCount(1, { timeout: 60_000 });
    await expect(item).toContainText('TS2322');
    await expect(item).toContainText('src/main.ts:2:7');
    await expect(tsc).toContainText('1 chyba');
    await expect(panelTab('Problémy').locator('.count-badge')).toBeVisible();
    await page.screenshot({ path: 'test-results/problems-tsc.png' });

    await item.click();
    await expect(page.locator('.statusbar')).toContainText('Ř 2, Sl 7');

    await writeFile(join(alfa, 'src', 'main.ts'), 'export const needle = 1;\nconst n: number = 2;\nexport const m = n;\n');
    await expect(tsc).toContainText('výsledek může být zastaralý');
    await tsc.getByRole('button', { name: 'Kontrola TypeScriptu' }).click();
    await expect(tsc).toContainText('Bez chyb.', { timeout: 60_000 });
    await expect(item).toHaveCount(0);
    await expect(tsc).not.toContainText('zastaralý');
  });

  test('Výstup: události projektu s filtrem zdroje, log backendu', async () => {
    await panelTab('Výstup').click();
    const list = page.locator('.output-list');
    await expect(list).toContainText('tsc --noEmit: bez chyb');
    await page.getByLabel('Filtr zdroje').selectOption('git');
    await expect(list).not.toContainText('tsc --noEmit');
    await page.getByLabel('Filtr zdroje').selectOption('all');
    await page.getByRole('tab', { name: 'Backend' }).click();
    await expect(page.locator('.output-list[data-output-view="backend"]')).toContainText('Backend naslouchá');
    await page.getByRole('tab', { name: 'Projekt' }).click();
  });

  test('přepínání projektů nemíchá terminály, záložky, Git, Problémy, Výstup ani hledání', async () => {
    for (const [name, id] of Object.entries(ids)) {
      await page.evaluate(
        async ({ id, name }) => {
          await fetch(`/api/projects/${id}/terminals`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
            body: JSON.stringify({ name: `term-${name}` }),
          });
        },
        { id, name },
      );
    }
    await panelTab('Terminál').click();
    const sessions = page.locator('.session-list');
    await expect(sessions).toContainText('term-alfa');
    await expect(sessions).not.toContainText('term-beta');
    await expect(page.locator('.tab-name', { hasText: 'main.ts' })).toBeVisible();
    await expect(page.locator('.rail-btn[aria-label="Git"] .rail-badge')).toHaveText('3');

    await selectProject('beta');
    await expect(sessions).toContainText('term-beta');
    await expect(sessions).not.toContainText('term-alfa');
    await expect(page.locator('.tab-name', { hasText: 'main.ts' })).toHaveCount(0);
    await expect(page.locator('.rail-btn[aria-label="Git"] .rail-badge')).toHaveText('1');
    await expect(page.locator('.statusbar')).toContainText('⎇ main');
    await panelTab('Problémy').click();
    await expect(page.locator('.tsc-section')).toContainText('TypeScript není v node_modules projektu');
    await expect(page.locator('[data-problem-source="tsc"]')).toHaveCount(0);
    await panelTab('Výstup').click();
    await expect(page.locator('.output-list')).not.toContainText('tsc --noEmit');
    // hledání se znovu spustí pro nový projekt
    await page.keyboard.press('Control+Shift+F');
    await expect(page.locator('.search-summary')).toContainText('1 shoda v 1 souboru');
    await expect(page.locator('[data-search-file="lib/beta.js"]')).toBeVisible();

    await selectProject('alfa');
    await expect(page.locator('.tab-name', { hasText: 'main.ts' })).toBeVisible();
    // main.ts už je opravený (jen jedna shoda)
    await expect(page.locator('.search-summary')).toContainText('2 shody v 2 souborech');
    await panelTab('Terminál').click();
    await expect(sessions).toContainText('term-alfa');
    await expect(page.locator('.rail-btn[aria-label="Git"] .rail-badge')).toHaveText('3');
  });
});
