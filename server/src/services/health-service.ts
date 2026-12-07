import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import type { HealthInfo, ToolStatus } from '@wsls/shared';
import { ptyStatus } from './pty-loader.js';

const CACHE_MS = 30_000;

function toolVersion(cmd: string, args: string[], parse: (out: string) => string): Promise<ToolStatus> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 3000, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        const e = err as NodeJS.ErrnoException;
        resolve({
          available: false,
          version: null,
          error: e.code === 'ENOENT' ? `${cmd} není nainstalován` : `${cmd} selhal`,
        });
      } else resolve({ available: true, version: parse(stdout.trim()) });
    });
  });
}

async function osName(): Promise<string | null> {
  try {
    const txt = await readFile('/etc/os-release', 'utf8');
    const m = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(txt);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

export class HealthService {
  private cache: { at: number; value: HealthInfo } | null = null;

  constructor(
    private readonly serverVersion: string,
    private readonly limits: HealthInfo['limits'],
  ) {}

  async get(force = false): Promise<HealthInfo> {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value;
    const [tmux, git, rg, os] = await Promise.all([
      toolVersion('tmux', ['-V'], (o) => o.replace(/^tmux\s+/, '')),
      toolVersion('git', ['--version'], (o) => o.replace(/^git version\s+/, '')),
      toolVersion('rg', ['--version'], (o) => (o.split('\n')[0] ?? '').replace(/^ripgrep\s+/, '').split(' ')[0] ?? ''),
      osName(),
    ]);
    const nodePty = ptyStatus();
    const value: HealthInfo = {
      ok: tmux.available && nodePty.available,
      serverVersion: this.serverVersion,
      node: process.version,
      wslDistro: process.env.WSL_DISTRO_NAME ?? null,
      osName: os,
      tools: { tmux, git, rg, nodePty },
      limits: this.limits,
    };
    this.cache = { at: Date.now(), value };
    return value;
  }
}
