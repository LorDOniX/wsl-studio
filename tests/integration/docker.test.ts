import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyDockerError, mapInspect, parsePsLine, parsePsPorts } from '../../server/src/services/docker-service.js';
import { api, startTestServer, type TestEnv } from '../helpers/server.js';
import { createFakeDocker, hexId, type FakeDocker } from '../helpers/fake-docker.js';

describe('docker – parsování výstupu CLI', () => {
  it('porty z docker ps: IPv4/IPv6 se sloučí, rozsahy, nepublikované na konci', () => {
    expect(parsePsPorts('0.0.0.0:9013->80/tcp, [::]:9013->80/tcp, 5432/tcp, 0.0.0.0:9012->443/tcp')).toEqual([
      { hostIp: '0.0.0.0', hostPort: 9013, containerPort: 80, protocol: 'tcp' },
      { hostIp: '0.0.0.0', hostPort: 9012, containerPort: 443, protocol: 'tcp' },
      { hostIp: null, hostPort: null, containerPort: 5432, protocol: 'tcp' },
    ]);
    expect(parsePsPorts('127.0.0.1:8000-8001->3000-3001/udp').map((p) => `${p.hostPort}->${p.containerPort}/${p.protocol}`)).toEqual([
      '8000->3000/udp',
      '8001->3001/udp',
    ]);
    expect(parsePsPorts('')).toEqual([]);
  });

  it('řádek docker ps: compose štítky i když jiné hodnoty obsahují čárky', () => {
    const c = parsePsLine(
      JSON.stringify({
        ID: 'abc',
        Names: 'web-1',
        Image: 'nginx',
        State: 'running',
        Status: 'Up 2 hours (healthy)',
        Ports: '0.0.0.0:8080->80/tcp',
        Labels: 'a=x,y,com.docker.compose.project=shop,com.docker.compose.project.config_files=/a.yml,/b.yml,com.docker.compose.service=web',
      }),
    );
    expect(c).toMatchObject({ id: 'abc', name: 'web-1', compose: { project: 'shop', service: 'web' }, ports: [{ hostPort: 8080 }] });
    expect(parsePsLine('nesmysl')).toBeNull();
  });

  it('chyby CLI → stav panelu', () => {
    expect(classifyDockerError({ stderr: '', missing: true, timedOut: false }).state).toBe('missing');
    expect(classifyDockerError({ stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.', missing: false, timedOut: false }).state).toBe(
      'down',
    );
    expect(
      classifyDockerError({
        stderr: 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock',
        missing: false,
        timedOut: false,
      }).state,
    ).toBe('permission');
    expect(classifyDockerError({ stderr: "The command 'docker' could not be found in this WSL 2 distro.", missing: false, timedOut: false })).toMatchObject({
      state: 'missing',
      message: expect.stringContaining('WSL integration'),
    });
  });

  it('inspect: bez hodnot proměnných, redakce příkazu, skutečné cesty bind mountů Docker Desktopu', () => {
    const d = mapInspect({
      Id: 'f'.repeat(64),
      Name: '/web-1',
      Config: {
        Image: 'nginx',
        Env: ['API_TOKEN=tajne-123', 'PATH=/usr/bin'],
        Entrypoint: ['/bin/sh', '-c'],
        Cmd: ['curl -H "Authorization: Bearer abcdef123456" https://x'],
        Labels: {
          'desktop.docker.io/binds/0/Source': '/home/u/projekt/certs',
          'desktop.docker.io/binds/0/Target': '/secrets',
          'com.docker.compose.project': 'shop',
          'com.docker.compose.service': 'web',
        },
      },
      State: { Status: 'running', Running: true, StartedAt: '2026-12-08T09:00:00Z', FinishedAt: '0001-01-01T00:00:00Z', ExitCode: 0 },
      HostConfig: { AutoRemove: true, RestartPolicy: { Name: 'no' } },
      NetworkSettings: {
        Ports: {
          '80/tcp': [
            { HostIp: '0.0.0.0', HostPort: '8080' },
            { HostIp: '::', HostPort: '8080' },
          ],
          '443/tcp': null,
        },
        Networks: {},
      },
      Mounts: [{ Type: 'bind', Source: '/run/desktop/mnt/host/wsl/xyz', Destination: '/secrets', RW: false }],
    });
    expect(d.envNames).toEqual(['API_TOKEN', 'PATH']);
    expect(JSON.stringify(d)).not.toContain('tajne-123');
    expect(d.command).not.toContain('abcdef123456');
    expect(d.mounts).toEqual([{ type: 'bind', source: '/home/u/projekt/certs', destination: '/secrets', readOnly: true }]);
    expect(d.ports).toEqual([
      { hostPort: 8080, hostIp: '0.0.0.0', containerPort: 80, protocol: 'tcp' },
      { hostPort: null, hostIp: null, containerPort: 443, protocol: 'tcp' },
    ]);
    expect(d).toMatchObject({ autoRemove: true, restartPolicy: null, state: { finishedAt: null }, compose: { project: 'shop', service: 'web' } });
  });
});

describe('docker – API s falešným CLI', () => {
  let env: TestEnv;
  let fake: FakeDocker;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wsls-docker-'));
    fake = await createFakeDocker(dir);
    await fake.set({
      containers: [
        {
          id: hexId(1),
          name: 'shop-web-1',
          image: 'nginx:1',
          ports: '0.0.0.0:8080->80/tcp, [::]:8080->80/tcp',
          labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' },
        },
        { id: hexId(2), name: 'samostatny', image: 'redis:7' },
        {
          id: hexId(3),
          name: 'shop-db-1',
          image: 'postgres:17',
          ports: '5432/tcp',
          labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'db' },
        },
      ],
    });
    env = await startTestServer({ config: { docker: { command: fake.command } } });
  });
  afterAll(async () => {
    await env?.cleanup();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('přehled: stav démona a kontejnery seřazené podle compose projektu', async () => {
    const r = await api(env, 'GET', '/api/docker?refresh=1');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ state: 'ok', serverVersion: '29.0.0-fake', platform: 'Fake Docker 1.0', context: 'default' });
    expect(r.body.containers.map((c: any) => c.name)).toEqual(['shop-db-1', 'shop-web-1', 'samostatny']);
  });

  it('detail, zastavení jen s potvrzením, neplatné ID', async () => {
    const d = await api(env, 'GET', `/api/docker/containers/${hexId(1)}`);
    expect(d.body).toMatchObject({ name: 'shop-web-1', image: 'nginx:1', restartPolicy: 'unless-stopped' });
    expect((await api(env, 'POST', `/api/docker/containers/${hexId(1)}/stop`, {})).status).toBe(400);
    expect((await api(env, 'POST', '/api/docker/containers/-rf/stop', { confirm: true })).status).toBe(400);
    expect((await api(env, 'GET', '/api/docker/containers/a%20b')).status).toBe(400);
    const s = await api(env, 'POST', `/api/docker/containers/${hexId(1)}/stop`, { confirm: true });
    expect(s.status).toBe(200);
    const calls = (await readFile(join(dir, 'calls.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(calls.filter((c: string[]) => c[0] === 'stop')).toEqual([['stop', '--time', '10', '--', hexId(1)]]);
    const o = await api(env, 'GET', '/api/docker');
    expect(o.body.containers.map((c: any) => c.name)).toEqual(['shop-db-1', 'samostatny']);
    const gone = await api(env, 'GET', `/api/docker/containers/${hexId(1)}`);
    expect(gone.status).toBe(404);
    expect(gone.body.error.code).toBe('CONTAINER_NOT_FOUND');
  });

  it('démon neběží / bez práv → srozumitelný stav', async () => {
    await fake.set({ mode: 'down' });
    expect((await api(env, 'GET', '/api/docker?refresh=1')).body).toMatchObject({
      state: 'down',
      containers: [],
      message: expect.stringContaining('Docker neběží'),
    });
    await fake.set({ mode: 'permission' });
    expect((await api(env, 'GET', '/api/docker?refresh=1')).body).toMatchObject({ state: 'permission', message: expect.stringContaining('skupiny docker') });
    await fake.set({ mode: 'ok' });
  });
});

describe('docker – CLI chybí', () => {
  it('state missing', async () => {
    const env = await startTestServer({ config: { docker: { command: '/neexistuje/docker' } } });
    try {
      expect((await api(env, 'GET', '/api/docker')).body).toMatchObject({ state: 'missing', containers: [] });
    } finally {
      await env.cleanup();
    }
  });
});
