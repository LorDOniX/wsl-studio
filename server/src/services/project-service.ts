import { realpath, stat, readdir, access } from 'node:fs/promises';
import { join, basename, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { normalizeRelativePath, type BrowseEntry, type ProjectInfo, type RootInfo } from '@wsls/shared';
import { readJson, writeJsonAtomic } from '../state-store.js';
import { ApiError, notFound } from '../errors.js';

const ProjectRecord = z.object({
  id: z.string(),
  name: z.string(),
  root: z.string(),
  createdAt: z.string(),
  lastOpenedAt: z.string().nullable(),
});
type ProjectRecord = z.infer<typeof ProjectRecord>;

const ProjectsFile = z.object({
  schemaVersion: z.literal(1),
  projects: z.array(ProjectRecord),
});

const MAX_BROWSE_ENTRIES = 2000;

export function newId(len = 12): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

/** true, pokud `child` je `parent` nebo leží uvnitř (obě cesty kanonické). */
export function isInside(parent: string, child: string): boolean {
  if (child === parent) return true;
  const p = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(p);
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export class ProjectService {
  private projects: ProjectRecord[] = [];
  private readonly file: string;
  /** kanonické kořeny (realpath) – neexistující kořeny jsou null */
  private canonicalRoots: (string | null)[] = [];

  constructor(
    stateDir: string,
    private readonly roots: string[],
  ) {
    this.file = join(stateDir, 'projects.json');
  }

  async init(): Promise<void> {
    const data = await readJson(this.file, ProjectsFile, () => ({ schemaVersion: 1 as const, projects: [] }));
    this.projects = data.projects;
    await this.refreshRoots();
  }

  private async refreshRoots(): Promise<void> {
    this.canonicalRoots = await Promise.all(
      this.roots.map(async (r) => {
        try {
          const real = await realpath(r);
          return (await stat(real)).isDirectory() ? real : null;
        } catch {
          return null;
        }
      }),
    );
  }

  private async persist(): Promise<void> {
    await writeJsonAtomic(this.file, { schemaVersion: 1, projects: this.projects });
  }

  async listRoots(): Promise<RootInfo[]> {
    await this.refreshRoots();
    return this.roots.map((path, index) => ({ index, path, exists: this.canonicalRoots[index] != null }));
  }

  /** Bezpečně převede (rootIndex, relativní cesta) na kanonickou cestu uvnitř kořene. */
  private async resolveInRoot(rootIndex: number, rel: string): Promise<{ root: string; real: string }> {
    await this.refreshRoots();
    const root = this.canonicalRoots[rootIndex];
    if (root == null) throw notFound('NOT_FOUND', 'Kořenový adresář neexistuje.');
    const norm = normalizeRelativePath(rel);
    if (!norm.ok) throw new ApiError(400, 'PATH_INVALID', norm.reason);
    let real: string;
    try {
      real = await realpath(join(root, norm.path));
    } catch {
      throw notFound('NOT_FOUND', 'Adresář neexistuje.');
    }
    if (!isInside(root, real)) throw new ApiError(403, 'PATH_OUTSIDE_ROOT', 'Cesta vede mimo povolený kořen.');
    return { root, real };
  }

  /** Podadresáře v rámci kořene (pro výběr projektu). Soubory se nevrací. */
  async browse(rootIndex: number, rel: string): Promise<{ path: string; entries: BrowseEntry[]; truncated: boolean }> {
    const { root, real } = await this.resolveInRoot(rootIndex, rel);
    const st = await stat(real);
    if (!st.isDirectory()) throw new ApiError(400, 'NOT_A_DIRECTORY', 'Cesta není adresář.');
    const dirents = await readdir(real, { withFileTypes: true });
    const dirs = dirents
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name, 'cs', { numeric: true, sensitivity: 'base' }));
    const truncated = dirs.length > MAX_BROWSE_ENTRIES;
    const relBase = real === root ? '' : real.slice(root.length + 1);
    const entries = await Promise.all(
      dirs.slice(0, MAX_BROWSE_ENTRIES).map(async (d): Promise<BrowseEntry> => {
        const full = join(real, d.name);
        const [hasPackageJson, isGitRepo] = await Promise.all([
          exists(join(full, 'package.json')),
          exists(join(full, '.git')),
        ]);
        const registered = this.projects.find((p) => p.root === full);
        return {
          name: d.name,
          path: relBase ? `${relBase}/${d.name}` : d.name,
          hasPackageJson,
          isGitRepo,
          registeredProjectId: registered?.id ?? null,
        };
      }),
    );
    return { path: relBase, entries, truncated };
  }

  private async toInfo(p: ProjectRecord): Promise<ProjectInfo> {
    let available = false;
    try {
      available = (await stat(p.root)).isDirectory();
    } catch {
      available = false;
    }
    return { ...p, available };
  }

  async list(): Promise<ProjectInfo[]> {
    return Promise.all(this.projects.map((p) => this.toInfo(p)));
  }

  get(id: string): ProjectRecord {
    const p = this.projects.find((x) => x.id === id);
    if (!p) throw notFound('PROJECT_NOT_FOUND', 'Projekt neexistuje.');
    return p;
  }

  /** Kanonická cesta projektu, ověřená proti povoleným kořenům (pro cwd terminálů apod.). */
  async resolveRoot(id: string): Promise<string> {
    const p = this.get(id);
    let real: string;
    try {
      real = await realpath(p.root);
    } catch {
      throw new ApiError(404, 'NOT_FOUND', 'Adresář projektu už neexistuje.');
    }
    await this.refreshRoots();
    if (!this.canonicalRoots.some((r) => r != null && isInside(r, real))) {
      throw new ApiError(403, 'PATH_OUTSIDE_ROOT', 'Projekt už neleží v povoleném kořeni.');
    }
    return real;
  }

  async add(rootIndex: number, rel: string, name?: string): Promise<ProjectInfo> {
    const { real } = await this.resolveInRoot(rootIndex, rel);
    const st = await stat(real);
    if (!st.isDirectory()) throw new ApiError(400, 'NOT_A_DIRECTORY', 'Cesta není adresář.');
    const existing = this.projects.find((p) => p.root === real);
    if (existing) throw new ApiError(409, 'PROJECT_EXISTS', 'Projekt je již zaregistrován.', { id: existing.id });
    const rec: ProjectRecord = {
      id: newId(),
      name: name ?? basename(real),
      root: real,
      createdAt: new Date().toISOString(),
      lastOpenedAt: null,
    };
    this.projects.push(rec);
    await this.persist();
    return this.toInfo(rec);
  }

  async rename(id: string, name: string): Promise<ProjectInfo> {
    const p = this.get(id);
    p.name = name;
    await this.persist();
    return this.toInfo(p);
  }

  async touch(id: string): Promise<void> {
    const p = this.get(id);
    p.lastOpenedAt = new Date().toISOString();
    await this.persist();
  }

  /** Odebere registraci. Soubory na disku zůstávají. */
  async remove(id: string): Promise<void> {
    this.get(id);
    this.projects = this.projects.filter((p) => p.id !== id);
    await this.persist();
  }
}
