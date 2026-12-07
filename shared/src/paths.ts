/**
 * Normalizace relativních POSIX cest přijatých od klienta.
 * Čistá funkce bez přístupu k FS – kontrolu kořene/symlinků dělá server (path-guard).
 */
export const MAX_PATH_LENGTH = 4096;

export type NormalizeResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Vrátí normalizovanou relativní cestu ('' = kořen) nebo důvod odmítnutí.
 * Odmítá absolutní cesty, NUL, segment '..' a příliš dlouhé vstupy.
 */
export function normalizeRelativePath(input: string): NormalizeResult {
  if (typeof input !== 'string') return { ok: false, reason: 'Cesta musí být řetězec.' };
  if (input.length > MAX_PATH_LENGTH) return { ok: false, reason: 'Cesta je příliš dlouhá.' };
  if (input.includes('\0')) return { ok: false, reason: 'Cesta obsahuje znak NUL.' };
  if (input.startsWith('/')) return { ok: false, reason: 'Absolutní cesty nejsou povoleny.' };
  if (/^[A-Za-z]:[\\/]/.test(input) || input.startsWith('\\\\')) {
    return { ok: false, reason: 'Windows cesty nejsou povoleny.' };
  }
  const out: string[] = [];
  for (const seg of input.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return { ok: false, reason: 'Segment ".." není povolen.' };
    out.push(seg);
  }
  return { ok: true, path: out.join('/') };
}
