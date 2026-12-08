import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, type E2EServer } from './fixture';
import { createFakeDocker, hexId, type FakeDocker } from '../helpers/fake-docker';

// Panel Docker proti falešnému CLI – skutečné kontejnery uživatele se nikdy nezastavují.
let srv: E2EServer;
let fake: FakeDocker;
let ctx: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }) => {
  srv = await startServer();
  fake = await createFakeDocker(join(srv.dir, 'fake-docker'));
  await fake.set({
    containers: [
      {
        id: hexId(1),
        name: 'shop-web-1',
        image: 'nginx:1.27',
        ports: '0.0.0.0:8080->80/tcp, [::]:8080->80/tcp',
        labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' },
        portBindings: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] },
        env: ['DB_PASSWORD=velmi-tajne', 'NODE_ENV=production'],
      },
      {
        id: hexId(2),
        name: 'shop-db-1',
        image: 'postgres:17',
        ports: '5432/tcp',
        labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'db' },
      },
      { id: hexId(3), name: 'pokusny', image: 'alpine:3', autoRemove: true },
    ],
  });
  await mkdir(join(srv.projectsRoot, 'dock'), { recursive: true });
  // konfigurace se čte při startu – restart s cestou k falešnému docker CLI
  const cfgPath = join(srv.dir, 'config', 'config.json');
  const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
  await writeFile(cfgPath, JSON.stringify({ ...cfg, docker: { command: fake.command } }));
  await srv.restart();

  ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await ctx.newPage();
  await page.goto(await srv.newLoginUrl());
  await expect(page.locator('.topbar')).toBeVisible();
  await page.evaluate(async () => {
    await fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
      body: JSON.stringify({ rootIndex: 0, path: 'dock' }),
    });
  });
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
});
test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
});

const stopCalls = async () =>
  (await readFile(join(fake.dir, 'calls.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as string[])
    .filter((a) => a[0] === 'stop');

test.describe.serial('Docker', () => {
  test('ikona pod AI agenty → stav démona a kontejnery s porty', async () => {
    const rail = page.locator('.rail-btn');
    const labels = await rail.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(labels.indexOf('Docker')).toBe(labels.indexOf('AI agenti') + 1);

    await page.locator('.rail-btn[aria-label="Docker"]').click();
    const view = page.locator('.docker-view');
    await expect(view.locator('[data-docker-state="ok"]')).toContainText('Běží · Fake Docker 1.0');
    await expect(view.locator('.pane-header')).toContainText('Docker · 3');
    await expect(view.locator('.docker-group-head')).toHaveText([/shop\s*2/, /Samostatné\s*1/]);
    const web = view.locator('.docker-row[data-container="shop-web-1"]');
    await expect(web.locator('a.docker-port')).toHaveText(':8080→80');
    await expect(web.locator('a.docker-port')).toHaveAttribute('href', 'http://localhost:8080/');
    // bez publikovaného portu se ukáže image
    await expect(view.locator('.docker-row[data-container="shop-db-1"]')).toContainText('postgres:17');
    await expect(view.locator('.docker-row[data-container="pokusny"]')).toContainText('alpine:3');
    await page.screenshot({ path: test.info().outputPath('docker-list.png') });
  });

  test('detail kontejneru: porty, compose, jen názvy proměnných', async () => {
    await page.locator('.docker-row[data-container="shop-web-1"]').click();
    const det = page.locator('[data-container-detail="shop-web-1"]');
    await expect(det).toContainText('nginx:1.27');
    await expect(det).toContainText('unless-stopped');
    await expect(det.locator('.section-title', { hasText: 'Compose' })).toBeVisible();
    await expect(det).toContainText('Porty');
    await expect(det).toContainText('172.17.0.2');
    await expect(det).not.toContainText('velmi-tajne');
    await page.screenshot({ path: test.info().outputPath('docker-detail.png') });
    await page.getByRole('button', { name: 'Zpět na seznam kontejnerů' }).click();
    await expect(page.locator('.docker-row')).toHaveCount(3);
  });

  test('zastavení: zrušení nic nedělá, potvrzení zastaví, seznam se obnoví', async () => {
    await page.locator('.docker-row[data-container="pokusny"]').click();
    const det = page.locator('[data-container-detail="pokusny"]');
    await det.getByRole('button', { name: 'Zastavit' }).click();
    const dlg = page.getByRole('dialog');
    await expect(dlg).toContainText('Zastavit kontejner pokusny?');
    await expect(dlg).toContainText('--rm');
    await dlg.getByRole('button', { name: 'Zrušit' }).click();
    await expect(dlg).toHaveCount(0);
    expect(await stopCalls()).toEqual([]);

    await det.getByRole('button', { name: 'Zastavit' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Zastavit', exact: true }).click();
    await expect(page.locator('.toast', { hasText: 'Kontejner pokusny zastaven.' })).toBeVisible();
    await expect(det).toContainText('Kontejner už neexistuje');
    expect(await stopCalls()).toEqual([['stop', '--time', '10', '--', hexId(3)]]);

    await page.getByRole('button', { name: 'Zpět na seznam kontejnerů' }).click();
    await expect(page.locator('.docker-row')).toHaveCount(2);
    await expect(page.locator('.docker-view .pane-header')).toContainText('Docker · 2');
  });

  test('démon neběží → srozumitelná hláška (polling)', async () => {
    await fake.set({ mode: 'down' });
    await expect(page.locator('[data-docker-state="down"]')).toContainText('Docker neběží', { timeout: 8000 });
    await expect(page.locator('.docker-row')).toHaveCount(0);
    await fake.set({ mode: 'ok' });
    await page.getByRole('button', { name: 'Obnovit stav Dockeru' }).click();
    await expect(page.locator('[data-docker-state="ok"]')).toBeVisible();
    await expect(page.locator('.docker-row')).toHaveCount(2);
  });
});
