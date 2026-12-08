import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { loadConfig } from '../../server/src/config.js';
import { createApp, type App } from '../../server/src/app.js';
import { setQuiet } from '../../server/src/log.js';

setQuiet(true);

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') return reject(new Error('no port'));
      s.close(() => resolve(addr.port));
    });
  });
}

export interface TestEnv {
  dir: string;
  projectsRoot: string;
  stateDir: string;
  configDir: string;
  tmuxSocket: string;
  port: number;
  app: App;
  origin: string;
  cookie: string;
  restart(): Promise<void>;
  cleanup(): Promise<void>;
}

export async function startTestServer(opts: { login?: boolean; config?: Record<string, unknown> } = {}): Promise<TestEnv> {
  const dir = await mkdtemp(join(tmpdir(), 'wsls-test-'));
  const projectsRoot = join(dir, 'projects');
  const stateDir = join(dir, 'state');
  const configDir = join(dir, 'config');
  await mkdir(projectsRoot, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({ schemaVersion: 1, projectRoots: [projectsRoot], shell: '/bin/bash', ...opts.config }),
  );
  const tmuxSocket = `wsls-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const port = await freePort();

  const make = async () => {
    const config = await loadConfig({ port, configDir, stateDir, tmuxSocket, publicPorts: [port], publicPort: port });
    const app = await createApp(config);
    await app.listen();
    return app;
  };

  const env: TestEnv = {
    dir,
    projectsRoot,
    stateDir,
    configDir,
    tmuxSocket,
    port,
    app: await make(),
    origin: `http://localhost:${port}`,
    cookie: '',
    async restart() {
      await env.app.close();
      env.app = await make();
    },
    async cleanup() {
      await env.app.close().catch(() => undefined);
      try {
        execFileSync('tmux', ['-L', tmuxSocket, 'kill-server'], { stdio: 'ignore' });
      } catch {
        /* server neběžel */
      }
      await rm(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid!()}`, tmuxSocket), { force: true });
      await rm(dir, { recursive: true, force: true });
    },
  };
  if (opts.login !== false) env.cookie = await login(env);
  return env;
}

export interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: any;
}

export function http(
  env: Pick<TestEnv, 'port'>,
  method: string,
  path: string,
  o: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: `localhost:${env.port}`, ...o.headers };
    if (data !== undefined) {
      headers['content-type'] ??= 'application/json';
      // Node nepoužívá chunked encoding pro DELETE – délku je nutné uvést.
      headers['content-length'] = String(Buffer.byteLength(data));
    }
    const req = request({ host: '127.0.0.1', port: env.port, method, path, headers }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        let body: any = buf;
        try {
          body = buf ? JSON.parse(buf) : undefined;
        } catch {
          /* text */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

/** Požadavek tak, jak ho pošle přihlášené IDE (správný Origin, hlavička, cookie). */
export function api(env: TestEnv, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { cookie: env.cookie, 'sec-fetch-site': 'same-origin' };
  if (method !== 'GET') {
    headers.origin = env.origin;
    headers['x-wsl-studio'] = '1';
    headers['content-type'] = 'application/json';
  }
  Object.assign(headers, extra);
  return http(env, method, path, { headers, body: method === 'GET' ? undefined : (body ?? {}) });
}

export async function login(env: TestEnv): Promise<string> {
  const url = await env.app.issueLoginUrl();
  const token = url.split('#token=')[1]!;
  const res = await http(env, 'POST', '/api/auth/bootstrap', {
    headers: { origin: env.origin, 'x-wsl-studio': '1' },
    body: { token },
  });
  if (res.status !== 200) throw new Error(`login failed ${res.status} ${JSON.stringify(res.body)}`);
  const setCookie = res.headers['set-cookie']?.[0] ?? '';
  return setCookie.split(';')[0]!;
}

export async function createProject(env: TestEnv, name = 'demo'): Promise<string> {
  await mkdir(join(env.projectsRoot, name), { recursive: true });
  const res = await api(env, 'POST', '/api/projects', { rootIndex: 0, path: name });
  if (res.status !== 201) throw new Error(`create project ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.project.id as string;
}

/** Terminálové WS spojení s pohodlným čekáním na výstup. */
export class TermClient {
  output = '';
  messages: any[] = [];
  closeCode: number | null = null;
  private waiters: (() => void)[] = [];
  private received = 0;

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = data as Buffer;
        this.output += buf.toString('utf8');
        this.received += buf.length;
        if (this.received > 32 * 1024) {
          ws.send(JSON.stringify({ type: 'ack', bytes: this.received }));
          this.received = 0;
        }
      } else this.messages.push(JSON.parse(data.toString()));
      this.waiters.forEach((w) => w());
    });
    ws.on('close', (code) => {
      this.closeCode = code;
      this.waiters.forEach((w) => w());
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  input(data: string) {
    this.send({ type: 'input', data });
  }

  async waitFor(pred: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
    if (pred()) return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error(`timeout: ${label}\n--- output ---\n${this.output.slice(-2000)}\n--- messages ---\n${JSON.stringify(this.messages)}`));
      }, timeoutMs);
      const check = () => {
        if (pred()) {
          clearTimeout(t);
          this.waiters = this.waiters.filter((w) => w !== check);
          resolve();
        }
      };
      this.waiters.push(check);
    });
  }

  waitOutput(re: RegExp | string, timeoutMs?: number) {
    return this.waitFor(
      () => (typeof re === 'string' ? this.output.includes(re) : re.test(this.output)),
      `output ${re}`,
      timeoutMs,
    );
  }

  waitMessage(pred: (m: any) => boolean, label: string) {
    return this.waitFor(() => this.messages.some(pred), label);
  }

  close() {
    this.ws.close();
    return this.waitFor(() => this.closeCode !== null, 'close');
  }
}

export async function ticket(env: TestEnv, target: string): Promise<string> {
  const res = await api(env, 'POST', '/api/ws-ticket', { target });
  if (res.status !== 200) throw new Error(`ticket ${res.status}`);
  return res.body.ticket;
}

export async function connectTerminal(env: TestEnv, sessionId: string, cols = 100, rows = 30): Promise<TermClient> {
  const t = await ticket(env, `terminal:${sessionId}`);
  const ws = new WebSocket(`ws://127.0.0.1:${env.port}/ws/terminal/${sessionId}?ticket=${t}&cols=${cols}&rows=${rows}`, {
    headers: { origin: env.origin, cookie: env.cookie, host: `localhost:${env.port}` },
  });
  const client = new TermClient(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`WS ${res.statusCode}`)));
  });
  return client;
}

/** Pokus o WS upgrade s libovolnými hlavičkami – vrací HTTP status (101 = povoleno). */
export function rawUpgrade(env: Pick<TestEnv, 'port'>, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: env.port,
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

export function tmuxHasSession(socket: string, name: string): boolean {
  try {
    execFileSync('tmux', ['-L', socket, 'has-session', '-t', `=${name}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
