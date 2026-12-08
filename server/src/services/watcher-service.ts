import { readFile } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'chokidar';
import type { FsChange, FsChangeKind } from '@wsls/shared';
import type { IgnoreRules } from './ignore.js';
import { log } from '../log.js';

const BATCH_MS = 150;
const MAX_BATCH = 500;
const IDLE_CLOSE_MS = 30_000;
const POLL_INTERVAL_MS = 1500;

export interface WatchStatus {
  mode: 'native' | 'polling' | 'off';
  warning: string | null;
}

interface ProjectWatch {
  projectId: string;
  root: string;
  watcher: FSWatcher | null;
  refs: number;
  closeTimer: NodeJS.Timeout | null;
  pending: Map<string, FsChangeKind>;
  overflow: boolean;
  batchTimer: NodeJS.Timeout | null;
  status: WatchStatus;
  /** Splní se po počátečním průchodu chokidaru (do té doby se změny nemusí hlásit). */
  ready: Promise<void>;
}

const READY_TIMEOUT_MS = 15_000;

/** Typ souborového systému pro cestu (nejdelší prefix z /proc/mounts). */
export async function fsTypeOf(path: string): Promise<string | null> {
  try {
    const mounts = await readFile('/proc/mounts', 'utf8');
    let best: { mp: string; type: string } | null = null;
    for (const line of mounts.split('\n')) {
      const [, mpRaw, type] = line.split(' ');
      if (!mpRaw || !type) continue;
      const mp = mpRaw.replace(/\\040/g, ' ');
      if ((path === mp || path.startsWith(mp.endsWith('/') ? mp : mp + '/')) && (!best || mp.length > best.mp.length)) {
        best = { mp, type };
      }
    }
    return best?.type ?? null;
  } catch {
    return null;
  }
}

/**
 * Watcher projektu (chokidar). Jeden na odebíraný projekt, ref-count odběratelů,
 * zavření 30 s po posledním odběru. Události se sdružují (150 ms); při > 500 změnách
 * se pošle jen `fs-resync` a klient si stav načte znovu.
 *
 * Události: 'changes' (projectId, FsChange[]), 'resync' (projectId), 'status' (projectId, WatchStatus)
 */
export class WatcherService extends EventEmitter {
  private watches = new Map<string, ProjectWatch>();

  constructor(private readonly rules: IgnoreRules) {
    super();
  }

  statusOf(projectId: string): WatchStatus {
    return this.watches.get(projectId)?.status ?? { mode: 'off', warning: null };
  }

  async acquire(projectId: string, root: string): Promise<void> {
    let w = this.watches.get(projectId);
    if (w) {
      w.refs++;
      if (w.closeTimer) {
        clearTimeout(w.closeTimer);
        w.closeTimer = null;
      }
      await w.ready;
      return;
    }
    w = {
      projectId,
      root,
      watcher: null,
      refs: 1,
      closeTimer: null,
      pending: new Map(),
      overflow: false,
      batchTimer: null,
      status: { mode: 'off', warning: null },
      ready: Promise.resolve(),
    };
    this.watches.set(projectId, w);
    w.ready = this.start(w);
    await w.ready;
  }

  release(projectId: string): void {
    const w = this.watches.get(projectId);
    if (!w) return;
    w.refs = Math.max(0, w.refs - 1);
    if (w.refs === 0 && !w.closeTimer) {
      w.closeTimer = setTimeout(() => void this.close(projectId), IDLE_CLOSE_MS);
      w.closeTimer.unref();
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.watches.keys()].map((id) => this.close(id)));
  }

  private async close(projectId: string): Promise<void> {
    const w = this.watches.get(projectId);
    if (!w) return;
    this.watches.delete(projectId);
    if (w.batchTimer) clearTimeout(w.batchTimer);
    if (w.closeTimer) clearTimeout(w.closeTimer);
    await w.watcher?.close().catch(() => undefined);
    log.debug('watcher', `Watcher projektu ${projectId} zavřen`);
  }

  private async start(w: ProjectWatch): Promise<void> {
    const type = await fsTypeOf(w.root);
    if (this.watches.get(w.projectId) !== w) return; // mezitím zavřeno
    // Na drvfs/9p (/mnt/c) inotify nevidí změny provedené z Windows → polling.
    const polling = type === '9p' || type === 'drvfs' || type === 'v9fs';
    const ignored = (abs: string) => {
      const rel = relative(w.root, abs).split(sep).join('/');
      if (!rel || rel.startsWith('..')) return false;
      return this.rules.isIgnoredDeep(rel);
    };
    const watcher = watch(w.root, {
      ignored,
      ignoreInitial: true,
      followSymlinks: false,
      usePolling: polling,
      interval: POLL_INTERVAL_MS,
      binaryInterval: POLL_INTERVAL_MS * 2,
      depth: 64,
      atomic: true,
    });
    w.watcher = watcher;
    w.status = {
      mode: polling ? 'polling' : 'native',
      warning: polling
        ? 'Projekt leží na souborovém systému Windows (/mnt/…) – změny se zjišťují pomalejším pollingem.'
        : null,
    };
    this.emit('status', w.projectId, w.status);

    const onEvent = (kind: FsChangeKind) => (abs: string) => {
      const rel = relative(w.root, abs).split(sep).join('/');
      if (!rel || rel.startsWith('..')) return;
      this.queue(w, rel, kind);
    };
    for (const kind of ['add', 'change', 'unlink', 'addDir', 'unlinkDir'] as const) watcher.on(kind, onEvent(kind));
    watcher.on('error', (err: unknown) => {
      const code = (err as NodeJS.ErrnoException).code;
      const msg =
        code === 'ENOSPC'
          ? 'Vyčerpán limit inotify (fs.inotify.max_user_watches) – změny souborů se nemusí projevit. Zvyš limit nebo přidej velké složky do "exclude".'
          : `Chyba sledování souborů: ${(err as Error).message}`;
      log.warn('watcher', msg);
      w.status = { ...w.status, warning: msg };
      this.emit('status', w.projectId, w.status);
      // Mohly se ztratit události → klient si stav načte znovu.
      this.emit('resync', w.projectId);
    });

    // Do "ready" chokidar změny spolehlivě nehlásí; acquire() na to čeká a klient
    // po události "subscribed" stav jednou dorovná.
    await new Promise<void>((res) => {
      const t = setTimeout(res, READY_TIMEOUT_MS);
      t.unref();
      watcher.once('ready', () => {
        clearTimeout(t);
        res();
      });
    });
  }

  private queue(w: ProjectWatch, rel: string, kind: FsChangeKind): void {
    if (w.overflow) return;
    const prev = w.pending.get(rel);
    // add + unlink v jedné dávce = položka zmizela; unlink + add = změna obsahu
    let next: FsChangeKind = kind;
    if (prev === 'add' && kind === 'change') next = 'add';
    else if (prev === 'unlink' && kind === 'add') next = 'change';
    w.pending.set(rel, next);
    if (w.pending.size > MAX_BATCH) {
      w.overflow = true;
      w.pending.clear();
    }
    if (!w.batchTimer) w.batchTimer = setTimeout(() => this.flush(w), BATCH_MS);
  }

  private flush(w: ProjectWatch): void {
    w.batchTimer = null;
    if (w.overflow) {
      w.overflow = false;
      this.emit('resync', w.projectId);
      return;
    }
    if (!w.pending.size) return;
    const changes: FsChange[] = [...w.pending].map(([path, kind]) => ({ path, kind }));
    w.pending.clear();
    this.emit('changes', w.projectId, changes);
  }
}
