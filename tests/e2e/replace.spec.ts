import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let ctx: BrowserContext;
let page: Page;
let proj: string;
let comp: string;
const repoTs = resolve(import.meta.dirname, '../../node_modules/typescript');

test.beforeAll(async () => {
  srv = await startServer();
  proj = join(srv.projectsRoot, 'nahr');
  await mkdir(join(proj, 'src'), { recursive: true });
  await writeFile(join(proj, 'src', 'a.ts'), 'const foo = 1;\nexport { foo };\n');
  await writeFile(join(proj, 'src', 'b.ts'), 'foo();\n');
  await writeFile(join(proj, 'src', 'c.ts'), 'foo foo\n');

  // composite projekty s referencí (bez sestavených výstupů)
  comp = join(srv.projectsRoot, 'comp');
  await mkdir(join(comp, 'node_modules'), { recursive: true });
  await symlink(repoTs, join(comp, 'node_modules', 'typescript'));
  for (const [dir, refs] of [
    ['a', []],
    ['b', [{ path: '../a' }]],
  ] as const) {
    await mkdir(join(comp, dir, 'src'), { recursive: true });
    await writeFile(
      join(comp, dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { composite: true, strict: true, outDir: 'dist', rootDir: 'src', module: 'nodenext', types: [] },
        include: ['src'],
        references: refs,
      }),
    );
  }
  await writeFile(join(comp, 'a', 'src', 'index.ts'), 'export const x: number = 1;\n');
  await writeFile(join(comp, 'b', 'src', 'index.ts'), 'import { x } from "../../a/src/index.js";\nexport const y: string = x;\n');
  await writeFile(join(comp, 'tsconfig.json'), JSON.stringify({ files: [], references: [{ path: './a' }, { path: './b' }] }));
});
test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await ctx.newPage();
  await page.goto(await srv.newLoginUrl());
  await expect(page.locator('.topbar')).toBeVisible();
  for (const path of ['nahr', 'comp']) {
    await page.evaluate(async (p) => {
      await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
        body: JSON.stringify({ rootIndex: 0, path: p }),
      });
    }, path);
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
const row = (path: string) => page.locator(`.tree-row[data-path="${path}"]`);
const editorLines = () => page.locator('.monaco-host .view-lines');

async function openInTree(path: string) {
  // klik na aktivní ikonu railu panel zavře – otevřít jen když Průzkumník není vidět
  if (!(await page.locator('.sidebar .tree-row').first().isVisible())) await page.locator('.rail-btn[aria-label="Průzkumník"]').click();
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    if ((await row(dir).getAttribute('aria-expanded')) !== 'true') await row(dir).click();
  }
  await row(path).click();
  await expect(page.locator('.tab.active .tab-name')).toHaveText(parts.at(-1)!);
}

test.describe.serial('nahrazování a tsc -b', () => {
  test('Ctrl+H v editoru otevře nahrazování Monaca', async () => {
    await selectProject('nahr');
    await openInTree('src/a.ts');
    await editorLines().click();
    await page.keyboard.press('Control+h');
    await expect(page.locator('.monaco-host .find-widget .replace-part')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.monaco-host .find-widget.visible')).toHaveCount(0);
  });

  test('nahrazení v projektu: náhled, vynechání souboru, neuložený soubor se přeskočí, otevřený se obnoví', async () => {
    // b.ts s neuloženou změnou
    await openInTree('src/b.ts');
    await editorLines().click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('// rozepsáno');
    await expect(page.locator('.tab.active .tab-close')).toHaveClass(/dirty/);

    await page.keyboard.press('Control+Shift+H');
    const input = page.getByPlaceholder('Hledat v obsahu (Ctrl+Shift+F)…');
    await expect(input).toBeFocused();
    await input.fill('foo');
    await page.getByLabel('Nahradit za').fill('bar');
    await expect(page.locator('.search-summary')).toContainText('5 shod v 3 souborech');
    await expect(page.locator('[data-search-file="src/a.ts"] .replace-new').first()).toHaveText('bar');
    await expect(page.locator('[data-search-file="src/a.ts"] .replace-old').first()).toHaveText('foo');

    // c.ts vynechat
    await page.locator('[data-search-file="src/c.ts"] .content-file-head').hover();
    await page.getByRole('button', { name: 'Vynechat src/c.ts' }).click();
    await expect(page.locator('[data-search-file="src/c.ts"]')).toHaveCount(0);
    await expect(page.locator('.search-summary')).toContainText('(vynecháno 1)');
    await page.screenshot({ path: 'test-results/replace.png' });

    await page.getByRole('button', { name: 'Nahradit vše' }).click();
    const dlg = page.locator('.modal');
    await expect(dlg.locator('.modal-title')).toHaveText('Nahradit 2 shody v 1 souboru?');
    await expect(dlg).toContainText('Přeskočí se 1 souborů s neuloženými změnami');
    await expect(dlg).not.toContainText('src/c.ts');
    await dlg.getByRole('button', { name: 'Nahradit' }).click();
    await expect(page.locator('.toast', { hasText: 'Nahrazeno 2 shod v 1 souborech.' })).toBeVisible();

    expect(await readFile(join(proj, 'src', 'a.ts'), 'utf8')).toBe('const bar = 1;\nexport { bar };\n');
    expect(await readFile(join(proj, 'src', 'b.ts'), 'utf8')).toBe('foo();\n');
    expect(await readFile(join(proj, 'src', 'c.ts'), 'utf8')).toBe('foo foo\n');
    // výsledek hledání se obnovil
    await expect(page.locator('.search-summary')).toContainText('3 shody v 2 souborech');
    // otevřený (uložený) a.ts se v editoru obnoví z disku
    await page.locator('.tab', { hasText: 'a.ts' }).click();
    await expect(editorLines()).toContainText('const bar = 1;');
    // b.ts drží neuloženou změnu
    await page.locator('.tab', { hasText: 'b.ts' }).click();
    await expect(editorLines()).toContainText('// rozepsáno');
  });

  test('Problémy: tsconfig s referencemi → kontrola jako tsc -b, na disk se nic nezapíše', async () => {
    await selectProject('comp');
    await page.locator('.panel-tab', { hasText: 'Problémy' }).click();
    const tsc = page.locator('.tsc-section');
    await expect(tsc.getByLabel('tsconfig')).toContainText('tsconfig.json (tsc -b)');
    await expect(tsc).toContainText('Jako tsc -b');
    await tsc.getByRole('button', { name: 'Kontrola TypeScriptu' }).click();
    await expect(tsc).toContainText('1 chyba', { timeout: 60_000 });
    await expect(tsc).toContainText('tsc -b');
    await expect(page.locator('[data-problem-source="tsc"]')).toContainText("Type 'number' is not assignable to type 'string'");
    await page.screenshot({ path: 'test-results/tsc-build.png' });
    const files = (await readdir(comp, { recursive: true })).filter((f) => !f.startsWith('node_modules'));
    expect(files.filter((f) => /tsbuildinfo|dist/.test(f))).toEqual([]);
  });
});
