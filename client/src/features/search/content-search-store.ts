import { signal } from '@preact/signals';
import type { ContentSearchResponse } from '@wsls/shared';
import { api, errorMessage } from '../../services/api';

/** Režim levého panelu Hledání: názvy souborů (Ctrl+P) nebo obsah (Ctrl+Shift+F). */
export const searchMode = signal<'files' | 'content'>('files');

export interface ContentQueryState {
  q: string;
  regex: boolean;
  case: boolean;
  word: boolean;
  include: string;
  exclude: string;
}

export const contentQuery = signal<ContentQueryState>({ q: '', regex: false, case: false, word: false, include: '', exclude: '' });
export const contentResult = signal<{ projectId: string; key: string; res: ContentSearchResponse } | null>(null);
export const contentLoading = signal(false);
export const contentError = signal<string | null>(null);

let ctrl: AbortController | null = null;

export function queryKey(projectId: string, q: ContentQueryState): string {
  return JSON.stringify([projectId, q.q, q.regex, q.case, q.word, q.include.trim(), q.exclude.trim()]);
}

/** Spustí hledání; předchozí běžící hledání zruší (server ukončí rg). */
export async function runContentSearch(projectId: string, force = false): Promise<void> {
  const q = contentQuery.value;
  const key = queryKey(projectId, q);
  if (!force && contentResult.value?.key === key && !contentError.value) return;
  ctrl?.abort();
  ctrl = null;
  if (!q.q.trim()) {
    contentResult.value = null;
    contentError.value = null;
    contentLoading.value = false;
    return;
  }
  const c = new AbortController();
  ctrl = c;
  contentLoading.value = true;
  const params = new URLSearchParams({ q: q.q, regex: q.regex ? '1' : '0', case: q.case ? '1' : '0', word: q.word ? '1' : '0' });
  if (q.include.trim()) params.set('include', q.include.trim());
  if (q.exclude.trim()) params.set('exclude', q.exclude.trim());
  try {
    const res = await api<ContentSearchResponse>('GET', `/api/projects/${projectId}/search/content?${params}`, undefined, { signal: c.signal });
    if (ctrl !== c) return;
    contentResult.value = { projectId, key, res };
    contentError.value = null;
  } catch (err) {
    if (c.signal.aborted || ctrl !== c) return;
    contentResult.value = null;
    contentError.value = errorMessage(err);
  } finally {
    if (ctrl === c) {
      contentLoading.value = false;
      ctrl = null;
    }
  }
}

export function cancelContentSearch(): void {
  ctrl?.abort();
  ctrl = null;
  contentLoading.value = false;
}
