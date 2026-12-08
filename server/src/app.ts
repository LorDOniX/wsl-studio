import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ZodError } from 'zod';
import type { RuntimeConfig } from './config.js';
import { ApiError } from './errors.js';
import { log, onLog } from './log.js';
import { createOriginPolicy, type OriginPolicy } from './security/origin-policy.js';
import { AuthService, cookieName, issueBootstrapToken, parseCookies } from './security/auth.js';
import { securityHeaders } from './security/headers.js';
import { ProjectService } from './services/project-service.js';
import { TerminalManager } from './services/terminal-manager.js';
import { Tmux, sanitizedEnv } from './services/tmux.js';
import { HealthService } from './services/health-service.js';
import { loadPty } from './services/pty-loader.js';
import { EventsHub } from './websocket/events-hub.js';
import { attachUpgradeHandler } from './websocket/upgrade.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerTerminalRoutes } from './routes/terminals.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerFileRoutes } from './routes/files.js';
import { IgnoreRules } from './services/ignore.js';
import { SearchService } from './services/search-service.js';
import { WatcherService } from './services/watcher-service.js';
import { RunManager } from './services/run-manager.js';
import { registerRunRoutes } from './routes/runs.js';
import { OutputLog } from './services/output-log.js';
import { GitService } from './services/git-service.js';
import { registerGitRoutes } from './routes/git.js';
import { AgentManager } from './services/agent-manager.js';
import { registerAgentRoutes } from './routes/agents.js';
import { registerProblemRoutes } from './routes/problems.js';
import { registerDockerRoutes } from './routes/docker.js';
import { DockerService } from './services/docker-service.js';
import { TscService } from './services/tsc-service.js';
import { Trash } from './services/trash.js';

export const SERVER_VERSION = '0.1.0';

declare module 'fastify' {
  interface FastifyRequest {
    sessionHash: string | null;
  }
}

export interface AppContext {
  config: RuntimeConfig;
  policy: OriginPolicy;
  auth: AuthService;
  cookie: string;
  projects: ProjectService;
  terminals: TerminalManager;
  events: EventsHub;
  health: HealthService;
  ignore: IgnoreRules;
  search: SearchService;
  watcher: WatcherService;
  runs: RunManager;
  output: OutputLog;
  git: GitService;
  agents: AgentManager;
  tsc: TscService;
  docker: DockerService;
}

export interface App {
  fastify: FastifyInstance;
  ctx: AppContext;
  /** Spustí server; vrací skutečný port (u port 0 v testech). */
  listen(): Promise<number>;
  /** Ukončí HTTP a odpojí klienty. tmux relace NEUKONČUJE. */
  close(): Promise<void>;
  /** Vystaví nový bootstrap token a vrátí přihlašovací URL. */
  issueLoginUrl(): Promise<string>;
}

const PUBLIC_API = new Set(['/api/session', '/api/auth/bootstrap']);
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function createApp(config: RuntimeConfig): Promise<App> {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('WSL Studio se nesmí spouštět jako root. Spusť ho jako běžný uživatel.');
  }
  await loadPty();

  const policy = createOriginPolicy(config.publicPorts);
  const auth = new AuthService(config.stateDir);
  await auth.init();
  const projects = new ProjectService(config.stateDir, config.projectRoots);
  await projects.init();
  const tmux = new Tmux(config.tmuxSocket, config.stateDir, sanitizedEnv());
  const terminals = new TerminalManager(tmux, projects, {
    stateDir: config.stateDir,
    shell: config.shell,
    limits: config.file.limits,
  });
  const ignore = new IgnoreRules(config.file.files.hide, config.file.files.exclude);
  const search = new SearchService(ignore);
  const watcher = new WatcherService(ignore);
  const output = new OutputLog();
  const trash = new Trash(config.stateDir);
  void trash.prune();
  const git = new GitService(projects, output, trash);
  // Watcher běží jen pro projekty, které nějaké okno odebírá (ref-count).
  const events = new EventsHub({
    onSubscribe: (projectId, reply) => {
      git.acquire(projectId);
      void projects
        .resolveRoot(projectId)
        .then((root) => watcher.acquire(projectId, root))
        .then(() => {
          reply({ type: 'watch-status', projectId, ...watcher.statusOf(projectId) });
          reply({ type: 'subscribed', projectId, watching: true });
        })
        .catch((err) => {
          log.warn('watcher', `Projekt ${projectId} nelze sledovat: ${(err as Error).message}`);
          reply({ type: 'subscribed', projectId, watching: false });
        });
    },
    onUnsubscribe: (projectId) => {
      watcher.release(projectId);
      git.release(projectId);
    },
  });
  watcher.on('changes', (projectId: string, changes) => {
    events.broadcastProject(projectId, { type: 'fs', projectId, changes });
    void projects
      .resolveRoot(projectId)
      .then((root) => search.invalidate(root))
      .catch(() => undefined);
  });
  watcher.on('resync', (projectId: string) => events.broadcastProject(projectId, { type: 'fs-resync', projectId }));
  watcher.on('status', (projectId: string, st) => events.broadcastProject(projectId, { type: 'watch-status', projectId, ...st }));
  const health = new HealthService(SERVER_VERSION, {
    maxSessionsPerProject: config.file.limits.maxSessionsPerProject,
    maxSessionsTotal: config.file.limits.maxSessionsTotal,
  });
  const cookie = cookieName(config.port);
  const runs = new RunManager(tmux, terminals, projects, {
    stateDir: config.stateDir,
    shell: config.shell,
    reservedPorts: [...new Set([config.port, ...config.publicPorts])],
    output,
  });
  const agents = new AgentManager(terminals, projects, output, { shell: config.shell, profiles: config.file.agentProfiles });
  const tsc = new TscService(projects, output);
  const docker = new DockerService(config.file.docker.command);
  const ctx: AppContext = {
    config,
    policy,
    auth,
    cookie,
    projects,
    terminals,
    events,
    health,
    ignore,
    search,
    watcher,
    runs,
    output,
    git,
    agents,
    tsc,
    docker,
  };

  terminals.on('session', (session) => events.broadcast({ type: 'session', session }));
  terminals.on('removed', ({ sessionId, projectId }) => events.broadcast({ type: 'session-removed', sessionId, projectId }));
  await terminals.init();
  await agents.init();
  runs.on('run', (run) => events.broadcast({ type: 'run', run }));
  runs.on('removed', ({ runId, projectId }) => events.broadcast({ type: 'run-removed', runId, projectId }));
  runs.on('configs', (projectId: string, configs) => events.broadcastProject(projectId, { type: 'run-configs', projectId, configs }));
  output.on('output', (entry) => events.broadcastProject(entry.projectId, { type: 'output', entry }));
  git.on('changed', (projectId: string) => events.broadcastProject(projectId, { type: 'git-changed', projectId }));
  tsc.on('run', (projectId: string, run) => events.broadcastProject(projectId, { type: 'tsc', projectId, run }));
  // Log backendu do panelu Výstup (všem oknům). Ochrana proti zacyklení, kdyby odeslání samo logovalo.
  let inLog = false;
  const offLog = onLog((entry) => {
    if (inLog || entry.level === 'debug') return;
    inLog = true;
    try {
      events.broadcast({ type: 'backend-log', entry });
    } finally {
      inLog = false;
    }
  });
  await runs.init();

  const fastify = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024,
    trustProxy: false,
  });
  fastify.decorateRequest('sessionHash', null);

  // Prázdné tělo u application/json (např. DELETE) nemá shodit požadavek.
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new ApiError(400, 'BAD_REQUEST', 'Neplatný JSON.'), undefined);
    }
  });

  const headers = securityHeaders(['http://localhost:*', 'http://127.0.0.1:*']);

  fastify.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    for (const [k, v] of Object.entries(headers)) reply.header(k, v);
    reply.header('cache-control', 'no-store');

    const host = req.headers.host;
    if (!policy.isHostAllowed(host)) {
      log.warn('security', `Odmítnut nepovolený Host: ${String(host).slice(0, 100)}`);
      throw new ApiError(403, 'HOST_NOT_ALLOWED', 'Nepovolený Host.');
    }
    const url = req.url;
    const isApi = url.startsWith('/api/');
    // Kanonický host localhost (cookie jsou host-only) – jen pro navigaci, ne pro API.
    if (!isApi && req.method === 'GET') {
      const canonical = policy.canonicalHost(host);
      if (canonical) return reply.redirect(`http://${canonical}${url}`, 308);
    }
    if (!isApi) return;

    const site = req.headers['sec-fetch-site'];
    if (!policy.isFetchSiteAllowed(typeof site === 'string' ? site : undefined)) {
      throw new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'Požadavek z cizího originu.');
    }
    if (MUTATING.has(req.method)) {
      if (!policy.isOriginAllowed(req.headers.origin)) {
        log.warn('security', `Odmítnut mutační požadavek s Origin ${String(req.headers.origin).slice(0, 100)}`);
        throw new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'Nepovolený Origin.');
      }
      if (req.headers['x-wsl-studio'] !== '1') {
        throw new ApiError(403, 'FORBIDDEN', 'Chybí hlavička X-WSL-Studio.');
      }
      const ct = req.headers['content-type'];
      if (ct !== undefined && !/^application\/json\b/i.test(ct)) {
        throw new ApiError(415, 'BAD_REQUEST', 'Podporován je jen application/json.');
      }
    }
    req.sessionHash = auth.validateSession(parseCookies(req.headers.cookie)[cookie]);
    const path = url.split('?')[0]!;
    if (!PUBLIC_API.has(path) && !req.sessionHash) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Nepřihlášeno.');
    }
  });

  fastify.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: { code: 'BAD_REQUEST', message: 'Neplatný vstup.', details: err.issues.map((i) => ({ path: i.path, message: i.message })) },
      });
    }
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.statusCode && e.statusCode < 500) {
      const code = e.statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST';
      return reply.status(e.statusCode).send({ error: { code, message: e.message ?? 'Chybný požadavek.' } });
    }
    log.error('http', `${req.method} ${req.url.split('?')[0]} → ${e.message ?? String(err)}`);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Interní chyba serveru.' } });
  });

  fastify.get('/healthz', async () => ({ ok: true }));
  registerAuthRoutes(fastify, ctx);
  registerSystemRoutes(fastify, ctx);
  registerProjectRoutes(fastify, ctx);
  registerTerminalRoutes(fastify, ctx);
  registerFileRoutes(fastify, ctx);
  registerRunRoutes(fastify, ctx);
  registerGitRoutes(fastify, ctx);
  registerAgentRoutes(fastify, ctx);
  registerProblemRoutes(fastify, ctx);
  registerDockerRoutes(fastify, ctx);

  const staticDir = config.staticDir;
  if (staticDir && existsSync(join(staticDir, 'index.html'))) {
    await fastify.register(fastifyStatic, { root: staticDir, prefix: '/', index: ['index.html'], wildcard: false });
    fastify.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/ws/')) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Nenalezeno.' } });
    });
  } else {
    fastify.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Nenalezeno.' } }));
  }

  attachUpgradeHandler(fastify.server, {
    policy,
    auth,
    cookieName: cookie,
    onTerminal: (id, ws, cols, rows) => terminals.attach(id, ws, cols, rows),
    onEvents: (ws) => events.add(ws),
  });

  return {
    fastify,
    ctx,
    async listen() {
      await fastify.listen({ host: config.host, port: config.port });
      return (fastify.server.address() as AddressInfo).port;
    },
    async close() {
      offLog();
      tsc.closeAll();
      events.closeAll();
      runs.close();
      await runs.flush();
      await watcher.closeAll();
      await git.closeAll();
      await terminals.shutdown();
      await fastify.close();
    },
    issueLoginUrl: () => issueBootstrapToken(config.stateDir, config.publicPort),
  };
}
