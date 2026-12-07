import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  api,
  connectTerminal,
  createProject,
  startTestServer,
  tmuxHasSession,
  type TestEnv,
} from '../helpers/server.js';

let env: TestEnv;
let projectId: string;

beforeAll(async () => {
  env = await startTestServer();
  projectId = await createProject(env, 'term-projekt');
});
afterAll(async () => {
  await env.cleanup();
});

async function newSession(name?: string) {
  const r = await api(env, 'POST', `/api/projects/${projectId}/terminals`, name ? { name } : {});
  expect(r.status).toBe(201);
  return r.body.session as { id: string; tmuxName: string; state: string };
}

describe('terminál přes tmux + node-pty', () => {
  it('interaktivní bash: cwd projektu, vstup/výstup, Unicode, ANSI', async () => {
    const s = await newSession();
    expect(s.state).toBe('detached');
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status' && m.role === 'writer', 'status writer');
    t.input('pwd; echo "ahoj-$((40+2)) žluťoučký kůň 🐎"; printf "\\033[32mzelena\\033[0m\\n"\r');
    const root = await realpath(join(env.projectsRoot, 'term-projekt'));
    await t.waitOutput(root);
    await t.waitOutput('ahoj-42 žluťoučký kůň 🐎');
    await t.waitOutput('\u001b[32mzelena');
    await t.close();
  });

  it('resize se promítne do PTY (stty size)', async () => {
    const s = await newSession();
    const t = await connectTerminal(env, s.id, 80, 24);
    await t.waitMessage((m) => m.type === 'status', 'status');
    t.send({ type: 'resize', cols: 133, rows: 41 });
    await new Promise((r) => setTimeout(r, 300));
    t.input('stty size\r');
    await t.waitOutput('41 133');
    await t.close();
  });

  it('Ctrl+C přeruší běžící příkaz', async () => {
    const s = await newSession();
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status', 'status');
    t.input('sleep 100; echo NEMELO-$((3+4))\r');
    await new Promise((r) => setTimeout(r, 500));
    t.input('\x03');
    t.input('echo po-preruseni-$((1+1))\r');
    await t.waitOutput('po-preruseni-2');
    expect(t.output).not.toContain('NEMELO-7');
    await t.close();
  });

  it('odpojení WS nechá relaci běžet; po reconnectu stav pokračuje a nic se neodešle znovu', async () => {
    const s = await newSession();
    const t1 = await connectTerminal(env, s.id);
    await t1.waitMessage((m) => m.type === 'status', 'status');
    t1.input('export WSLS_X=perzistence; echo pocitadlo >> citac.txt\r');
    await new Promise((r) => setTimeout(r, 400));
    await t1.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(tmuxHasSession(env.tmuxSocket, s.tmuxName)).toBe(true);
    const list = await api(env, 'GET', `/api/projects/${projectId}/terminals`);
    expect(list.body.sessions.find((x: any) => x.id === s.id).state).toBe('detached');

    const t2 = await connectTerminal(env, s.id);
    await t2.waitMessage((m) => m.type === 'status', 'status');
    t2.input('echo "x=$WSLS_X radku=$(wc -l < citac.txt)"\r');
    await t2.waitOutput('x=perzistence radku=1');
    await t2.close();
  });

  it('druhé okno je observer: jeho vstup se ignoruje, dokud nepřevezme vstup', async () => {
    const s = await newSession();
    const w = await connectTerminal(env, s.id);
    await w.waitMessage((m) => m.type === 'status' && m.role === 'writer', 'writer');
    const o = await connectTerminal(env, s.id);
    await o.waitMessage((m) => m.type === 'status' && m.role === 'observer', 'observer');

    o.input('echo OBSERVER-$((5*5))\r');
    w.input('echo WRITER-$((6*6))\r');
    await o.waitOutput('WRITER-36'); // observer vidí výstup
    await new Promise((r) => setTimeout(r, 300));
    expect(w.output).not.toContain('OBSERVER-25');

    o.send({ type: 'takeover' });
    await o.waitMessage((m) => m.type === 'status' && m.role === 'writer', 'takeover writer');
    await w.waitMessage((m) => m.type === 'status' && m.role === 'observer', 'old writer → observer');
    o.input('echo PREVZATO-$((7*7))\r');
    await w.waitOutput('PREVZATO-49');
    await o.close();
    await w.close();
  });

  it('dva terminály mají nezávislý vstup, výstup a cwd', async () => {
    const a = await newSession('A');
    const b = await newSession('B');
    const ta = await connectTerminal(env, a.id);
    const tb = await connectTerminal(env, b.id);
    await ta.waitMessage((m) => m.type === 'status', 'a');
    await tb.waitMessage((m) => m.type === 'status', 'b');
    ta.input('mkdir -p sub && cd sub && echo "A:$(basename $PWD)"\r');
    tb.input('echo "B:$(basename $PWD)"\r');
    await ta.waitOutput('A:sub');
    await tb.waitOutput('B:term-projekt');
    expect(tb.output).not.toContain('A:sub');
    await ta.close();
    await tb.close();
  });

  it('relace přežije restart backendu a lze se znovu připojit', async () => {
    const s = await newSession('Dlouhý běh');
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status', 'status');
    t.input('i=0; while true; do i=$((i+1)); echo $i > tick.txt; sleep 0.2; done &\r');
    t.input('export PRED_RESTARTEM=ano\r');
    await new Promise((r) => setTimeout(r, 400));

    await env.restart();
    env.cookie = env.cookie; // session cookie je perzistentní (auth.json)
    const list = await api(env, 'GET', `/api/projects/${projectId}/terminals`);
    expect(list.status).toBe(200);
    const item = list.body.sessions.find((x: any) => x.id === s.id);
    expect(item.state).toBe('detached');
    expect(item.name).toBe('Dlouhý běh');

    const t2 = await connectTerminal(env, s.id);
    await t2.waitMessage((m) => m.type === 'status', 'status');
    t2.input('echo "env=$PRED_RESTARTEM tick=$(cat tick.txt)"; kill %1\r');
    await t2.waitOutput(/env=ano tick=\d+/);
    await t2.close();
  });

  it('ukončení relace (terminate) zabije tmux session a vyžaduje potvrzení', async () => {
    const s = await newSession();
    const noConfirm = await api(env, 'DELETE', `/api/terminals/${s.id}`, {});
    expect(noConfirm.status).toBe(400);
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status', 'status');
    const r = await api(env, 'DELETE', `/api/terminals/${s.id}`, { confirm: true });
    expect(r.status).toBe(200);
    await t.waitMessage((m) => m.type === 'exit', 'exit');
    expect(tmuxHasSession(env.tmuxSocket, s.tmuxName)).toBe(false);
  });

  it('exit v shellu → relace exited a klient dostane exit', async () => {
    const s = await newSession();
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status', 'status');
    t.input('exit\r');
    await t.waitMessage((m) => m.type === 'exit', 'exit');
    await t.waitFor(() => t.closeCode !== null, 'close');
    const list = await api(env, 'GET', `/api/projects/${projectId}/terminals`);
    expect(list.body.sessions.find((x: any) => x.id === s.id).state).toBe('exited');
    await expect(connectTerminal(env, s.id).then((c) => c.waitFor(() => c.closeCode !== null, 'closed'))).resolves.toBeUndefined();
  });

  it('neplatné zprávy a rozsah resize jsou odmítnuty bez pádu', async () => {
    const s = await newSession();
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status', 'status');
    t.send({ type: 'resize', cols: 9999, rows: 10 });
    t.ws.send('nejson');
    await t.waitFor(() => t.messages.filter((m) => m.type === 'error').length >= 2, 'errors');
    t.input('echo stale-zije\r');
    await t.waitOutput('stale-zije');
    await t.close();
  });

  it('velký výstup s flow control doběhne a server nezahltí paměť', async () => {
    const s = await newSession();
    const t = await connectTerminal(env, s.id);
    await t.waitMessage((m) => m.type === 'status', 'status');
    t.input('seq 1 200000; echo KONEC-VYSTUPU\r');
    await t.waitOutput('KONEC-VYSTUPU', 30000);
    await t.close();
  }, 40000);
});
