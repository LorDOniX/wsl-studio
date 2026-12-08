import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { normalizeRelativePath } from '@wsls/shared';
import { ApiError } from '../errors.js';
import { isInside } from './project-service.js';

/**
 * Bezpečný převod relativní cesty klienta na absolutní cestu uvnitř projektu.
 *
 * - odmítá absolutní cesty, NUL, '..', příliš dlouhé vstupy (normalizeRelativePath)
 * - kanonizuje přes realpath a ověřuje, že výsledek leží v kořeni (únik přes symlink)
 * - zápisové operace odmítají symlinky (MVP) a interní data Gitu (.git)
 *
 * Zbytkové riziko: záměna rodičovského adresáře za symlink mezi kontrolou a operací (TOCTOU).
 * V jednouživatelském modelu přijatelné, zdokumentováno v README.
 */
export interface ResolvedPath {
  /** normalizovaná relativní cesta ('' = kořen) */
  rel: string;
  /** absolutní cesta (bez rozbalení posledního symlinku) */
  abs: string;
}

const GIT_SEGMENT = '.git';

export class PathGuard {
  constructor(readonly root: string) {}

  normalize(input: string): string {
    const n = normalizeRelativePath(input);
    if (!n.ok) throw new ApiError(400, 'PATH_INVALID', n.reason);
    return n.path;
  }

  isGitInternal(rel: string): boolean {
    return rel.split('/').includes(GIT_SEGMENT);
  }

  private async assertInside(realPath: string): Promise<void> {
    if (!isInside(this.root, realPath)) {
      throw new ApiError(403, 'PATH_OUTSIDE_ROOT', 'Cesta vede mimo projekt.');
    }
  }

  /** Existující položka pro čtení. Symlink je povolen, pokud cíl leží v projektu. */
  async resolveRead(input: string): Promise<ResolvedPath & { real: string }> {
    const rel = this.normalize(input);
    const abs = rel ? join(this.root, rel) : this.root;
    let real: string;
    try {
      real = await realpath(abs);
    } catch (err) {
      throw notFoundOrError(err);
    }
    await this.assertInside(real);
    return { rel, abs, real };
  }

  /**
   * Existující položka pro zápis/přejmenování/smazání.
   * Rodič musí kanonicky ležet v projektu; samotná položka nesmí být symlink (pokud allowSymlink=false).
   */
  async resolveExistingForWrite(input: string, opts: { allowSymlink?: boolean } = {}): Promise<ResolvedPath> {
    const rel = this.normalize(input);
    if (!rel) throw new ApiError(400, 'PATH_INVALID', 'Kořen projektu nelze měnit.');
    if (this.isGitInternal(rel)) throw new ApiError(403, 'READ_ONLY_PATH', 'Interní data Gitu (.git) nelze měnit z IDE.');
    const parentReal = await this.realParent(rel);
    const abs = join(parentReal, basename(rel));
    let st;
    try {
      st = await lstat(abs);
    } catch (err) {
      throw notFoundOrError(err);
    }
    if (st.isSymbolicLink() && !opts.allowSymlink) {
      throw new ApiError(400, 'SYMLINK_NOT_SUPPORTED', 'Úpravy symbolických odkazů nejsou zatím podporované.');
    }
    return { rel, abs };
  }

  /** Nová (zatím neexistující) položka. Rodič musí existovat a ležet v projektu. */
  async resolveNew(input: string): Promise<ResolvedPath> {
    const rel = this.normalize(input);
    if (!rel) throw new ApiError(400, 'PATH_INVALID', 'Neplatná cesta.');
    if (this.isGitInternal(rel)) throw new ApiError(403, 'READ_ONLY_PATH', 'Do .git nelze zapisovat z IDE.');
    const name = basename(rel);
    if (name === '.' || name === '..' || name.length > 255) throw new ApiError(400, 'PATH_INVALID', 'Neplatný název.');
    const parentReal = await this.realParent(rel);
    const abs = join(parentReal, name);
    try {
      await lstat(abs);
      throw new ApiError(409, 'ENTRY_EXISTS', `Položka „${name}“ už existuje.`);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return { rel, abs };
  }

  private async realParent(rel: string): Promise<string> {
    const parentRel = dirname(rel) === '.' ? '' : dirname(rel);
    let parentReal: string;
    try {
      parentReal = await realpath(parentRel ? join(this.root, parentRel) : this.root);
    } catch (err) {
      const e = notFoundOrError(err);
      if (e instanceof ApiError && e.code === 'NOT_FOUND') {
        throw new ApiError(404, 'NOT_FOUND', 'Nadřazený adresář neexistuje.');
      }
      throw e;
    }
    await this.assertInside(parentReal);
    // Rodič uvnitř projektu přes symlink na jiné místo v projektu je v pořádku,
    // ale relativní cesta pak neodpovídá – pro jednoduchost a předvídatelnost odmítáme.
    const expected = parentRel ? join(this.root, parentRel) : this.root;
    if (parentReal !== expected) {
      throw new ApiError(400, 'SYMLINK_NOT_SUPPORTED', 'Cesta vede přes symbolický odkaz – úpravy nejsou podporované.');
    }
    return parentReal;
  }
}

function notFoundOrError(err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new ApiError(404, 'NOT_FOUND', 'Soubor nebo adresář neexistuje.');
  if (code === 'EACCES' || code === 'EPERM') return new ApiError(403, 'FORBIDDEN', 'Nedostatečná oprávnění.');
  if (code === 'ELOOP') return new ApiError(400, 'SYMLINK_NOT_SUPPORTED', 'Zacyklený symbolický odkaz.');
  return err as Error;
}
