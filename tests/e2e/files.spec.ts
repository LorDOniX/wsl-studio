import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let proj: string;
let ctx: BrowserContext;
let page: Page;

// 1×1 PNG (červený pixel).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

test.beforeAll(async () => {
  srv = await startServer();
  proj = join(srv.projectsRoot, 'e2e-projekt');
  await mkdir(join(proj, 'src'), { recursive: true });
  await mkdir(join(proj, 'node_modules', 'balik'), { recursive: true });
  await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 1;\n');
  await writeFile(join(proj, 'src', 'util.ts'), 'export const u = 1;\n');
  await writeFile(join(proj, 'README.md'), '# Ahoj\n');
  await writeFile(join(proj, 'logo.png'), PNG);
  await writeFile(join(proj, 'node_modules', 'balik', 'index.js'), 'module.exports = 1;\n');
});
test.beforeAll(async ({ browser }) => {
  // Jedno přihlášení pro všechny testy (bootstrap endpoint má rate limit) a sdílený localStorage.
  ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await ctx.newPage();
  await page.goto(await srv.newLoginUrl());
  await expect(page.locator('.topbar')).toBeVisible();
});
test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
});

async function waitFor(fn: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const start = Date.now();
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const fileIs = (p: string, content: string) => waitFor(async () => (await readFile(p, 'utf8')) === content, `${p} == ${JSON.stringify(content)}`);
const exists = (p: string) => access(p).then(() => true, () => false);

/** Čerstvé načtení aplikace (cookie i localStorage zůstávají). */
async function reload(page: Page) {
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
}

const row = (page: Page, path: string) => page.locator(`.tree-row[data-path="${path}"]`);
const editorLines = (page: Page) => page.locator('.monaco-host .view-lines');

async function openInTree(page: Page, path: string) {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    if ((await row(page, dir).getAttribute('aria-expanded')) !== 'true') await row(page, dir).click();
  }
  await row(page, path).click();
  await expect(page.locator('.tab.active .tab-name')).toHaveText(parts.at(-1)!);
}

test.describe.serial('WSL Studio – etapa 2 (soubory a editor)', () => {
  test('přidání projektu a Explorer bez skrytých položek', async () => {
    await reload(page);
    const status = await page.evaluate(async () => {
      const r = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
        body: JSON.stringify({ rootIndex: 0, path: 'e2e-projekt' }),
      });
      return r.status;
    });
    expect(status).toBeLessThan(300);
    await page.reload();
    await expect(page.locator('.picker-value')).toHaveText('e2e-projekt');
    await expect(row(page, 'src')).toBeVisible();
    await expect(row(page, 'README.md')).toBeVisible();
    // node_modules je vidět, ale označený jako vyloučený; .git by byl skrytý.
    await expect(row(page, 'node_modules')).toHaveClass(/excluded/);
    // Složky před soubory.
    const names = await page.locator('.tree-row .tree-name').allTextContents();
    expect(names.indexOf('src')).toBeLessThan(names.indexOf('README.md'));
  });

  test('otevření v Monacu, úprava a Ctrl+S zapíše na disk', async () => {
    await reload(page);
    await openInTree(page, 'src/main.ts');
    await expect(editorLines(page)).toContainText('export const a = 1;');
    await editorLines(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('export const b = 2;');
    await expect(page.locator('.tab.active .tab-close')).toHaveClass(/dirty/);
    await expect(row(page, 'src/main.ts').locator('.dirty-dot')).toBeVisible();
    await page.keyboard.press('Control+s');
    await fileIs(join(proj, 'src', 'main.ts'), 'export const a = 1;\nexport const b = 2;');
    await expect(page.locator('.tab.active .tab-close')).not.toHaveClass(/dirty/);
    // Stavová lišta ukazuje pozici kurzoru a jazyk.
    await expect(page.locator('.statusbar')).toContainText('Ř 2, Sl 20');
    await expect(page.locator('.statusbar')).toContainText('typescript');
    await expect(page.locator('.statusbar')).toContainText('LF');
  });

  test('záložky přežijí reload (stejný prohlížeč)', async () => {
    await reload(page);
    await openInTree(page, 'src/main.ts');
    await openInTree(page, 'README.md');
    await page.reload();
    await expect(page.locator('.tab', { hasText: 'main.ts' })).toBeVisible();
    await expect(page.locator('.tab.active .tab-name')).toHaveText('README.md');
    await expect(editorLines(page)).toContainText('# Ahoj');
  });

  test('externí změna čistého souboru se načte automaticky', async () => {
    await reload(page);
    await openInTree(page, 'src/main.ts');
    await writeFile(join(proj, 'src', 'main.ts'), 'export const zvenku = 42;\n');
    await expect(editorLines(page)).toContainText('export const zvenku = 42;');
    await expect(page.locator('.ed-banner')).toHaveCount(0);
  });

  test('neuložený buffer + externí změna → konflikt, disk se nepřepíše', async () => {
    await reload(page);
    await openInTree(page, 'src/util.ts');
    await editorLines(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// moje');
    await expect(page.locator('.tab.active .tab-close')).toHaveClass(/dirty/);

    await writeFile(join(proj, 'src', 'util.ts'), 'export const agent = 1;\n');
    const banner = page.locator('.ed-banner');
    await expect(banner).toContainText('byl změněn mimo editor');
    await expect(banner).toContainText('neuložené změny');

    // Ctrl+S v konfliktu disk nepřepíše.
    await editorLines(page).click();
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(500);
    expect(await readFile(join(proj, 'src', 'util.ts'), 'utf8')).toBe('export const agent = 1;\n');
    await expect(editorLines(page)).toContainText('// moje');

    // Porovnání ukáže diff editor.
    await banner.getByRole('button', { name: 'Porovnat' }).click();
    await expect(page.locator('.diff-view')).toBeVisible();
    await expect(page.locator('.diff-view')).toContainText('export const agent = 1;');
    await page.locator('.diff-header').getByRole('button').last().click();
    await expect(page.locator('.diff-view')).toHaveCount(0);

    // Přepsání disku vyžaduje potvrzení.
    await banner.getByRole('button', { name: 'Přepsat disk mou verzí' }).click();
    await expect(page.getByRole('dialog')).toContainText('Přepsat soubor na disku?');
    await page.getByRole('dialog').getByRole('button', { name: 'Přepsat disk', exact: true }).click();
    await fileIs(join(proj, 'src', 'util.ts'), 'export const u = 1;\n// moje');
    await expect(page.locator('.ed-banner')).toHaveCount(0);
  });

  test('Explorer: vytvoření, přejmenování a smazání s potvrzením', async () => {
    await reload(page);
    await row(page, 'src').click({ button: 'right' });
    await page.locator('.context-menu').getByText('Nový soubor…').click();
    const dlg = page.getByRole('dialog');
    await dlg.locator('input').fill('novy.ts');
    await dlg.getByRole('button', { name: 'Vytvořit' }).click();
    await expect(dlg).toHaveCount(0);
    await waitFor(() => exists(join(proj, 'src', 'novy.ts')), 'novy.ts vytvořen');
    await expect(row(page, 'src/novy.ts')).toBeVisible();
    await expect(page.locator('.tab.active .tab-name')).toHaveText('novy.ts');

    await row(page, 'src/novy.ts').click({ button: 'right' });
    await page.locator('.context-menu').getByText('Přejmenovat…').click();
    await expect(dlg.locator('input')).toHaveValue('novy.ts');
    await dlg.locator('input').fill('prejmenovany.ts');
    await dlg.getByRole('button', { name: 'Přejmenovat' }).click();
    await waitFor(() => exists(join(proj, 'src', 'prejmenovany.ts')), 'přejmenováno');
    expect(await exists(join(proj, 'src', 'novy.ts'))).toBe(false);
    await expect(row(page, 'src/prejmenovany.ts')).toBeVisible();
    // Otevřená záložka se přejmenovala s ním.
    await expect(page.locator('.tab', { hasText: 'prejmenovany.ts' })).toBeVisible();

    // Smazání: Zrušit nic nesmaže, potvrzení smaže trvale.
    await row(page, 'src/prejmenovany.ts').click({ button: 'right' });
    await page.locator('.context-menu').getByText('Smazat…').click();
    await expect(dlg).toContainText('trvalé');
    await dlg.getByRole('button', { name: 'Zrušit' }).click();
    await page.waitForTimeout(300);
    expect(await exists(join(proj, 'src', 'prejmenovany.ts'))).toBe(true);

    await row(page, 'src/prejmenovany.ts').click();
    await page.locator('.tree').focus();
    await page.keyboard.press('Delete');
    await dlg.getByRole('button', { name: 'Trvale smazat' }).click();
    await waitFor(async () => !(await exists(join(proj, 'src', 'prejmenovany.ts'))), 'smazáno');
    await expect(row(page, 'src/prejmenovany.ts')).toHaveCount(0);
  });

  test('soubor vytvořený zvenku se objeví v Exploreru', async () => {
    await reload(page);
    await expect(row(page, 'src')).toBeVisible();
    await writeFile(join(proj, 'zvenku.txt'), 'x\n');
    await expect(row(page, 'zvenku.txt')).toBeVisible();
  });

  test('obrázek se zobrazí v prohlížeči obrázků', async () => {
    await reload(page);
    await row(page, 'logo.png').click();
    const img = page.locator('.image-viewer img');
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    await expect(page.locator('.image-viewer')).toContainText('image/png');
  });

  test('Ctrl+P najde soubor podle názvu (bez node_modules) a otevře ho', async () => {
    await reload(page);
    await expect(page.locator('.topbar')).toBeVisible();
    await page.locator('body').click();
    await page.keyboard.press('Control+p');
    const input = page.getByPlaceholder('Název souboru (Ctrl+P)…');
    await expect(input).toBeFocused();
    await input.fill('utl');
    await expect(page.locator('.search-item').first()).toContainText('util.ts');
    await input.fill('index');
    await expect(page.locator('.search-results')).not.toContainText('node_modules');
    await input.fill('readme');
    await expect(page.locator('.search-item').first()).toContainText('README.md');
    await page.keyboard.press('Enter');
    await expect(page.locator('.tab.active .tab-name')).toHaveText('README.md');
  });

  test('Problémy: chyba TypeScriptu se ukáže v panelu a vede na řádek', async () => {
    await reload(page);
    await page.locator('.rail').getByTitle('Průzkumník').click();
    await writeFile(join(proj, 'src', 'chyba.ts'), 'const x: number = 1;\nconst y: string = x;\n');
    await expect(row(page, 'src/chyba.ts')).toBeVisible();
    await openInTree(page, 'src/chyba.ts');
    await page.locator('.panel-tab', { hasText: 'Problémy' }).click();
    const item = page.locator('.problem-item').first();
    await expect(item).toBeVisible({ timeout: 20_000 });
    await expect(item).toContainText(/string/);
    await expect(page.locator('.count-badge')).toBeVisible();
    await item.click();
    await expect(page.locator('.statusbar')).toContainText('Ř 2, Sl 7');
    await page.screenshot({ path: 'test-results/etapa2.png' });
  });

  test('CSP: žádná porušení a Monaco worker běží', async () => {
    const violations: string[] = [];
    page.on('console', (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
    });
    await reload(page);
    await openInTree(page, 'src/main.ts');
    await expect(editorLines(page)).toBeVisible();
    await page.waitForTimeout(1500);
    expect(violations).toEqual([]);
  });
});
