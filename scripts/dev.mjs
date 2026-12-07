#!/usr/bin/env node
/**
 * `npm run dev` – spustí backend (tsx watch, 127.0.0.1:4171) a Vite (127.0.0.1:5173) jedním příkazem.
 * Ctrl+C ukončí oba procesy; tmux relace WSL Studio běží dál.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const backendPort = process.env.WSL_STUDIO_PORT || '4171';
const vitePort = process.env.WSL_STUDIO_VITE_PORT || '5173';
const bin = (name) => resolve(root, 'node_modules', '.bin', name);

const procs = [];
let stopping = false;

function run(label, color, cmd, args, env) {
  const child = spawn(cmd, args, {
    cwd: root,
    env: { ...process.env, ...env, FORCE_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const prefix = `\x1b[${color}m[${label}]\x1b[0m `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) out.write(prefix + line + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`${prefix}ukončeno (${signal ?? code}) – zastavuji i ostatní procesy.`);
      stop(code ?? 1);
    }
  });
  procs.push(child);
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) if (p.exitCode === null) p.kill('SIGTERM');
  setTimeout(() => process.exit(code), 1500).unref();
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

run('server', '35', bin('tsx'), ['watch', '--clear-screen=false', '--conditions=development', 'server/src/index.ts'], {
  WSL_STUDIO_DEV: '1',
  WSL_STUDIO_PORT: backendPort,
  WSL_STUDIO_VITE_PORT: vitePort,
});
run('vite', '36', bin('vite'), ['--config', 'client/vite.config.ts', 'client'], {
  WSL_STUDIO_PORT: backendPort,
  WSL_STUDIO_VITE_PORT: vitePort,
});
