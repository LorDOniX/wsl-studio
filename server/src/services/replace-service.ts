import {
  buildMatcher,
  EmptyMatchError,
  replaceInText,
  type ContentReplaceFileResult,
  type ContentReplaceRequest,
  type ContentReplaceResponse,
} from '@wsls/shared';
import { ApiError } from '../errors.js';
import { log } from '../log.js';
import type { FileService } from './file-service.js';

/**
 * Nahrazení v souborech z výsledku hledání. Každý soubor se načte, nahradí po řádcích JS regexem ze stejného dotazu
 * a zapíše s kontrolou revize (atomicky, jako uložení z editoru). Soubor se přeskočí, když:
 * - počet shod nesouhlasí s výsledkem hledání (soubor se mezitím změnil, nebo se JS regex chová jinak než rg),
 * - se mezi načtením a zápisem změnil (REVISION_CONFLICT),
 * - není textový UTF-8 soubor v limitu velikosti.
 */
export async function replaceContent(files: FileService, req: ContentReplaceRequest): Promise<ContentReplaceResponse> {
  try {
    buildMatcher(req);
  } catch (err) {
    throw new ApiError(400, 'INVALID_QUERY', `Regulární výraz nejde použít pro nahrazení: ${(err as Error).message}`);
  }
  const results: ContentReplaceFileResult[] = [];
  const seen = new Set<string>();
  for (const f of req.files) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    results.push(await replaceOne(files, req, f));
  }
  const done = results.filter((r) => r.status === 'replaced');
  return { results, replacedFiles: done.length, replacedMatches: done.reduce((a, r) => a + r.count, 0) };
}

async function replaceOne(files: FileService, req: ContentReplaceRequest, f: ContentReplaceRequest['files'][number]): Promise<ContentReplaceFileResult> {
  const skip = (reason: string, count = 0): ContentReplaceFileResult => ({ path: f.path, status: 'skipped', count, reason });
  try {
    const cur = await files.readFile(f.path);
    if (cur.kind !== 'text') return skip(cur.kind === 'too-large' ? 'Soubor je příliš velký.' : 'Není to textový soubor (UTF-8).');
    let res: { text: string; count: number };
    try {
      res = replaceInText(cur.content, req, req.replacement);
    } catch (err) {
      if (err instanceof EmptyMatchError) return skip(err.message);
      throw err;
    }
    if (res.count === 0) return skip('Shoda už v souboru není (soubor se změnil).');
    if (f.capped ? res.count < f.expected : res.count !== f.expected) {
      return skip(
        `Počet shod (${res.count}) nesouhlasí s výsledkem hledání (${f.expected}${f.capped ? '+' : ''}) – soubor se změnil, nebo se výraz v JS chová jinak než v rg. Spusť hledání znovu.`,
        res.count,
      );
    }
    if (res.text === cur.content)
      return { path: f.path, status: 'replaced', count: res.count, reason: 'Obsah se nezměnil (náhrada je shodná s nalezeným textem).' };
    await files.writeFile(f.path, res.text, cur.revision, cur.bom);
    return { path: f.path, status: 'replaced', count: res.count, reason: null };
  } catch (err) {
    if (err instanceof ApiError && err.code === 'REVISION_CONFLICT') return skip('Soubor se během nahrazování změnil na disku.');
    if (err instanceof ApiError) return { path: f.path, status: 'error', count: 0, reason: err.message };
    log.warn('replace', `Nahrazení v ${f.path} selhalo: ${(err as Error).message}`);
    return { path: f.path, status: 'error', count: 0, reason: (err as Error).message };
  }
}
