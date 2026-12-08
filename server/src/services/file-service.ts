import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import type { EntryInfo, FileContent, FileEol, TreeEntry, TreeListing, WriteResult } from '@wsls/shared';
import { ApiError } from '../errors.js';
import { isInside } from './project-service.js';
import { PathGuard } from './path-guard.js';
import type { IgnoreRules } from './ignore.js';

const MAX_DIR_ENTRIES = 5000;
const MAX_COUNT = 10_000;
const BINARY_SNIFF_BYTES = 8192;
export const MAX_RAW_BYTES = 20 * 1024 * 1024;

export const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

const collator = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });

/** Revize obsahu = SHA-256 bajtů (base64url, 22 znaků). Nezávislá na mtime (drvfs má hrubé časy). */
export function revisionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('base64url').slice(0, 22);
}

export function detectEol(text: string): FileEol {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? 'CRLF' : 'LF';
}

/** Binární obsah: NUL v prvních 8 KB nebo neplatné UTF-8. */
export function decodeText(bytes: Uint8Array): { text: string; bom: boolean } | null {
  const sniff = bytes.subarray(0, BINARY_SNIFF_BYTES);
  if (sniff.includes(0)) return null;
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? bytes.subarray(3) : bytes);
    return { text, bom };
  } catch {
    return null;
  }
}

/** Jednoduchý mutex podle klíče (serializace zápisů do stejného souboru). */
class KeyedMutex {
  private chains = new Map<string, Promise<unknown>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    }
  }
}

export class FileService {
  private readonly guard: PathGuard;
  private static readonly mutex = new KeyedMutex();

  constructor(
    readonly root: string,
    private readonly rules: IgnoreRules,
    private readonly maxTextBytes: number,
  ) {
    this.guard = new PathGuard(root);
  }

  get pathGuard(): PathGuard {
    return this.guard;
  }

  /* ---------------- čtení ---------------- */

  async listDir(input: string): Promise<TreeListing> {
    const { rel, real } = await this.guard.resolveRead(input);
    const st = await stat(real);
    if (!st.isDirectory()) throw new ApiError(400, 'NOT_A_DIRECTORY', 'Cesta není adresář.');
    const dirents = await readdir(real, { withFileTypes: true });
    const visible = dirents.filter((d) => !this.rules.isHidden(rel ? `${rel}/${d.name}` : d.name, d.name));
    const truncated = visible.length > MAX_DIR_ENTRIES;
    const entries = await Promise.all(
      visible.slice(0, MAX_DIR_ENTRIES).map(async (d): Promise<TreeEntry> => {
        const childRel = rel ? `${rel}/${d.name}` : d.name;
        const abs = join(real, d.name);
        let type: TreeEntry['type'] = d.isDirectory() ? 'dir' : d.isFile() ? 'file' : d.isSymbolicLink() ? 'symlink' : 'other';
        let targetType: TreeEntry['targetType'] = null;
        let size = 0;
        let mtimeMs = 0;
        try {
          const ls = await lstat(abs);
          size = ls.size;
          mtimeMs = ls.mtimeMs;
          if (type === 'symlink') {
            const target = await realpath(abs);
            if (isInside(this.root, target)) {
              const ts = await stat(target);
              targetType = ts.isDirectory() ? 'dir' : ts.isFile() ? 'file' : null;
            }
          }
        } catch {
          if (type === 'symlink') targetType = null;
          else type = 'other';
        }
        return { name: d.name, path: childRel, type, targetType, size, mtimeMs, excluded: this.rules.isExcluded(childRel, d.name) };
      }),
    );
    entries.sort((a, b) => {
      const ad = a.type === 'dir' || a.targetType === 'dir' ? 0 : 1;
      const bd = b.type === 'dir' || b.targetType === 'dir' ? 0 : 1;
      return ad - bd || collator.compare(a.name, b.name) || (a.name < b.name ? -1 : 1);
    });
    return { path: rel, entries, truncated };
  }

  async readFile(input: string): Promise<FileContent> {
    const { rel, real } = await this.guard.resolveRead(input);
    const st = await stat(real);
    if (!st.isFile()) throw new ApiError(400, 'NOT_A_FILE', 'Cesta není soubor.');
    const mime = IMAGE_MIME[extname(rel).toLowerCase()];
    if (mime) {
      if (st.size > MAX_RAW_BYTES) return { kind: 'too-large', path: rel, size: st.size, mtimeMs: st.mtimeMs, limit: MAX_RAW_BYTES };
      const bytes = await readFile(real);
      return { kind: 'image', path: rel, revision: revisionOf(bytes), size: st.size, mtimeMs: st.mtimeMs, mime };
    }
    if (st.size > this.maxTextBytes) {
      return { kind: 'too-large', path: rel, size: st.size, mtimeMs: st.mtimeMs, limit: this.maxTextBytes };
    }
    const bytes = await readFile(real);
    const revision = revisionOf(bytes);
    const decoded = decodeText(bytes);
    if (!decoded) return { kind: 'binary', path: rel, revision, size: bytes.length, mtimeMs: st.mtimeMs };
    return {
      kind: 'text',
      path: rel,
      content: decoded.text,
      revision,
      size: bytes.length,
      mtimeMs: st.mtimeMs,
      eol: detectEol(decoded.text),
      bom: decoded.bom,
    };
  }

  /** Cesta pro /raw (obrázky). Vrací kanonickou cestu a MIME typ. */
  async resolveRaw(input: string): Promise<{ real: string; mime: string | null; size: number }> {
    const { rel, real } = await this.guard.resolveRead(input);
    const st = await stat(real);
    if (!st.isFile()) throw new ApiError(400, 'NOT_A_FILE', 'Cesta není soubor.');
    if (st.size > MAX_RAW_BYTES) throw new ApiError(413, 'FILE_TOO_LARGE', 'Soubor je příliš velký.');
    return { real, mime: IMAGE_MIME[extname(rel).toLowerCase()] ?? null, size: st.size };
  }

  async entryInfo(input: string): Promise<EntryInfo> {
    const { rel, abs } = await this.guard.resolveExistingForWrite(input, { allowSymlink: true });
    const st = await lstat(abs);
    const type: EntryInfo['type'] = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    if (type !== 'dir') return { path: rel, type, count: null, countTruncated: false };
    let count = 0;
    let truncated = false;
    const walk = async (dir: string): Promise<void> => {
      if (truncated) return;
      let ents;
      try {
        ents = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        count++;
        if (count >= MAX_COUNT) {
          truncated = true;
          return;
        }
        if (e.isDirectory()) await walk(join(dir, e.name));
      }
    };
    await walk(abs);
    return { path: rel, type, count, countTruncated: truncated };
  }

  /* ---------------- zápis ---------------- */

  /**
   * Zápis s očekávanou revizí. Nesouhlasí-li revize s diskem → 409 REVISION_CONFLICT
   * (nikdy tiché přepsání). expectedRevision = null → soubor nesmí existovat (vytvoření).
   * Zápis je atomický (tmp ve stejném adresáři → fsync → rename), zachovává oprávnění.
   */
  async writeFile(input: string, content: string, expectedRevision: string | null, bom = false): Promise<WriteResult> {
    const data = Buffer.concat([bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(content, 'utf8')]);
    if (data.length > this.maxTextBytes) {
      throw new ApiError(413, 'FILE_TOO_LARGE', `Soubor je větší než limit ${this.maxTextBytes} B.`);
    }
    const target =
      expectedRevision === null ? await this.guard.resolveNew(input) : await this.guard.resolveExistingForWrite(input);

    return FileService.mutex.run(target.abs, async () => {
      let mode = 0o644;
      if (expectedRevision !== null) {
        const st = await lstat(target.abs);
        if (!st.isFile()) throw new ApiError(400, 'NOT_A_FILE', 'Cesta není soubor.');
        mode = st.mode & 0o7777;
        const current = await readFile(target.abs);
        const currentRevision = revisionOf(current);
        if (currentRevision !== expectedRevision) {
          throw new ApiError(409, 'REVISION_CONFLICT', 'Soubor byl mezitím změněn na disku.', { currentRevision });
        }
      } else {
        try {
          await lstat(target.abs);
          throw new ApiError(409, 'ENTRY_EXISTS', 'Soubor už existuje.');
        } catch (err) {
          if (err instanceof ApiError) throw err;
        }
      }
      const tmp = join(dirname(target.abs), `.${basename(target.abs)}.wsls-${randomBytes(4).toString('hex')}.tmp`);
      const fh = await open(tmp, 'wx', mode);
      try {
        await fh.writeFile(data);
        await fh.sync();
      } catch (err) {
        await fh.close().catch(() => undefined);
        await rm(tmp, { force: true });
        throw err;
      }
      await fh.close();
      await chmod(tmp, mode);
      try {
        await rename(tmp, target.abs);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      const st = await stat(target.abs);
      return { path: target.rel, revision: revisionOf(data), size: st.size, mtimeMs: st.mtimeMs };
    });
  }

  async createEntry(input: string, kind: 'file' | 'dir'): Promise<{ path: string }> {
    const target = await this.guard.resolveNew(input);
    if (kind === 'dir') {
      await mkdir(target.abs);
    } else {
      const fh = await open(target.abs, 'wx', 0o644);
      await fh.close();
    }
    return { path: target.rel };
  }

  async renameEntry(fromInput: string, toInput: string): Promise<{ from: string; to: string }> {
    const from = await this.guard.resolveExistingForWrite(fromInput, { allowSymlink: true });
    const to = await this.guard.resolveNew(toInput);
    if (to.rel === from.rel || to.rel.startsWith(from.rel + '/')) {
      throw new ApiError(400, 'PATH_INVALID', 'Adresář nelze přesunout sám do sebe.');
    }
    await rename(from.abs, to.abs);
    return { from: from.rel, to: to.rel };
  }

  /** Trvalé smazání (volající musí mít potvrzení uživatele). Symlink se maže jako odkaz, cíl zůstává. */
  async deleteEntry(input: string): Promise<{ path: string }> {
    const target = await this.guard.resolveExistingForWrite(input, { allowSymlink: true });
    await rm(target.abs, { recursive: true, force: false });
    return { path: target.rel };
  }
}
