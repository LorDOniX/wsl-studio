import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { descendantsOf, isSameAlive, parseProcStat, processTree, signalProcesses, type ProcInfo } from '../../server/src/services/process-tree.js';
import { cspSourceMatches, frameVerdict } from '../../server/src/services/net-probe.js';
import { detectUrl, readProjectScripts, runCommand } from '../../server/src/services/scripts.js';
import { CreateRunConfigRequest, StartRunRequest, BridgeMessage } from '@wsls/shared';

describe('process-tree', () => {
  it('parsuje /proc/<pid>/stat i s mezerami a závorkami v názvu', () => {
    const line = '1234 (node (vite) x) S 1200 1234 1234 34816 1234 4194304 1 2 3 4 5 6 7 8 20 0 11 0 987654 1000 200';
    expect(parseProcStat(line)).toEqual({ pid: 1234, ppid: 1200, startTime: 987654, comm: 'node (vite) x', state: 'S' });
    expect(parseProcStat('nesmysl')).toBeNull();
  });

  it('najde všechny potomky, ne sourozence', () => {
    const p = (pid: number, ppid: number): ProcInfo => ({ pid, ppid, startTime: pid, comm: 'x', state: 'S' });
    const procs = [p(1, 0), p(10, 1), p(11, 10), p(12, 11), p(13, 10), p(20, 1), p(21, 20)];
    expect(descendantsOf(10, procs).map((x) => x.pid).sort()).toEqual([10, 11, 12, 13]);
    expect(descendantsOf(99, procs)).toEqual([]);
  });

  it('skutečný strom: signál dostanou jen jeho procesy', async () => {
    const tree = spawn('sh', ['-c', 'sleep 300 & sleep 300 & wait'], { stdio: 'ignore' });
    const other = spawn('sleep', ['300'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const list = await processTree(tree.pid!);
      expect(list.map((x) => x.pid)).toContain(tree.pid);
      expect(list.length).toBe(3);
      expect(list.some((x) => x.pid === other.pid)).toBe(false);
      expect(await signalProcesses(list, 'SIGKILL')).toBe(3);
      await new Promise((r) => setTimeout(r, 200));
      for (const x of list) expect(await isSameAlive(x)).toBe(false);
      const otherInfo = (await processTree(other.pid!))[0]!;
      expect(await isSameAlive(otherInfo)).toBe(true);
    } finally {
      tree.kill('SIGKILL');
      other.kill('SIGKILL');
    }
  });

  it('recyklované PID (jiný čas startu) se nezabije', async () => {
    const other = spawn('sleep', ['300'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const real = (await processTree(other.pid!))[0]!;
      expect(await signalProcesses([{ ...real, startTime: real.startTime - 1 }], 'SIGKILL')).toBe(0);
      expect(await isSameAlive(real)).toBe(true);
    } finally {
      other.kill('SIGKILL');
    }
  });
});

describe('detekce URL a příkaz skriptu', () => {
  it('Vite výstup s ANSI barvami', () => {
    const out = '\x1b[32m  VITE v8.4.1\x1b[39m  ready in 120 ms\n\n  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5174\x1b[22m/\x1b[39m\n  ➜  Network: use --host to expose';
    expect(detectUrl(out)).toEqual({ url: 'http://localhost:5174/', port: 5174 });
  });
  it('Local má přednost; síťové adresy se ignorují; 0.0.0.0 → localhost', () => {
    expect(detectUrl('Network: http://192.168.1.5:3000/\nhttp://127.0.0.1:9000/x\n- Local: http://0.0.0.0:3000')).toEqual({
      url: 'http://localhost:3000/',
      port: 3000,
    });
    expect(detectUrl('listening on http://192.168.0.2:80')).toBeNull();
  });
  it('argumenty jdou za -- a bez shellové interpretace', () => {
    expect(runCommand('/bin/bash', 'npm', 'dev', ['--port', '5174', '$(rm -rf ~)'])).toEqual([
      '/bin/bash',
      '-lic',
      'exec "$0" "$@"',
      'npm',
      'run',
      'dev',
      '--',
      '--port',
      '5174',
      '$(rm -rf ~)',
    ]);
    expect(runCommand('/usr/bin/fish', 'pnpm', 'dev', [])).toEqual(['/bin/bash', '-lic', 'exec "$0" "$@"', 'pnpm', 'run', 'dev']);
  });
  it('package.json: skripty, správce balíčků, chyby', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wsls-scripts-'));
    try {
      expect(await readProjectScripts(dir)).toMatchObject({ hasPackageJson: false, scripts: [], packageManager: 'npm' });
      await writeFile(join(dir, 'package.json'), '{"scripts":{"dev":"vite","bad":1},"packageManager":"pnpm@9.0.0"}');
      expect(await readProjectScripts(dir)).toMatchObject({
        hasPackageJson: true,
        error: null,
        packageManager: 'pnpm',
        packageManagerSource: 'packageManager-field',
        scripts: [{ name: 'dev', command: 'vite' }],
      });
      await writeFile(join(dir, 'yarn.lock'), '');
      expect((await readProjectScripts(dir)).packageManager).toBe('yarn');
      await writeFile(join(dir, 'package.json'), '{nevalidní');
      expect((await readProjectScripts(dir)).error).toMatch(/package.json nelze načíst/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('vkládání náhledu (X-Frame-Options, frame-ancestors)', () => {
  const ide = ['http://localhost:4170', 'http://127.0.0.1:4170'];
  const prev = 'http://localhost:5174';
  it('bez hlaviček lze vložit', () => {
    expect(frameVerdict({}, ide, prev).frameable).toBe(true);
  });
  it('X-Frame-Options DENY / SAMEORIGIN blokuje', () => {
    expect(frameVerdict({ 'x-frame-options': 'DENY' }, ide, prev)).toMatchObject({ frameable: false });
    expect(frameVerdict({ 'x-frame-options': 'sameorigin' }, ide, prev)).toMatchObject({ frameable: false });
  });
  it('frame-ancestors má přednost a vyhodnotí se proti originu IDE', () => {
    expect(frameVerdict({ 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" }, ide, prev).frameable).toBe(false);
    expect(frameVerdict({ 'content-security-policy': "frame-ancestors 'self'" }, ide, prev).frameable).toBe(false);
    expect(frameVerdict({ 'content-security-policy': 'frame-ancestors http://localhost:*', 'x-frame-options': 'DENY' }, ide, prev).frameable).toBe(true);
    expect(frameVerdict({ 'content-security-policy': 'frame-ancestors https://example.com' }, ide, prev).frameable).toBe(false);
  });
  it('shoda zdrojových výrazů CSP', () => {
    const o = new URL('http://localhost:4170');
    expect(cspSourceMatches('*', o)).toBe(true);
    expect(cspSourceMatches('http:', o)).toBe(true);
    expect(cspSourceMatches('https:', o)).toBe(false);
    expect(cspSourceMatches('localhost:4170', o)).toBe(true);
    expect(cspSourceMatches('http://localhost:4171', o)).toBe(false);
    expect(cspSourceMatches('http://localhost', o)).toBe(false);
    expect(cspSourceMatches('*.example.com', o)).toBe(false);
  });
});

describe('protokol úloh a bridge', () => {
  it('validace konfigurace', () => {
    expect(CreateRunConfigRequest.parse({ name: 'dev', script: 'dev' })).toMatchObject({ args: [], previewPort: null, previewPath: '/' });
    expect(() => CreateRunConfigRequest.parse({ name: 'dev', script: 'dev', previewPort: 80 })).toThrow();
    expect(() => CreateRunConfigRequest.parse({ name: 'dev', script: 'dev', previewPath: 'bez-lomitka' })).toThrow();
    expect(() => CreateRunConfigRequest.parse({ name: 'dev', script: 'dev', args: ['a\nb'] })).toThrow();
    expect(() => StartRunRequest.parse({})).toThrow();
    expect(() => StartRunRequest.parse({ configId: 'abcdef', script: 'dev' })).toThrow();
  });
  it('bridge zprávy: jen známé typy a rozumné hodnoty', () => {
    expect(BridgeMessage.safeParse({ source: 'wsl-studio-bridge', v: 1, type: 'stats', fps: 60, triangles: 1000, drawCalls: 3 }).success).toBe(true);
    expect(BridgeMessage.safeParse({ source: 'wsl-studio-bridge', v: 1, type: 'stats', fps: Infinity }).success).toBe(false);
    expect(BridgeMessage.safeParse({ source: 'jiny', v: 1, type: 'hello', capabilities: [] }).success).toBe(false);
    expect(BridgeMessage.safeParse({ source: 'wsl-studio-bridge', v: 1, type: 'eval', code: 'x' }).success).toBe(false);
  });
});
