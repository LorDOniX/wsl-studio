import { cp, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { log } from '../log.js';

const KEEP_DAYS = 14;

/**
 * Koš IDE (`<stateDir>/trash/<čas>-<projekt>/<relativní cesta>`): sem se přesouvají nesledované soubory
 * při „Zahodit změny“ a „Srovnat s remote“, aby šly vrátit. Symlinky se přesouvají jako odkazy (nesleduje se cíl).
 * Mazání z Exploreru do koše nejde – tam je mazání trvalé s potvrzením.
 */
export class Trash {
  constructor(private readonly stateDir: string) {}

  get root(): string {
    return join(this.stateDir, 'trash');
  }

  /**
   * Přesune položky (absolutní cesty a jejich relativní cesty v projektu) do nového adresáře koše.
   * Na jiném souborovém systému (např. /mnt/c) kopíruje a pak maže.
   */
  async move(projectId: string, items: { abs: string; rel: string }[]): Promise<{ dir: string; moved: number }> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = join(this.root, `${stamp}-${projectId}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let moved = 0;
    for (const it of items) {
      try {
        await lstat(it.abs);
      } catch {
        continue; // mezitím zmizelo
      }
      const target = join(dir, it.rel.replace(/\/+$/, ''));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      try {
        await rename(it.abs, target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        await cp(it.abs, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
        await rm(it.abs, { recursive: true, force: true });
      }
      moved++;
    }
    if (!moved) await rm(dir, { recursive: true, force: true });
    return { dir, moved };
  }

  /** Úklid při startu: adresáře koše starší než 14 dní. */
  async prune(now = Date.now()): Promise<number> {
    let removed = 0;
    let ents: string[];
    try {
      ents = await readdir(this.root);
    } catch {
      return 0;
    }
    for (const name of ents) {
      const p = join(this.root, name);
      try {
        const st = await stat(p);
        if (now - st.mtimeMs > KEEP_DAYS * 86_400_000) {
          await rm(p, { recursive: true, force: true });
          removed++;
        }
      } catch {
        /* ignorovat */
      }
    }
    if (removed) log.info('trash', `Z koše odstraněno ${removed} starých záznamů (> ${KEEP_DAYS} dní).`);
    return removed;
  }
}
