import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let ctx: BrowserContext;
let page: Page;
let proj: string;
const repoTs = resolve(import.meta.dirname, '../../node_modules/typescript');

test.beforeAll(async () => {
  srv = await startServer();
  proj = join(srv.projectsRoot, 'typy');
  const nm = join(proj, 'node_modules');
  await mkdir(join(proj, 'src'), { recursive: true });
  await mkdir(join(nm, 'demo-lib', 'dist'), { recursive: true });
  await symlink(repoTs, join(nm, 'typescript'));
  await writeFile(join(proj, 'package.json'), JSON.stringify({ name: 'typy', dependencies: { 'demo-lib': '1.0.0' } }));
  await writeFile(
    join(proj, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', paths: { '@/*': ['./src/*'] } },
      include: ['src'],
    }),
  );
  await writeFile(
    join(nm, 'demo-lib', 'package.json'),
    JSON.stringify({ name: 'demo-lib', version: '1.0.0', types: 'dist/index.d.ts', main: 'dist/index.js' }),
  );
  await writeFile(join(nm, 'demo-lib', 'dist', 'index.d.ts'), "export declare function greet(name: string): string;\nexport * from './util.js';\n");
  await writeFile(join(nm, 'demo-lib', 'dist', 'util.d.ts'), 'export declare const VERSION: "1.2.3";\n');
  await writeFile(join(proj, 'src', 'util.ts'), 'export const x = 1;\n');
  await writeFile(
    join(proj, 'src', 'main.ts'),
    [
      "import { greet, VERSION } from 'demo-lib';",
      "import { x } from '@/util';",
      "const n: number = greet('a');",
      'const v: "1.2.3" = VERSION;',
      'const s: string = x;',
      'export { n, v, s };',
      '',
    ].join('\n'),
  );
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
      body: JSON.stringify({ rootIndex: 0, path: 'typy' }),
    });
  });
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
});
test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
});

const row = (path: string) => page.locator(`.tree-row[data-path="${path}"]`);

test('IntelliSense: typy z node_modules a paths z tsconfigu v diagnostice i nápovědě Monaca', async () => {
  await row('src').click();
  // Monaco zná jen otevřené soubory projektu (bez LSP) – cíl aliasu '@/util' musí být otevřený
  await row('src/util.ts').click();
  await expect(page.locator('.tab.active .tab-name')).toHaveText('util.ts');
  await row('src/main.ts').click();
  await expect(page.locator('.tab.active .tab-name')).toHaveText('main.ts');
  await page.locator('.panel-tab', { hasText: 'Problémy' }).click();
  await expect(page.locator('.typings-status')).toContainText('IntelliSense: typy z 1 balíčku', { timeout: 20_000 });
  await expect(page.locator('.typings-status')).toContainText('volby z tsconfig.json');

  const list = page.locator('ul[aria-label="Diagnostika editoru"]');
  // greet() vrací string (z node_modules), x je number (z '@/util' přes paths)
  await expect(list).toContainText("Type 'string' is not assignable to type 'number'", { timeout: 20_000 });
  await expect(list).toContainText("Type 'number' is not assignable to type 'string'");
  await expect(list.locator('li')).toHaveCount(2);

  // nápověda: hover nad VERSION ukáže typ z deklarace
  await page.locator('.monaco-host .view-line', { hasText: 'const v' }).getByText('VERSION').hover();
  await expect(page.locator('.monaco-hover:not(.hidden)')).toContainText('"1.2.3"', { timeout: 10_000 });
  await page.screenshot({ path: 'test-results/typings.png' });
});
