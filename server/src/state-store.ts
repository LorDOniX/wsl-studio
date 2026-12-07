import { mkdir, readFile, rename, writeFile, open, chmod } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { log } from './log.js';

/** Vytvoří adresář s oprávněním 0700 (pokud neexistuje). */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Atomický zápis JSON: tmp soubor ve stejném adresáři → fsync → rename. Oprávnění 0600. */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await ensurePrivateDir(dirname(file));
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
}

/** Zapíše textový soubor s oprávněním 0600 (neatomicky, pro jednoduché pomocné soubory). */
export async function writePrivateFile(file: string, content: string): Promise<void> {
  await ensurePrivateDir(dirname(file));
  await writeFile(file, content, { mode: 0o600 });
  await chmod(file, 0o600);
}

/**
 * Načte a zvaliduje JSON. Neexistující soubor → `fallback`.
 * Nevalidní soubor se nepřepisuje – vyhodí chybu, aby se neztratila data.
 */
export async function readJson<T>(file: string, schema: z.ZodType<T>, fallback: () => T): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback();
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Soubor ${file} neobsahuje platný JSON.`);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    log.error('state', `Soubor ${file} neodpovídá schématu: ${result.error.message}`);
    throw new Error(`Soubor ${file} neodpovídá očekávanému schématu (viz log).`);
  }
  return result.data;
}
