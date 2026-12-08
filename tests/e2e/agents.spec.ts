import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, type E2EServer } from './fixture';

let srv: E2EServer;
let proj: string;
let ctx: BrowserContext;
let page: Page;

// adresář až v beforeAll – modul se načítá i při sběru testů
let binDir = '';
let fake = '';
const FAKE = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('fake-agent 1.2.3'); process.exit(0); }
console.log('FAKE READY cwd=' + process.cwd());
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (d) => {
  const s = d.toString();
  if (s === '\\x1b') console.log('INTERRUPTED');
  else if (s === 'q') process.exit(3);
  else process.stdout.write(s);
});
`;

test.beforeAll(async () => {
  binDir = mkdtempSync(join(tmpdir(), 'wsls-e2e-agent-'));
  fake = join(binDir, 'fake-agent');
  await writeFile(fake, FAKE);
  await chmod(fake, 0o755);
  srv = await startServer({
    config: {
      agentProfiles: [
        { id: 'fake', label: 'Fake agent', command: fake },
        { id: 'chybi', label: 'Chybějící CLI', command: 'wsls-neexistujici-cli-xyz' },
      ],
    },
  });
  proj = join(srv.projectsRoot, 'agent-projekt');
  await mkdir(join(proj, 'src'), { recursive: true });
  await writeFile(join(proj, 'src', 'main.ts'), 'export const a = 1;\n');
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
      body: JSON.stringify({ rootIndex: 0, path: 'agent-projekt' }),
    });
  });
  await page.goto(srv.base + '/');
  await expect(page.locator('.topbar')).toBeVisible();
});
test.afterAll(async () => {
  await ctx?.close();
  await srv?.stop();
  if (binDir) await rm(binDir, { recursive: true, force: true });
});

const agentItem = (name: string) => page.locator('.agent-item', { hasText: name });
const history = (name: string) =>
  page.evaluate(async (n) => {
    const all = (await (await fetch('/api/terminals')).json()).sessions as { id: string; name: string }[];
    const s = all.find((x) => x.name === n);
    if (!s) return '';
    return ((await (await fetch(`/api/terminals/${s.id}/history`)).json()).data as string) ?? '';
  }, name);
const tmuxOf = (name: string) =>
  page.evaluate(async (n) => ((await (await fetch('/api/terminals')).json()).sessions as { name: string; tmuxName: string }[]).find((x) => x.name === n)!.tmuxName, name);

test.describe.serial('WSL Studio – etapa 5 (AI agenti)', () => {
  test('profily z konfigurace s dostupností; nedostupný nejde spustit', async () => {
    await page.locator('.rail-btn[aria-label="AI agenti"]').click();
    const fakeRow = page.locator('[data-profile="fake"]');
    await expect(fakeRow).toContainText('✓ fake-agent 1.2.3');
    await expect(fakeRow).toContainText(fake);
    const missing = page.locator('[data-profile="chybi"]');
    await expect(missing).toContainText('nenainstalováno');
    await expect(missing.locator('button')).toBeDisabled();
  });

  test('nový agent: dialog, terminál s TUI v kořeni projektu, přerušení Esc', async () => {
    await page.locator('[data-profile="fake"] button[title^="Spustit"]').click();
    const dlg = page.getByRole('dialog');
    await expect(dlg).toContainText('Spustí se');
    await dlg.locator('input').fill('Můj agent');
    await dlg.getByRole('button', { name: 'Spustit' }).click();
    await expect(agentItem('Můj agent')).toBeVisible();
    await expect(agentItem('Můj agent')).toContainText('Fake agent');
    await expect(page.locator('.session-list li.active', { hasText: 'Můj agent' })).toBeVisible();
    await expect.poll(() => history('Můj agent'), { timeout: 10_000 }).toContain(`FAKE READY cwd=${proj}`);

    await agentItem('Můj agent').locator('button[title^="Přerušit"]').click();
    await expect(page.locator('.toast', { hasText: 'odesláno Esc' })).toBeVisible();
    await expect.poll(() => history('Můj agent')).toContain('INTERRUPTED');
    await expect(page.locator('.rail-btn[aria-label="AI agenti"] .rail-badge')).toHaveText('1');
  });

  test('dva agenti v projektu → upozornění na sdílený pracovní strom; změny souborů bez atribuce', async () => {
    await page.locator('.agents-view .pane-actions button[title="Nový agent…"]').click();
    const dlg = page.getByRole('dialog');
    await dlg.getByRole('button', { name: 'Spustit' }).click();
    await expect(agentItem('Fake agent')).toBeVisible();
    await expect(page.locator('.agents-view')).toContainText('2 agenti sdílejí pracovní strom');

    await writeFile(join(proj, 'src', 'agentem.ts'), 'export const b = 2;\n');
    await expect(page.locator('.agents-view .git-row', { hasText: 'src/agentem.ts' })).toBeVisible();
    await expect(page.locator('.agents-view')).toContainText('Změny se agentům nepřiřazují');
    // snímek až po prvním výstupu CLI (login shell + start chvíli trvá)
    await expect.poll(() => history('Fake agent 2')).toContain('FAKE READY');
    await page.waitForTimeout(300);
    await page.screenshot({ path: 'test-results/agents.png' });
  });

  test('konec CLI: stav s kódem, znovu spustit, ukončit s potvrzením', async () => {
    execFileSync('tmux', ['-L', srv.tmuxSocket, 'send-keys', '-t', `=${await tmuxOf('Můj agent')}:`, 'q']);
    await expect(agentItem('Můj agent')).toContainText('proces skončil (kód 3)', { timeout: 10_000 });
    await expect(page.locator('.output-list, .panel-tab', { hasText: 'Výstup' }).first()).toBeVisible();

    await agentItem('Můj agent').locator('button[title="Spustit znovu ve stejné relaci"]').click();
    await expect(agentItem('Můj agent')).not.toContainText('proces skončil', { timeout: 10_000 });
    await expect.poll(() => history('Můj agent'), { timeout: 10_000 }).toContain('FAKE READY');

    await agentItem('Můj agent').locator('button[title="Ukončit agenta…"]').click();
    const dlg = page.getByRole('dialog');
    await expect(dlg).toContainText('Změny už zapsané na disk zůstanou');
    await dlg.getByRole('button', { name: 'Ukončit' }).click();
    await expect(agentItem('Můj agent')).toHaveCount(0);
    await page.locator('.panel-tab', { hasText: 'Výstup' }).click();
    await expect(page.locator('.output-list')).toContainText('skončil (kód 3)');
    await expect(page.locator('.output-list')).toContainText('„Můj agent“ byla ukončena');
  });
});
