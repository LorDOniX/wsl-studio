import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { startServer, freePort, type E2EServer } from './fixture';

let srv: E2EServer;
let ctx: BrowserContext;
let page: Page;
let proj: string;
let vitePort: number;
const repo = resolve(import.meta.dirname, '../..');

/** Aplikace v náhledu: verze v DOM, skutečný bridge z examples/ a pokusy sáhnout na IDE. */
const MAIN_TS = `import { connectWslStudio } from './wsl-studio-bridge';
const VERSION = 'verze-1';
document.querySelector('#msg')!.textContent = VERSION;
// Testovací hodnoty „rendereru“ (fixture) – v reálné aplikaci je dodává three.js.
const bridge = connectWslStudio({ app: 'fixture', renderer: { info: { render: { triangles: 1234, calls: 5 }, memory: { geometries: 2, textures: 0 } } } });
requestAnimationFrame(function loop() { bridge.frame(); requestAnimationFrame(loop); });
const out = document.querySelector('#sec')!;
let parentDom = 'ok';
try { void window.parent.document.body; } catch { parentDom = 'blocked'; }
window.addEventListener('message', async (e) => {
  if (e.data?.source !== 'wsl-studio' || e.data.type !== 'init') return;
  const r: Record<string, unknown> = { parentDom };
  try { const x = await fetch(e.origin + '/api/projects', { credentials: 'include' }); r.get = x.status; } catch { r.get = 'blocked'; }
  try {
    const x = await fetch(e.origin + '/api/ws-ticket', { method: 'POST', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: '{"target":"events"}' });
    r.post = x.status;
  } catch { r.post = 'blocked'; }
  r.ws = await new Promise((res) => {
    const ws = new WebSocket(e.origin.replace('http', 'ws') + '/ws/events');
    ws.onopen = () => res('open'); ws.onerror = () => res('error');
  });
  out.textContent = JSON.stringify(r);
});
`;

function portOpen(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = connect({ host: '127.0.0.1', port });
    s.once('connect', () => (s.destroy(), res(true)));
    s.once('error', () => res(false));
  });
}

test.beforeAll(async ({ browser }) => {
  srv = await startServer();
  proj = join(srv.projectsRoot, 'preview-projekt');
  vitePort = await freePort();
  await mkdir(join(proj, 'src'), { recursive: true });
  await writeFile(
    join(proj, 'package.json'),
    JSON.stringify({ name: 'preview-projekt', private: true, type: 'module', scripts: { dev: `vite --port ${vitePort} --strictPort` } }),
  );
  await writeFile(join(proj, 'vite.config.js'), "export default { cacheDir: '.vite-cache', clearScreen: false };\n");
  await writeFile(join(proj, 'index.html'), '<!doctype html><h1 id="msg">…</h1><pre id="sec"></pre><script type="module" src="/src/main.ts"></script>\n');
  await writeFile(join(proj, 'src', 'main.ts'), MAIN_TS);
  await copyFile(join(repo, 'examples/three-terrain/src/wsl-studio-bridge.ts'), join(proj, 'src', 'wsl-studio-bridge.ts'));
  // Vite z node_modules repozitáře (bez síťové instalace).
  await symlink(join(repo, 'node_modules'), join(proj, 'node_modules'));

  ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  page = await ctx.newPage();
  await page.goto(srv.loginUrl);
  await expect(page.locator('.topbar')).toBeVisible();
  const st = await page.evaluate(async () => {
    const r = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wsl-studio': '1' },
      body: JSON.stringify({ rootIndex: 0, path: 'preview-projekt' }),
    });
    return r.status;
  });
  expect(st).toBe(201);
  await page.reload();
  await expect(page.locator('.picker-value')).toHaveText('preview-projekt');
});

test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
});

test.describe.serial('WSL Studio – etapa 3 (Run a náhled)', () => {
  test('spuštění skriptu, port z výstupu, náhled, bridge a izolace originu', async () => {
    await page.locator('.rail').getByTitle('Spouštění a úlohy').click();
    const script = page.locator('.run-item', { hasText: `vite --port ${vitePort}` });
    await expect(script).toBeVisible();
    await script.getByTitle(/^Spustit npm run dev/).click();

    // Úloha běží v run relaci (terminál s logem) a proces vypíše adresu.
    const runItem = page.locator('.run-item[data-run]').first();
    await expect(runItem).toContainText('běží', { timeout: 30_000 });
    await expect(page.locator('.session-item', { hasText: 'dev' })).toBeVisible();
    const preview = page.locator('.preview-area');
    await expect(preview).toContainText(`http://localhost:${vitePort}/`, { timeout: 30_000 });
    await preview.getByRole('button', { name: 'Použít pro náhled' }).click();

    const frame = page.frameLocator('iframe.preview-frame');
    await expect(frame.locator('#msg')).toHaveText('verze-1', { timeout: 30_000 });
    await expect(runItem).toContainText('připraveno');
    await expect(page.locator('.preview-urlbar input')).toHaveValue(`http://localhost:${vitePort}/`);
    const sandbox = await page.locator('iframe.preview-frame').getAttribute('sandbox');
    expect(sandbox).not.toContain('allow-top-navigation');

    // Bridge: skutečné zprávy z aplikace (přesný origin + okno iframe).
    const stats = page.locator('.stats-grid');
    await expect(stats).toContainText('trojúhelníky');
    await expect(stats).toContainText(/1\s?234/);
    await expect(stats).toContainText('draw calls');
    // FPS z reálných snímků (rAF) – nenulové.
    await expect.poll(async () => Number((await stats.locator('b').first().textContent()) ?? 0), { timeout: 5000 }).toBeGreaterThan(0);

    // Aplikace v náhledu nesahá na DOM ani API/WS IDE.
    await expect(frame.locator('#sec')).toContainText('parentDom', { timeout: 15_000 });
    const sec = JSON.parse((await frame.locator('#sec').textContent())!);
    expect(sec.parentDom).toBe('blocked');
    expect(['blocked', 403]).toContain(sec.get);
    expect(sec.post).not.toBe(200);
    expect(sec.ws).toBe('error');

    // Výstup obsahuje životní cyklus úlohy.
    await page.locator('.panel-tab', { hasText: 'Výstup' }).click();
    await expect(page.locator('.output-list')).toContainText('▶ dev: npm run dev');
    await page.screenshot({ path: 'test-results/etapa3.png' });
  });

  test('uložení v Monacu → HMR aktualizuje náhled', async () => {
    await page.locator('.rail').getByTitle('Průzkumník').click();
    const src = page.locator('.tree-row[data-path="src"]');
    if ((await src.getAttribute('aria-expanded')) !== 'true') await src.click();
    await page.locator('.tree-row[data-path="src/main.ts"]').click();
    const lines = page.locator('.monaco-host .view-lines');
    await expect(lines).toContainText("const VERSION = 'verze-1';");
    // Kurzor na konec řádku 2, před „';“ → přepsat 1 na 2.
    // Klik na začátek (střed .view-lines by editor vodorovně odscrolloval).
    await lines.click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('2');
    await page.keyboard.press('Control+s');
    await expect.poll(async () => (await readFile(join(proj, 'src', 'main.ts'), 'utf8')).includes("'verze-2'")).toBe(true);
    await expect(page.frameLocator('iframe.preview-frame').locator('#msg')).toHaveText('verze-2', { timeout: 20_000 });
  });

  test('Stop ukončí dev server a uvolní port; náhled ukáže stav', async () => {
    expect(await portOpen(vitePort)).toBe(true);
    const stop = page.getByRole('button', { name: 'Zastavit', exact: true });
    await expect(stop).toBeEnabled();
    await stop.click();
    await expect(page.locator('.preview-area')).toContainText('neběží', { timeout: 20_000 });
    await expect.poll(() => portOpen(vitePort), { timeout: 10_000 }).toBe(false);
    await page.locator('.rail').getByTitle('Spouštění a úlohy').click();
    await expect(page.locator('.run-item[data-run]').first()).toContainText('zastaveno');
    // Log zůstal: terminál úlohy je k dispozici.
    await page.locator('.run-item[data-run]').first().getByTitle('Log (terminál úlohy)').click();
    await expect(page.locator('.session-item.active')).toContainText('dev');
    // xterm kreslí přes WebGL (text není v DOM) → obsah logu z historie relace.
    const log = await page.evaluate(async () => {
      const runs = (await (await fetch('/api/runs')).json()).runs;
      const r = await fetch(`/api/terminals/${runs[0].sessionId}/history?lines=200`);
      // eslint-disable-next-line no-control-regex
      return ((await r.json()).data as string).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    });
    expect(log).toContain(`Local:   http://localhost:${vitePort}/`);
    expect(log).toMatch(/page reload src\/main\.ts|hmr update/);
  });
});
