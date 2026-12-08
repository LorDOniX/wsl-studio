import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { api, connectTerminal, createProject, startTestServer, type TestEnv } from '../helpers/server.js';

let env: TestEnv;
let pid: string;
let root: string;
const binDir = mkdtempSync(join(tmpdir(), 'wsls-agent-bin-'));
const fake = join(binDir, 'fake-agent');
const saved = { CLAUDECODE: process.env.CLAUDECODE, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID };

/** Falešné „CLI agenta“: TUI v raw režimu, Esc = přerušení, q = konec s kódem 3. */
const FAKE = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('fake-agent 1.2.3'); process.exit(0); }
console.log('FAKE READY args=' + process.argv.slice(2).join(',') + ' cwd=' + process.cwd() + ' CLAUDECODE=' + (process.env.CLAUDECODE ?? '-') + ' SID=' + (process.env.CLAUDE_CODE_SESSION_ID ?? '-'));
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', (d) => {
  const s = d.toString();
  if (s === '\\x1b') console.log('INTERRUPTED (běží dál)');
  else if (s === 'q') process.exit(3);
  else process.stdout.write(s);
});
`;

const capture = (tmuxName: string) =>
  execFileSync('tmux', ['-L', env.tmuxSocket, 'capture-pane', '-p', '-J', '-S', '-200', '-t', `=${tmuxName}:`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

async function waitFor<T>(fn: () => Promise<T> | T, pred: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T | undefined;
  while (Date.now() < end) {
    last = await fn();
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout: ${what}; poslední: ${typeof last === 'string' ? last : JSON.stringify(last)}`);
}

const session = async (id: string) => (await api(env, 'GET', `/api/projects/${pid}/terminals`)).body.sessions.find((s: any) => s.id === id);

beforeAll(async () => {
  await writeFile(fake, FAKE);
  await chmod(fake, 0o755);
  // Backend spuštěný z relace Claude Code: tyto proměnné se do relací nesmí dostat.
  process.env.CLAUDECODE = '1';
  process.env.CLAUDE_CODE_SESSION_ID = 'rodic';
  env = await startTestServer({
    config: {
      agentProfiles: [
        { id: 'fake', label: 'Fake agent', command: fake, args: ['--model', 'x y'], interruptKeys: ['Escape'] },
        { id: 'chybi', label: 'Chybějící', command: 'wsls-neexistujici-cli-xyz' },
        { id: 'rozbity', label: 'Rozbitý', command: '/bin/false' },
      ],
    },
  });
  pid = await createProject(env, 'agent-projekt');
  root = join(env.projectsRoot, 'agent-projekt');
}, 30_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await env.cleanup();
  await rm(binDir, { recursive: true, force: true });
});

describe('AI agenti', () => {
  it('profily jen z konfigurace; dostupnost ověřená v login shellu', async () => {
    const r = await api(env, 'GET', '/api/agents/profiles');
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.profiles.map((p: any) => [p.id, p]));
    expect(Object.keys(by)).toEqual(['fake', 'chybi', 'rozbity']);
    expect(by.fake.availability).toMatchObject({ state: 'available', version: 'fake-agent 1.2.3', path: fake });
    expect(by.chybi.availability).toMatchObject({ state: 'missing', version: null });
    expect(by.rozbity.availability.state).toBe('error');
    // API profil nevytvoří ani nezmění
    expect((await api(env, 'POST', '/api/agents/profiles', { id: 'x', command: 'sh' })).status).toBe(404);
  }, 30_000);

  let id: string;
  let tmuxName: string;

  it('spuštění: relace kind agent v kořeni projektu, argumenty z profilu, bez proměnných rodičovské relace', async () => {
    let r = await api(env, 'POST', `/api/projects/${pid}/agents`, { profileId: 'chybi' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('AGENT_UNAVAILABLE');
    r = await api(env, 'POST', `/api/projects/${pid}/agents`, { profileId: 'neni' });
    expect(r.body.error.code).toBe('AGENT_PROFILE_NOT_FOUND');
    r = await api(env, 'POST', `/api/projects/${pid}/agents`, { profileId: '../sh' });
    expect(r.status).toBe(400);

    r = await api(env, 'POST', `/api/projects/${pid}/agents`, { profileId: 'fake' });
    expect(r.status).toBe(201);
    expect(r.body.session).toMatchObject({ kind: 'agent', profileId: 'fake', name: 'Fake agent', processExited: false });
    id = r.body.session.id;
    tmuxName = r.body.session.tmuxName;
    const screen = await waitFor(() => capture(tmuxName), (s) => s.includes('FAKE READY'), 'start agenta');
    expect(screen).toContain(`args=--model,x y cwd=${root} CLAUDECODE=- SID=-`);
    expect(execFileSync('tmux', ['-L', env.tmuxSocket, 'show-options', '-v', '-t', `=${tmuxName}:`, '@wsls_profile'], { encoding: 'utf8' }).trim()).toBe(
      'fake',
    );
    // druhá relace stejného profilu dostane pořadové číslo
    r = await api(env, 'POST', `/api/projects/${pid}/agents`, { profileId: 'fake' });
    expect(r.body.session.name).toBe('Fake agent 2');
    await api(env, 'DELETE', `/api/terminals/${r.body.session.id}`, { confirm: true });
  }, 30_000);

  it('přerušit = Esc z profilu (proces běží dál); odpojení klienta relaci neukončí', async () => {
    const r = await api(env, 'POST', `/api/agents/${id}/interrupt`, {});
    expect(r.status).toBe(200);
    expect(r.body.keys).toEqual(['Escape']);
    await waitFor(() => capture(tmuxName), (s) => s.includes('INTERRUPTED'), 'Esc');
    expect((await session(id)).processExited).toBe(false);

    const t = await connectTerminal(env, id);
    await t.waitMessage((m) => m.type === 'status', 'připojeno');
    t.input('abc');
    await waitFor(() => capture(tmuxName), (s) => s.includes('abc'), 'vstup přes WS');
    await t.close();
    const s = await waitFor(() => session(id), (x) => x.state === 'detached', 'odpojeno');
    expect(s.processExited).toBe(false);
  });

  it('konec CLI: relace zůstane s výstupem a kódem; Výstup to ohlásí; znovu spustit', async () => {
    execFileSync('tmux', ['-L', env.tmuxSocket, 'send-keys', '-t', `=${tmuxName}:`, 'q']);
    const s = await waitFor(() => session(id), (x) => x.processExited, 'konec procesu');
    expect(s).toMatchObject({ state: 'detached', processExitCode: 3, processExitSignal: null });
    expect(capture(tmuxName)).toContain('FAKE READY');

    let r = await api(env, 'POST', `/api/agents/${id}/interrupt`, {});
    expect(r.body.error.code).toBe('PROCESS_EXITED');
    const out = await waitFor(
      async () => (await api(env, 'GET', `/api/projects/${pid}/output`)).body.entries,
      (e: any[]) => e.some((x) => x.source === 'agent' && x.message.includes('kód 3')),
      'Výstup',
    );
    expect(out.find((x: any) => x.message.includes('kód 3')).level).toBe('warn');

    r = await api(env, 'POST', `/api/agents/${id}/restart`, {});
    expect(r.status).toBe(200);
    expect(r.body.session.processExited).toBe(false);
    await waitFor(() => capture(tmuxName), (x) => x.includes('FAKE READY'), 'znovu spuštěno');
    r = await api(env, 'POST', `/api/agents/${id}/restart`, {});
    expect(r.body.error.code).toBe('PROCESS_RUNNING');
  });

  it('agent přežije restart backendu (profil i z tmux), shell relace není agent', async () => {
    await env.restart();
    let s = await session(id);
    expect(s).toMatchObject({ kind: 'agent', profileId: 'fake', processExited: false });
    expect(s.state === 'detached' || s.state === 'attached').toBe(true);

    // ztráta sessions.json → import z tmux včetně profilu
    await rm(join(env.stateDir, 'sessions.json'), { force: true });
    await env.restart();
    s = await session(id);
    expect(s).toMatchObject({ kind: 'agent', profileId: 'fake' });

    const sh = await api(env, 'POST', `/api/projects/${pid}/terminals`, {});
    const r = await api(env, 'POST', `/api/agents/${sh.body.session.id}/interrupt`, {});
    expect(r.body.error.code).toBe('NOT_AN_AGENT');
    await api(env, 'DELETE', `/api/terminals/${sh.body.session.id}`, { confirm: true });
  }, 30_000);

  it('ukončení s potvrzením ukončí proces a ohlásí se ve Výstupu', async () => {
    let r = await api(env, 'DELETE', `/api/terminals/${id}`, {});
    expect(r.status).toBe(400);
    r = await api(env, 'DELETE', `/api/terminals/${id}`, { confirm: true });
    expect(r.status).toBe(200);
    expect(() => capture(tmuxName)).toThrow();
    const out = (await api(env, 'GET', `/api/projects/${pid}/output`)).body.entries;
    expect(out.some((x: any) => x.source === 'agent' && x.message.includes('ukončena'))).toBe(true);
  });
});
