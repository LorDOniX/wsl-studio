import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileSearchResult } from '@wsls/shared';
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
