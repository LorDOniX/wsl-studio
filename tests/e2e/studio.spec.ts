import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { startServer, freePort, type E2EServer } from './fixture';

let srv: E2EServer;

test.beforeAll(async () => {
  srv = await startServer();
});
test.afterAll(async () => {
  await srv?.stop();
});

async function waitForFile(path: string, re: RegExp, timeoutMs = 10_000): Promise<string> {
  const start = Date.now();
  for (;;) {
    try {
      const txt = await readFile(path, 'utf8');
      if (re.test(txt)) return txt;
    } catch {
      /* zatím neexistuje */
    }
    if (Date.now() - start > timeoutMs) throw new Error(`soubor ${path} neodpovídá ${re}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function typeInTerminal(page: Page, text: string) {
  // Během připojování terminál vstup záměrně zahazuje (nic se nefrontuje) → počkat na připojení.
  await expect(page.locator('.terminal-view:visible .terminal-overlay')).toHaveCount(0, { timeout: 20_000 });
  const ta = page.locator('.terminal-view:visible .xterm-helper-textarea');
  await ta.focus();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

test.describe.serial('WSL Studio – etapa 0+1', () => {
  test('bez přihlášení se zobrazí přihlašovací obrazovka', async ({ page }) => {
    await page.goto(srv.base + '/');
    await expect(page.getByText('npm run token', { exact: true })).toBeVisible();
  });

  test('přihlášení odkazem, token zmizí z URL, hlavní layout', async ({ page }) => {
    await page.goto(srv.loginUrl);
    await expect(page.locator('.topbar')).toBeVisible();
    expect(page.url()).not.toContain('token');
    await expect(page.locator('.conn-pill')).toContainText('WSL připojeno');
    await expect(page.locator('.rail')).toBeVisible();
    await expect(page.locator('.statusbar')).toContainText('Node (backend)');
    // Opakované použití stejného odkazu nesmí projít.
    const ctx2 = await page.context().browser()!.newContext();
    const p2 = await ctx2.newPage();
    await p2.goto(srv.loginUrl);
    await expect(p2.getByText('npm run token', { exact: true })).toBeVisible();
    await expect(p2.locator('.field-error')).toContainText('neplatný');
    await ctx2.close();
  });

  test('přidání projektu, terminál, Unicode, reload a reconnect, restart backendu', async ({ page }) => {
    await page.goto(await srv.newLoginUrl());
    await expect(page.locator('.topbar')).toBeVisible();

    await page.locator('.picker-btn').click();
    await page.locator('.dropdown').getByText('Přidat projekt…', { exact: true }).click();
    const item = page.locator('.browse-item', { hasText: 'e2e-projekt' });
    await item.getByRole('button', { name: 'Přidat' }).click();
    await expect(page.locator('.picker-value')).toHaveText('e2e-projekt');

    await page.locator('.terminal-area').getByRole('button', { name: 'Nový terminál' }).click();
    await expect(page.locator('.session-item')).toHaveCount(1);
    await expect(page.locator('.session-item')).toContainText('připojeno');
    await expect(page.locator('.terminal-overlay')).toHaveCount(0);

    const proj = join(srv.projectsRoot, 'e2e-projekt');
    await typeInTerminal(page, 'echo "e2e-$((6*7)) žluťoučký kůň" > out.txt; pwd >> out.txt');
    const txt = await waitForFile(join(proj, 'out.txt'), /e2e-42 žluťoučký kůň\n.*e2e-projekt/);
    expect(txt).toContain('e2e-42 žluťoučký kůň');

    // Dlouhý proces + reload stránky: relace pokračuje, nic se neodešle znovu.
    await typeInTerminal(page, 'for i in $(seq 1 1000); do echo $i > tick.txt; sleep 0.1; done &');
    await typeInTerminal(page, 'echo jednou >> once.txt');
    await waitForFile(join(proj, 'once.txt'), /jednou/);
    await page.reload();
    await expect(page.locator('.session-item')).toContainText('připojeno');
    await expect(page.locator('.terminal-overlay')).toHaveCount(0);
    await page.waitForTimeout(800);
    expect((await readFile(join(proj, 'once.txt'), 'utf8')).trim().split('\n')).toEqual(['jednou']);
    const tick1 = Number(await readFile(join(proj, 'tick.txt'), 'utf8'));
    await page.waitForTimeout(500);
    expect(Number(await readFile(join(proj, 'tick.txt'), 'utf8'))).toBeGreaterThan(tick1);

    // Restart backendu: UI ukáže výpadek a po obnovení se znovu připojí ke stejné relaci.
    await srv.restart();
    await expect(page.locator('.session-item')).toContainText('připojeno', { timeout: 20_000 });
    await expect(page.locator('.terminal-overlay')).toHaveCount(0, { timeout: 20_000 });
    await typeInTerminal(page, 'echo "po-restartu $(cat tick.txt)" > after.txt; kill %1');
    await waitForFile(join(proj, 'after.txt'), /po-restartu \d+/);
  });

  test('druhý terminál má nezávislý vstup a cwd; ukončení vyžaduje potvrzení', async ({ page }) => {
    await page.goto(await srv.newLoginUrl());
    await expect(page.locator('.session-item')).toHaveCount(1);
    await page.locator('.sessions .pane-header').getByRole('button').click();
    await expect(page.locator('.session-item')).toHaveCount(2);
    await expect(page.locator('.session-item.active')).toContainText('připojeno');
    await expect(page.locator('.terminal-overlay')).toHaveCount(0);
    const proj = join(srv.projectsRoot, 'e2e-projekt');
    await typeInTerminal(page, 'mkdir -p druhy && cd druhy && echo "$(basename $PWD)" > ../second.txt');
    await waitForFile(join(proj, 'second.txt'), /druhy/);

    await page.locator('.session-item').first().click();
    await expect(page.locator('.session-item').first()).toHaveClass(/active/);
    await expect(page.locator('.terminal-view:visible')).toHaveCount(1);
    await typeInTerminal(page, 'echo "$(basename $PWD)" > first.txt');
    await waitForFile(join(proj, 'first.txt'), /e2e-projekt/);

    // Ukončení druhé relace s potvrzením.
    const second = page.locator('.session-item').nth(1);
    await second.hover();
    await second.getByTitle('Ukončit relaci…').click();
    await expect(page.getByRole('dialog')).toContainText('Ukončit relaci?');
    await page.getByRole('dialog').getByRole('button', { name: 'Ukončit relaci', exact: true }).click();
    await expect(page.locator('.session-item')).toHaveCount(1);
  });

  test('layout: velikost postranního panelu a skrytí panelů přežije reload', async ({ page }) => {
    await page.goto(await srv.newLoginUrl());
    await expect(page.locator('.sidebar')).toBeVisible();
    const splitter = page.getByRole('separator', { name: 'Šířka postranního panelu' });
    const box = (await splitter.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(box.x + 82, box.y + 100, { steps: 5 });
    await page.mouse.up();
    const w1 = (await page.locator('.sidebar').boundingBox())!.width;
    expect(w1).toBeGreaterThan(300);
    await page.getByTitle('Náhled (Ctrl+Alt+P)').click();
    await expect(page.locator('.preview-area')).toHaveCount(0);
    await page.waitForTimeout(400);
    await page.reload();
    await expect(page.locator('.sidebar')).toBeVisible();
    expect(Math.abs((await page.locator('.sidebar').boundingBox())!.width - w1)).toBeLessThan(2);
    await expect(page.locator('.preview-area')).toHaveCount(0);
    await page.getByTitle('Náhled (Ctrl+Alt+P)').click();
    await expect(page.locator('.preview-area')).toBeVisible();
    await page.screenshot({ path: 'test-results/layout.png' });
  });

  test('stránka z jiného localhost originu (preview) nemůže číst API ani otevřít WS', async ({ page }) => {
    await page.goto(await srv.newLoginUrl());
    await expect(page.locator('.topbar')).toBeVisible();

    const evilPort = await freePort();
    const html = `<!doctype html><script>
      (async () => {
        const r = {};
        try { const x = await fetch('${srv.base}/api/projects', { credentials: 'include' }); r.get = x.status; }
        catch (e) { r.get = 'blocked'; }
        try { const x = await fetch('${srv.base}/api/ws-ticket', { method: 'POST', credentials: 'include',
          headers: { 'content-type': 'text/plain' }, body: '{"target":"events"}' }); r.post = x.status; }
        catch (e) { r.post = 'blocked'; }
        r.ws = await new Promise((res) => {
          const ws = new WebSocket('ws://localhost:${srv.port}/ws/events');
          ws.onopen = () => res('open'); ws.onerror = () => res('error');
        });
        document.title = 'done:' + JSON.stringify(r);
      })();
    </script>`;
    const evil: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
    });
    await new Promise<void>((r) => evil.listen(evilPort, '127.0.0.1', () => r()));
    try {
      const p2 = await page.context().newPage();
      await p2.goto(`http://localhost:${evilPort}/`);
      await expect(p2).toHaveTitle(/^done:/, { timeout: 10_000 });
      const result = JSON.parse((await p2.title()).slice(5));
      // GET: CORS zablokuje čtení (fetch selže) nebo server vrátí 403 kvůli Sec-Fetch-Site.
      expect(['blocked', 403]).toContain(result.get);
      // POST text/plain (simple request): server odmítne (403/415) – nikdy 200.
      expect(result.post).not.toBe(200);
      expect(result.ws).toBe('error');
    } finally {
      evil.close();
    }
    expect(srv.output()).toMatch(/WS odmítnut: nepovolený Origin/);
  });
});
