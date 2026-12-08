import { spawn } from 'node:child_process';
import type { DockerContainer, DockerContainerDetail, DockerOverview, DockerPort } from '@wsls/shared';
import { ApiError } from '../errors.js';
import { log, redact } from '../log.js';
import { sanitizedEnv } from './tmux.js';

/*
 * Panel Docker: přehled běžících kontejnerů, detail a zastavení přes `docker` CLI (bez shellu, argumenty jako pole).
 * Jen čtení + `docker stop` s potvrzením; žádný obecný exec. Příkaz je z konfigurace (`docker.command`).
 */

const TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 45_000;
const MAX_OUTPUT = 8 * 1024 * 1024;
const CACHE_MS = 1000;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
  timedOut: boolean;
}

function run(command: string, args: string[], timeoutMs = TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env: sanitizedEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return resolve({ code: null, stdout: '', stderr: '', missing: true, timedOut: false });
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on('data', (d: string) => (stderr = (stderr + d).slice(-8000)));
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: e.message, missing: e.code === 'ENOENT', timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, missing: false, timedOut });
    });
  });
}

/** Chyba `docker` → stav panelu se srozumitelnou hláškou. */
export function classifyDockerError(r: Pick<RunResult, 'stderr' | 'missing' | 'timedOut'>): { state: DockerOverview['state']; message: string } {
  const err = r.stderr.trim();
  if (r.missing) return { state: 'missing', message: 'Docker CLI není nainstalované (příkaz docker nenalezen).' };
  if (/could not be found in this WSL 2 distro|activate the WSL integration/i.test(err)) {
    return { state: 'missing', message: 'Docker Desktop nemá zapnutou integraci pro tuto WSL distribuci (Settings → Resources → WSL integration).' };
  }
  if (/permission denied.*docker(\.sock|_engine)|connect: permission denied/i.test(err)) {
    return {
      state: 'permission',
      message: 'Chybí práva k docker socketu – přidej se do skupiny docker (sudo usermod -aG docker $USER) a přihlas se znovu do WSL.',
    };
  }
  if (/Cannot connect to the Docker daemon|Is the docker daemon running|error during connect|daemon is not running|connection refused/i.test(err)) {
    return { state: 'down', message: 'Docker neběží – spusť Docker Desktop (nebo službu docker).' };
  }
  if (r.timedOut) return { state: 'error', message: 'Docker neodpověděl do 10 s.' };
  return { state: 'error', message: redact(err.split('\n').slice(-3).join('\n')) || 'docker skončil chybou.' };
}

/**
 * Sloupec Ports z `docker ps` („0.0.0.0:9013->80/tcp, [::]:9013->80/tcp, 5432/tcp“) → porty.
 * IPv4 a IPv6 varianta stejného mapování se sloučí; rozsahy se rozbalí (max. 32).
 */
export function parsePsPorts(text: string): DockerPort[] {
  const out: DockerPort[] = [];
  const seen = new Set<string>();
  const push = (p: DockerPort) => {
    const key = `${p.hostPort}:${p.containerPort}/${p.protocol}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const raw of text.split(',')) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(?:(\[[^\]]*\]|[^:]*):(\d+)(?:-(\d+))?->)?(\d+)(?:-(\d+))?\/(\w+)$/.exec(part);
    if (!m) continue;
    const hostIp = m[1] ? m[1].replace(/^\[|\]$/g, '') : null;
    const hostFrom = m[2] ? Number(m[2]) : null;
    const cFrom = Number(m[4]);
    const cTo = m[5] ? Number(m[5]) : cFrom;
    const count = Math.min(cTo - cFrom + 1, 32);
    for (let i = 0; i < count; i++) {
      push({ hostIp, hostPort: hostFrom === null ? null : hostFrom + i, containerPort: cFrom + i, protocol: m[6]! });
    }
  }
  return out.sort((a, b) => (a.hostPort === null ? 1 : 0) - (b.hostPort === null ? 1 : 0) || a.containerPort - b.containerPort);
}

function labelMap(text: string): Map<string, string> {
  // `docker ps` vrací štítky jako „k=v,k2=v2“; hodnoty můžou obsahovat čárky – bereme jen známé klíče compose
  const map = new Map<string, string>();
  for (const key of ['com.docker.compose.project', 'com.docker.compose.service']) {
    const m = new RegExp(`(?:^|,)${key.replace(/\./g, '\\.')}=([^,]*)`).exec(text);
    if (m) map.set(key, m[1]!);
  }
  return map;
}

/** Řádek `docker ps --format '{{json .}}'` → kontejner. */
export function parsePsLine(line: string): DockerContainer | null {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const str = (k: string) => (typeof j[k] === 'string' ? (j[k] as string) : '');
  if (!str('ID')) return null;
  const labels = labelMap(str('Labels'));
  const project = labels.get('com.docker.compose.project');
  return {
    id: str('ID'),
    name: str('Names').split(',')[0] ?? '',
    image: str('Image'),
    state: str('State') || 'running',
    status: str('Status'),
    ports: parsePsPorts(str('Ports')),
    createdAt: str('CreatedAt'),
    compose: project ? { project, service: labels.get('com.docker.compose.service') ?? '' } : null,
  };
}

const quoteArg = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

/** `docker inspect` (jeden kontejner) → detail pro panel; hodnoty proměnných prostředí se neposílají. */
export function mapInspect(j: Record<string, any>): DockerContainerDetail {
  const cfg = j.Config ?? {};
  const st = j.State ?? {};
  const host = j.HostConfig ?? {};
  const labels: Record<string, string> = cfg.Labels ?? {};
  const ports: DockerPort[] = [];
  for (const [key, binds] of Object.entries((j.NetworkSettings?.Ports ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[] | null>)) {
    const [port, protocol = 'tcp'] = key.split('/');
    const containerPort = Number(port);
    if (!Number.isFinite(containerPort)) continue;
    const seen = new Set<number>();
    if (!binds?.length) ports.push({ hostPort: null, hostIp: null, containerPort, protocol });
    for (const b of binds ?? []) {
      const hp = Number(b.HostPort);
      if (!Number.isFinite(hp) || seen.has(hp)) continue;
      seen.add(hp);
      ports.push({ hostPort: hp, hostIp: b.HostIp || null, containerPort, protocol });
    }
  }
  ports.sort((a, b) => (a.hostPort === null ? 1 : 0) - (b.hostPort === null ? 1 : 0) || a.containerPort - b.containerPort);
  const cmd = [...(Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint : []), ...(Array.isArray(cfg.Cmd) ? cfg.Cmd : [])].filter((x) => typeof x === 'string');
  const project = labels['com.docker.compose.project'];
  const nullIfZero = (t: unknown) => (typeof t === 'string' && !t.startsWith('0001-01-01') ? t : null);
  const policy = host.RestartPolicy?.Name;
  // Docker Desktop: bind mount má interní zdroj /run/desktop/mnt/…, skutečná cesta ve WSL je ve štítcích
  const desktopBinds = new Map<string, string>();
  for (const [k, v] of Object.entries(labels)) {
    const m = /^desktop\.docker\.io\/binds\/(\d+)\/Target$/.exec(k);
    const src = m && labels[`desktop.docker.io/binds/${m[1]}/Source`];
    if (src) desktopBinds.set(v, src);
  }
  return {
    id: String(j.Id ?? ''),
    name: String(j.Name ?? '').replace(/^\//, ''),
    image: String(cfg.Image ?? ''),
    imageId: String(j.Image ?? ''),
    created: String(j.Created ?? ''),
    state: {
      status: String(st.Status ?? ''),
      running: !!st.Running,
      paused: !!st.Paused,
      restarting: !!st.Restarting,
      startedAt: nullIfZero(st.StartedAt),
      finishedAt: nullIfZero(st.FinishedAt),
      exitCode: typeof st.ExitCode === 'number' ? st.ExitCode : null,
      health: typeof st.Health?.Status === 'string' ? st.Health.Status : null,
      restartCount: typeof j.RestartCount === 'number' ? j.RestartCount : 0,
    },
    command: redact(cmd.map(quoteArg).join(' ')).slice(0, 2000),
    workingDir: cfg.WorkingDir || null,
    user: cfg.User || null,
    restartPolicy:
      policy && policy !== 'no' ? `${policy}${host.RestartPolicy?.MaximumRetryCount ? ` (max ${host.RestartPolicy.MaximumRetryCount})` : ''}` : null,
    autoRemove: !!host.AutoRemove,
    ports,
    networks: Object.entries((j.NetworkSettings?.Networks ?? {}) as Record<string, { IPAddress?: string }>).map(([name, n]) => ({
      name,
      ip: n?.IPAddress || null,
    })),
    mounts: (Array.isArray(j.Mounts) ? j.Mounts : []).slice(0, 100).map((m: Record<string, unknown>) => ({
      type: String(m.Type ?? ''),
      source: String((m.Type === 'bind' && desktopBinds.get(String(m.Destination))) || m.Name || m.Source || ''),
      destination: String(m.Destination ?? ''),
      readOnly: m.RW === false,
    })),
    envNames: (Array.isArray(cfg.Env) ? cfg.Env : [])
      .filter((e: unknown): e is string => typeof e === 'string')
      .map((e: string) => e.split('=')[0]!)
      .slice(0, 300),
    compose: project
      ? {
          project,
          service: labels['com.docker.compose.service'] ?? '',
          workingDir: labels['com.docker.compose.project.working_dir'] ?? null,
          configFiles: (labels['com.docker.compose.project.config_files'] ?? '').split(',').filter(Boolean).slice(0, 20),
        }
      : null,
    devcontainer: labels['devcontainer.config_file'] ?? labels['devcontainer.local_folder'] ?? null,
    labels: Object.keys(labels).length,
  };
}

export class DockerService {
  private cache: { at: number; value: DockerOverview } | null = null;
  private inflight: Promise<DockerOverview> | null = null;

  constructor(private readonly command: string) {}

  /** Stav démona a běžící kontejnery (krátká cache – víc oken se dotazuje periodicky). */
  overview(force = false): Promise<DockerOverview> {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_MS) return Promise.resolve(this.cache.value);
    this.inflight ??= this.load().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async load(): Promise<DockerOverview> {
    const checkedAt = new Date().toISOString();
    const base = { serverVersion: null, platform: null, context: null, containers: [], checkedAt };
    const ver = await run(this.command, ['version', '--format', '{{json .}}']);
    let info: { Client?: { Context?: string }; Server?: { Version?: string; Platform?: { Name?: string } } | null } = {};
    try {
      info = JSON.parse(ver.stdout.trim().split('\n')[0] || '{}');
    } catch {
      /* chyba níže */
    }
    let value: DockerOverview;
    if (ver.code !== 0 || !info.Server) {
      value = { ...base, ...classifyDockerError(ver), context: info.Client?.Context ?? null };
    } else {
      const ps = await run(this.command, ['ps', '--no-trunc', '--format', '{{json .}}']);
      const common = {
        serverVersion: info.Server.Version ?? null,
        platform: info.Server.Platform?.Name ?? null,
        context: info.Client?.Context ?? null,
        checkedAt,
      };
      if (ps.code !== 0) value = { ...base, ...common, ...classifyDockerError(ps) };
      else {
        const containers = ps.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map(parsePsLine)
          .filter((c): c is DockerContainer => !!c)
          .sort((a, b) => (a.compose?.project ?? '￿').localeCompare(b.compose?.project ?? '￿') || a.name.localeCompare(b.name));
        value = { state: 'ok', message: null, ...common, containers };
      }
    }
    this.cache = { at: Date.now(), value };
    return value;
  }

  async inspect(ref: string): Promise<DockerContainerDetail> {
    const r = await run(this.command, ['inspect', '--type', 'container', '--', ref]);
    if (r.code !== 0) {
      if (/No such (container|object)/i.test(r.stderr)) throw new ApiError(404, 'CONTAINER_NOT_FOUND', 'Kontejner už neexistuje.');
      throw new ApiError(503, 'DOCKER_UNAVAILABLE', classifyDockerError(r).message);
    }
    let arr: unknown;
    try {
      arr = JSON.parse(r.stdout);
    } catch {
      throw new ApiError(502, 'DOCKER_UNAVAILABLE', 'Nečitelný výstup docker inspect.');
    }
    const first = Array.isArray(arr) ? arr[0] : null;
    if (!first || typeof first !== 'object') throw new ApiError(404, 'CONTAINER_NOT_FOUND', 'Kontejner už neexistuje.');
    return mapInspect(first as Record<string, unknown>);
  }

  /** `docker stop` (SIGTERM, po 10 s SIGKILL). */
  async stop(ref: string): Promise<{ id: string }> {
    const r = await run(this.command, ['stop', '--time', '10', '--', ref], STOP_TIMEOUT_MS);
    this.cache = null;
    if (r.code !== 0) {
      if (/No such container/i.test(r.stderr)) throw new ApiError(404, 'CONTAINER_NOT_FOUND', 'Kontejner už neexistuje.');
      throw new ApiError(503, 'DOCKER_UNAVAILABLE', classifyDockerError(r).message);
    }
    log.info('docker', `Kontejner ${ref.slice(0, 12)} zastaven (docker stop).`);
    return { id: r.stdout.trim() || ref };
  }
}
