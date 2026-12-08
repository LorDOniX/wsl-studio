import { test, expect } from '@playwright/test';
import { cp, readFile, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startServer, freePort, type E2EServer } from './fixture';

const example = resolve(import.meta.dirname, '../../examples/three-terrain');
const installed = existsSync(join(example, 'node_modules/three/package.json'));

let srv: E2EServer;

test.describe('ukázka examples/three-terrain v náhledu', () => {
  test.skip(!installed, 'examples/three-terrain nemá nainstalované závislosti (npm install)');

  test.beforeAll(async () => {
    srv = await startServer();
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test('Three.js scéna: skutečné statistiky z rendereru a ovládání kamery přes bridge', async ({ page }) => {
    const proj = join(srv.projectsRoot, 'three-terrain');
    for (const f of ['index.html', 'tsconfig.json', 'src']) await cp(join(example, f), join(proj, f), { recursive: true });
    const port = await freePort();
    const pkg = JSON.parse(await readFile(join(example, 'package.json'), 'utf8'));
    pkg.scripts.dev = `vite --port ${port} --strictPort`;
    await writeFile(join(proj, 'package.json'), JSON.stringify(pkg, null, 2));
    await writeFile(join(proj, 'vite.config.js'), "export default { cacheDir: '.vite-cache', clearScreen: false };\n");
    await symlink(join(example, 'node_modules'), join(proj, 'node_modules'));

    await page.goto(srv.loginUrl);
    await expect(page.locator('.topbar')).toBeVisible();
    const pid = await page.evaluate(async () => {
      const r = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
        body: JSON.stringify({ rootIndex: 0, path: 'three-terrain' }),
      });
      return (await r.json()).project.id as string;
    });
    // Konfigurace s portem náhledu přes API (UI tok testuje run.spec.ts).
    await page.evaluate(
      async ({ pid, port }) => {
        await fetch(`/api/projects/${pid}/run-configs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
          body: JSON.stringify({ name: 'dev', script: 'dev', previewPort: port }),
        });
      },
      { pid, port },
    );
    await page.reload();
    // bez načtené konfigurace by tlačítko jen otevřelo výběr úlohy
    await expect(page.locator('.run-btn')).toContainText('dev');
    await page.locator('.run-btn').click();

    const stats = page.locator('.stats-grid');
    await expect(stats).toContainText('trojúhelníky', { timeout: 40_000 });
    // Terén 160×160 segmentů = 51 200 trojúhelníků + voda 2 → skutečná hodnota z renderer.info.
    await expect(stats).toContainText(/51\s?202/);
    await expect.poll(async () => Number((await stats.locator('b').first().textContent()) ?? 0), { timeout: 10_000 }).toBeGreaterThan(0);
    const cam = page.locator('.camera-tools');
    await expect(cam).toBeVisible();
    await cam.getByRole('button', { name: 'Shora' }).click();
    await page.waitForTimeout(800);
    await page.screenshot({ path: 'test-results/three-terrain.png' });

    await page.getByRole('button', { name: 'Zastavit', exact: true }).click();
    await expect(page.locator('.preview-area')).toContainText('neběží', { timeout: 20_000 });
  });
});
