import { computed, effect, signal } from '@preact/signals';
import type { ProjectTypings } from '@wsls/shared';
import { api, errorMessage } from '../../services/api';
import { activeProjectId } from '../../app/store';
import { loadMonaco, monacoReady, openFiles } from './editor-store';

/*
 * Typy z node_modules + tsconfig pro IntelliSense Monaca. Načítají se, až je v projektu otevřený TS/JS soubor,
 * drží se v paměti per projekt a v Monacu jsou vždy jen typy aktivního projektu.
 */

export interface TypingsState {
  state: 'loading' | 'ready' | 'error';
  data: ProjectTypings | null;
  error: string | null;
}

export const typingsStates = signal<Record<string, TypingsState>>({});
export const activeTypings = computed<TypingsState | null>(() => (activeProjectId.value ? (typingsStates.value[activeProjectId.value] ?? null) : null));

const SCRIPT_RE = /\.(m|c)?(t|j)sx?$/i;
const set = (pid: string, s: TypingsState) => (typingsStates.value = { ...typingsStates.value, [pid]: s });

export async function loadTypings(pid: string): Promise<void> {
  const prev = typingsStates.value[pid];
  if (prev?.state === 'loading') return;
  set(pid, { state: 'loading', data: prev?.data ?? null, error: null });
  try {
    const data = await api<ProjectTypings>('GET', `/api/projects/${pid}/typings`);
    set(pid, { state: 'ready', data, error: null });
  } catch (err) {
    set(pid, { state: 'error', data: prev?.data ?? null, error: errorMessage(err) });
  }
}

effect(() => {
  const pid = activeProjectId.value;
  const st = pid ? typingsStates.value[pid] : undefined;
  const hasScripts = !!pid && Object.values(openFiles.value).some((f) => f.projectId === pid && SCRIPT_RE.test(f.path));
  if (pid && hasScripts && !st) void loadTypings(pid);
  // Monaco se kvůli typům nenačítá – aplikuje se, až ho načte editor (monacoReady)
  if (!monacoReady.value) return;
  const data = st?.data ?? null;
  void loadMonaco().then((m) => m.applyTypings(pid, data));
});
