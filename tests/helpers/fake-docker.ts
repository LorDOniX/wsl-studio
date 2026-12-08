import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Falešné `docker` CLI pro testy panelu Docker (nikdy nesahá na skutečný Docker).
 * Stav je v `<dir>/state.json` ({ mode, containers }); `stop` kontejner odebere a zapíše do `<dir>/calls.log`.
 */
export interface FakeContainer {
  id: string;
  name: string;
  image: string;
  ports?: string;
  status?: string;
  state?: string;
  labels?: Record<string, string>;
  env?: string[];
  cmd?: string[];
  autoRemove?: boolean;
  mounts?: { Type: string; Source: string; Destination: string; RW: boolean; Name?: string }[];
  networks?: Record<string, { IPAddress: string }>;
  portBindings?: Record<string, { HostIp: string; HostPort: string }[] | null>;
}

export interface FakeDocker {
  command: string;
  dir: string;
  set(state: { mode?: 'ok' | 'down' | 'permission'; containers?: FakeContainer[] }): Promise<void>;
}

const SCRIPT = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(args) + '\\n');
const down = () => { process.stderr.write('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\\n'); process.exit(1); };
const perm = () => { process.stderr.write('permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: dial unix /var/run/docker.sock: connect: permission denied\\n'); process.exit(1); };
const client = { Version: '29.0.0-fake', Context: 'default' };
if (args[0] === 'version') {
  if (st.mode !== 'ok') { process.stdout.write(JSON.stringify({ Client: client, Server: null }) + '\\n'); st.mode === 'down' ? down() : perm(); }
  process.stdout.write(JSON.stringify({ Client: client, Server: { Version: '29.0.0-fake', Platform: { Name: 'Fake Docker 1.0' } } }) + '\\n');
  process.exit(0);
}
if (st.mode === 'down') down();
if (st.mode === 'permission') perm();
const find = (ref) => st.containers.find((c) => c.id === ref || c.id.startsWith(ref) || c.name === ref);
const labelText = (l) => Object.entries(l || {}).map(([k, v]) => k + '=' + v).join(',');
if (args[0] === 'ps') {
  for (const c of st.containers) process.stdout.write(JSON.stringify({ ID: c.id, Names: c.name, Image: c.image, State: c.state || 'running', Status: c.status || 'Up 5 minutes', Ports: c.ports || '', Labels: labelText(c.labels), CreatedAt: '2026-12-08 10:00:00 +0100 CET' }) + '\\n');
  process.exit(0);
}
if (args[0] === 'inspect') {
  const c = find(args[args.length - 1]);
  if (!c) { process.stdout.write('[]\\n'); process.stderr.write('Error: No such container: ' + args[args.length - 1] + '\\n'); process.exit(1); }
  process.stdout.write(JSON.stringify([{
    Id: c.id, Name: '/' + c.name, Image: 'sha256:' + 'a'.repeat(64), Created: '2026-12-08T09:00:00.000000000Z', RestartCount: 0,
    State: { Status: c.state || 'running', Running: (c.state || 'running') === 'running', Paused: false, Restarting: false, StartedAt: '2026-12-08T09:00:01.000000000Z', FinishedAt: '0001-01-01T00:00:00Z', ExitCode: 0 },
    Config: { Image: c.image, Env: c.env || [], Cmd: c.cmd || ['sleep', 'infinity'], Entrypoint: null, WorkingDir: '/app', User: '', Labels: c.labels || {} },
    HostConfig: { AutoRemove: !!c.autoRemove, RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 } },
    NetworkSettings: { Ports: c.portBindings || {}, Networks: c.networks || { bridge: { IPAddress: '172.17.0.2' } } },
    Mounts: c.mounts || [],
  }]) + '\\n');
  process.exit(0);
}
if (args[0] === 'stop') {
  const ref = args[args.length - 1];
  const c = find(ref);
  if (!c) { process.stderr.write('Error response from daemon: No such container: ' + ref + '\\n'); process.exit(1); }
  st.containers = st.containers.filter((x) => x !== c);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st));
  process.stdout.write(ref + '\\n');
  process.exit(0);
}
process.stderr.write('fake docker: nepodporováno ' + args.join(' ') + '\\n');
process.exit(2);
`;

export async function createFakeDocker(dir: string): Promise<FakeDocker> {
  await mkdir(dir, { recursive: true });
  const command = join(dir, 'docker');
  await writeFile(command, SCRIPT);
  await chmod(command, 0o755);
  const file = join(dir, 'state.json');
  await writeFile(file, JSON.stringify({ mode: 'ok', containers: [] }));
  const fake: FakeDocker = {
    command,
    dir,
    async set(state) {
      // vychází z aktuálního souboru – `stop` v něm mezitím mohl kontejner odebrat
      const cur = JSON.parse(await readFile(file, 'utf8')) as { mode: string; containers: FakeContainer[] };
      await writeFile(file, JSON.stringify({ mode: state.mode ?? cur.mode, containers: state.containers ?? cur.containers }));
    },
  };
  return fake;
}

export const hexId = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
