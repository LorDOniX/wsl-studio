import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContentSearchFile, ContentSearchMatch, ContentSearchQuery, ContentSearchResponse, FileSearchResult } from '@wsls/shared';
import { ApiError } from '../errors.js';
import type { IgnoreRules } from './ignore.js';

const MAX_FILES = 100_000;
const MAX_RESULTS = 200;
const TIMEOUT_MS = 10_000;

/**
 * Fuzzy shoda: znaky dotazu musí v cestě následovat v pořadí.
 * Skóre preferuje shodu v názvu souboru, souvislé úseky a začátky slov.
 */
export function fuzzyMatch(query: string, path: string): { score: number; matches: number[] } | null {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return null;
  const p = path.toLowerCase();
  const nameStart = path.lastIndexOf('/') + 1;
  // Nejdřív zkusit celý dotaz jako podřetězec (nejlepší shoda).
  const sub = p.indexOf(q, nameStart) >= 0 ? p.indexOf(q, nameStart) : p.indexOf(q);
  if (sub >= 0) {
    const matches = Array.from({ length: q.length }, (_, i) => sub + i);
    let score = 1000 - path.length + (sub >= nameStart ? 500 : 0) + (sub === nameStart ? 200 : 0);
    if (p.slice(nameStart) === q || p.slice(nameStart).startsWith(q + '.')) score += 300;
    return { score, matches };
  }
  const matches: number[] = [];
  let qi = 0;
  let score = 0;
  let prev = -2;
  for (let i = 0; i < p.length && qi < q.length; i++) {
    if (p[i] === q[qi]) {
      matches.push(i);
      if (i === prev + 1) score += 5;
      if (i === 0 || '/-_. '.includes(p[i - 1]!)) score += 8;
      if (i >= nameStart) score += 3;
      prev = i;
      qi++;
    }
  }
  if (qi < q.length) return null;
  return { score: score - path.length * 0.1, matches };
}

const CACHE_MS = 5000;

export class SearchService {
  private cache = new Map<string, { at: number; value: Promise<{ files: string[]; source: 'rg' | 'fs'; truncated: boolean }> }>();

  constructor(private readonly rules: IgnoreRules) {}

  /** Zneplatní cache seznamu souborů (např. po přidání/smazání souboru). */
  invalidate(root: string): void {
    this.cache.delete(root);
  }

  /** Seznam souborů projektu: přes `rg --files` (respektuje .gitignore), fallback průchod FS. */
  async listFiles(root: string, signal?: AbortSignal): Promise<{ files: string[]; source: 'rg' | 'fs'; truncated: boolean }> {
    try {
      return { ...(await this.listWithRg(root, signal)), source: 'rg' };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return { ...(await this.listWithFs(root)), source: 'fs' };
    }
  }

  async searchFiles(root: string, query: string): Promise<{ results: FileSearchResult[]; source: 'rg' | 'fs'; truncated: boolean }> {
    let entry = this.cache.get(root);
    if (!entry || Date.now() - entry.at > CACHE_MS) {
      entry = { at: Date.now(), value: this.listFiles(root) };
      entry.value.catch(() => this.cache.delete(root));
      this.cache.set(root, entry);
    }
    const { files, source, truncated } = await entry.value;
    const scored: { path: string; score: number; matches: number[] }[] = [];
    for (const f of files) {
      const m = fuzzyMatch(query, f);
      if (m) scored.push({ path: f, ...m });
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return {
      results: scored.slice(0, MAX_RESULTS).map(({ path, matches }) => ({ path, matches })),
      source,
      truncated: truncated || scored.length > MAX_RESULTS,
    };
  }

  private listWithRg(root: string, signal?: AbortSignal): Promise<{ files: string[]; truncated: boolean }> {
    return new Promise((resolve, reject) => {
      const args = ['--files', '--hidden', '--no-messages', '--no-config'];
      for (const g of this.rules.rgExcludeGlobs()) args.push('--glob', g);
      const child = spawn('rg', args, { cwd: root, shell: false, stdio: ['ignore', 'pipe', 'ignore'], signal });
      const files: string[] = [];
      let buf = '';
      let truncated = false;
      const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (!l) continue;
          if (files.length >= MAX_FILES) {
            truncated = true;
            child.kill('SIGTERM');
            break;
          }
          files.push(l.startsWith('./') ? l.slice(2) : l);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', () => {
        clearTimeout(timer);
        if (buf && files.length < MAX_FILES) files.push(buf);
        resolve({ files, truncated });
      });
    });
  }

  private async listWithFs(root: string): Promise<{ files: string[]; truncated: boolean }> {
    const files: string[] = [];
    let truncated = false;
    const walk = async (rel: string): Promise<void> => {
      if (truncated) return;
      let ents;
      try {
        ents = await readdir(rel ? join(root, rel) : root, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (this.rules.isHidden(childRel, e.name) || this.rules.isExcluded(childRel, e.name)) continue;
        if (e.isDirectory()) await walk(childRel);
        else if (e.isFile()) {
          files.push(childRel);
          if (files.length >= MAX_FILES) {
            truncated = true;
            return;
          }
        }
      }
    };
    await walk('');
    return { files, truncated };
  }
}

/* ---------------- hledání v obsahu (rg --json) ---------------- */

export const CONTENT_MAX_MATCHES = 1000;
const CONTENT_MAX_PER_FILE = 50;
const CONTENT_MAX_OUTPUT = 64 * 1024 * 1024;
const PREVIEW_MAX = 240;
const PREVIEW_BEFORE = 60;

type RgText = { text?: string; bytes?: string };

function rgText(t: RgText | undefined): { str: string; buf: Buffer } | null {
  if (!t) return null;
  if (typeof t.text === 'string') return { str: t.text, buf: Buffer.from(t.text, 'utf8') };
  if (typeof t.bytes === 'string') {
    const buf = Buffer.from(t.bytes, 'base64');
    return { str: buf.toString('utf8'), buf };
  }
  return null;
}

/** Bajtový offset v UTF-8 řádku → index v JS řetězci (UTF-16). Neplatné sekvence se počítají jako U+FFFD. */
function utf16Index(buf: Buffer, byteOffset: number): number {
  return buf.subarray(0, Math.max(0, Math.min(byteOffset, buf.length))).toString('utf8').length;
}

/**
 * Náhled řádku pro výsledek: bez konce řádku, u dlouhých řádků výřez kolem první shody.
 * Rozsahy jsou v UTF-16 indexech náhledu; `col`/`length` v celém řádku (pro skok v editoru).
 */
export function buildPreview(line: string, lineBuf: Buffer, byteRanges: [number, number][], lineNumber: number): ContentSearchMatch {
  const full = line.replace(/\r?\n$/, '');
  const ranges = byteRanges.map(([a, b]) => [utf16Index(lineBuf, a), utf16Index(lineBuf, b)] as [number, number]).filter(([a]) => a <= full.length);
  const first = ranges[0] ?? [0, 0];
  let start = 0;
  let end = full.length;
  if (full.length > PREVIEW_MAX) {
    start = Math.max(0, first[0] - PREVIEW_BEFORE);
    end = Math.min(full.length, start + PREVIEW_MAX);
    start = Math.max(0, end - PREVIEW_MAX);
  }
  const cutStart = start > 0;
  // vedoucí odsazení v náhledu nepomáhá (ale nesmí uříznout shodu)
  if (!cutStart) start = Math.min(/^\s*/.exec(full)![0].length, first[0]);
  const text = full.slice(start, end);
  const mapped: [number, number][] = [];
  for (const [a, b] of ranges) {
    if (a === b) {
      if (a >= start && a <= end) mapped.push([a - start, a - start]);
      continue;
    }
    const ca = Math.max(a, start);
    const cb = Math.min(b, end);
    if (cb > ca) mapped.push([ca - start, cb - start]);
  }
  return {
    line: lineNumber,
    col: first[0] + 1,
    length: Math.max(0, Math.min(first[1], full.length) - first[0]),
    text,
    cutStart,
    cutEnd: end < full.length,
    ranges: mapped,
    count: byteRanges.length,
  };
}

/** Sběr výsledků z `rg --json` (řádek po řádku), s limity. */
export class RgJsonCollector {
  readonly files: ContentSearchFile[] = [];
  totalMatches = 0;
  truncated = false;
  private current: ContentSearchFile | null = null;

  /** @returns false = dosažen limit, hledání ukončit */
  push(jsonLine: string): boolean {
    if (!jsonLine) return true;
    let msg: { type?: string; data?: { path?: RgText; lines?: RgText; line_number?: number; submatches?: { start: number; end: number }[] } };
    try {
      msg = JSON.parse(jsonLine);
    } catch {
      return true;
    }
    if (msg.type !== 'match' || !msg.data) return true;
    const path = msg.data.path?.text;
    // cesty, které nejsou platné UTF-8, nejde v IDE otevřít – přeskočit
    if (typeof path !== 'string') return true;
    const rel = path.startsWith('./') ? path.slice(2) : path;
    const lines = rgText(msg.data.lines);
    if (!lines || typeof msg.data.line_number !== 'number') return true;
    if (!this.current || this.current.path !== rel) {
      this.current = { path: rel, matches: [] };
      this.files.push(this.current);
    }
    const byteRanges = (msg.data.submatches ?? []).map((m) => [m.start, m.end] as [number, number]);
    this.current.matches.push(buildPreview(lines.str, lines.buf, byteRanges, msg.data.line_number));
    this.totalMatches += Math.max(1, byteRanges.length);
    if (this.totalMatches >= CONTENT_MAX_MATCHES) {
      this.truncated = true;
      return false;
    }
    return true;
  }
}

export interface ContentSearchOptions {
  rgExcludeGlobs: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Argumenty rg – dotaz i globy jako samostatné položky (žádný shell). */
export function contentSearchArgs(q: ContentSearchQuery, rgExcludeGlobs: string[]): string[] {
  const args = ['--json', '--no-config', '--hidden', '--sort=path', '--max-count', String(CONTENT_MAX_PER_FILE), '--max-filesize', '2M'];
  args.push(q.case ? '--case-sensitive' : '--ignore-case');
  if (!q.regex) args.push('--fixed-strings');
  if (q.word) args.push('--word-regexp');
  for (const g of q.include) args.push('--glob', g);
  for (const g of q.exclude) args.push('--glob', g.startsWith('!') ? g.slice(1) : `!${g}`);
  // skryté a vyloučené položky z konfigurace mají přednost (poslední glob vyhrává)
  for (const g of rgExcludeGlobs) args.push('--glob', g);
  args.push('--regexp', q.q, '--', '.');
  return args;
}

export function searchContent(root: string, q: ContentSearchQuery, opts: ContentSearchOptions): Promise<ContentSearchResponse> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn('rg', contentSearchArgs(q, opts.rgExcludeGlobs), { cwd: root, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const col = new RgJsonCollector();
    let buf = '';
    let outBytes = 0;
    let err = '';
    let stopped = false;
    let timedOut = false;
    let aborted = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill('SIGTERM');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs ?? TIMEOUT_MS);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stopped) return;
      outBytes += chunk.length;
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!col.push(l)) return stop();
      }
      if (outBytes > CONTENT_MAX_OUTPUT) {
        col.truncated = true;
        stop();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => (err = (err + d).slice(-4000)));
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (e.code === 'ENOENT') reject(new ApiError(503, 'RG_UNAVAILABLE', 'Hledání v obsahu vyžaduje ripgrep: sudo apt install ripgrep'));
      else reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (!stopped && buf) col.push(buf);
      if (aborted) return reject(new ApiError(499 as number, 'BAD_REQUEST', 'Hledání zrušeno.'));
      // kód 2 = chyba; s nějakými výsledky jde jen o nečitelné soubory, bez nich o chybný dotaz
      if (code === 2 && !stopped && col.totalMatches === 0 && /regex|literal|error parsing|glob/i.test(err)) {
        const msg = err
          .replace(/^rg: /gm, '')
          .split('\n')
          .map((l) => l.trimEnd())
          .filter((l) => l && !/^Consider enabling|^When multiline/.test(l))
          .slice(0, 6)
          .join('\n');
        return reject(new ApiError(400, 'INVALID_QUERY', msg || 'Neplatný dotaz.'));
      }
      resolve({ files: col.files, totalMatches: col.totalMatches, truncated: col.truncated, timedOut, elapsedMs: Date.now() - started });
    });
  });
}
