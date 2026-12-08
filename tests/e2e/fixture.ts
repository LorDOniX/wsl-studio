import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      if (!a || typeof a === 'string') return rej(new Error('port'));
      s.close(() => res(a.port));
    });
  });
}

export interface E2EServer {
  dir: string;
  projectsRoot: string;
  port: number;
  base: string;
  loginUrl: string;
  tmuxSocket: string;
  proc: ChildProcess;
  output: () => string;
  newLoginUrl(): Promise<string>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

const root = resolve(import.meta.dirname, '../..');

/** Spustí produkční server s dočasnou konfigurací a vlastním tmux socketem. */
export async function startServer(opts: { config?: Record<string, unknown> } = {}): Promise<E2EServer> {
  const dir = await mkdtemp(join(tmpdir(), 'wsls-e2e-'));
  const projectsRoot = join(dir, 'projects');
  await mkdir(join(projectsRoot, 'e2e-projekt'), { recursive: true });
  await mkdir(join(dir, 'config'), { recursive: true });
  await writeFile(
    join(dir, 'config', 'config.json'),
    JSON.stringify({ schemaVersion: 1, projectRoots: [projectsRoot], shell: '/bin/bash', ...opts.config }),
  );
  const port = await freePort();
  const tmuxSocket = `wsls-e2e-${process.pid}`;
  // prostředí se skládá při každém spuštění – restart() převezme změny process.env (např. GIT_CONFIG_GLOBAL z testu)
  const env = () => ({
    ...process.env,
    WSL_STUDIO_PORT: String(port),
    WSL_STUDIO_CONFIG_DIR: join(dir, 'config'),
    WSL_STUDIO_STATE_DIR: join(dir, 'state'),
    WSL_STUDIO_TMUX_SOCKET: tmuxSocket,
  });

  let out = '';
  const launch = () =>
    new Promise<{ proc: ChildProcess; url: string }>((res, rej) => {
      const proc = spawn(process.execPath, ['server/dist/index.js'], { cwd: root, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      const onData = (d: Buffer) => {
        out += d.toString();
        const m = /(http:\/\/localhost:\d+\/#token=[A-Za-z0-9_-]+)/.exec(out.slice(-4000));
        if (m) res({ proc, url: m[1]! });
      };
      proc.stdout!.on('data', onData);
      proc.stderr!.on('data', (d) => (out += d.toString()));
      proc.on('exit', (code) => rej(new Error(`server exited ${code}\n${out}`)));
      setTimeout(() => rej(new Error(`server start timeout\n${out}`)), 15000);
    });

  let { proc, url } = await launch();
  const srv: E2EServer = {
    dir,
    projectsRoot,
    port,
    base: `http://localhost:${port}`,
    loginUrl: url,
    tmuxSocket,
    proc,
    output: () => out,
    async newLoginUrl() {
      const r = execFileSync(process.execPath, ['scripts/token.mjs'], { cwd: root, env: env(), encoding: 'utf8' });
      return /(http:\/\/localhost:\d+\/#token=[A-Za-z0-9_-]+)/.exec(r)![1]!;
    },
    async restart() {
      const exited = new Promise((r) => srv.proc.once('exit', r));
      srv.proc.kill('SIGTERM');
      await exited;
      out = '';
      ({ proc, url } = await launch());
      srv.proc = proc;
      srv.loginUrl = url;
    },
    async stop() {
      if (srv.proc.exitCode === null) {
        const exited = new Promise((r) => srv.proc.once('exit', r));
        srv.proc.kill('SIGTERM');
        await exited;
      }
      try {
        execFileSync('tmux', ['-L', tmuxSocket, 'kill-server'], { stdio: 'ignore' });
      } catch {
        /* neběžel */
      }
      await rm(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid!()}`, tmuxSocket), { force: true });
      await rm(dir, { recursive: true, force: true });
    },
  };
  return srv;
}
