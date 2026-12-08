import { computed, signal } from '@preact/signals';
import type { TscInfo, TscRun, TscMode } from '@wsls/shared';
import { activeProjectId, notify, onFsEvents, onServerEvent } from '../../app/store';
import { api, errorMessage } from '../../services/api';

/** Stav kontroly TypeScriptu per projekt (info o tsconfigu + poslední běh). */
export const tscInfo = signal<Record<string, TscInfo>>({});
/** Projekty, ve kterých se od posledního dokončeného běhu změnil zdrojový soubor (výsledek může být zastaralý). */
export const tscStale = signal<Record<string, boolean>>({});
export const tscError = signal<Record<string, string | null>>({});

export const activeTsc = computed(() => (activeProjectId.value ? (tscInfo.value[activeProjectId.value] ?? null) : null));

/** Počet diagnostik tsc v aktivním projektu (záložka Problémy). */
export const tscCount = computed(() => activeTsc.value?.run?.diagnostics.length ?? 0);

const SOURCE_RE = /\.(m|c)?[jt]sx?$|(^|\/)(tsconfig[^/]*|package)\.json$/;

export async function loadTsc(projectId: string): Promise<void> {
  try {
    const info = await api<TscInfo>('GET', `/api/projects/${projectId}/problems/tsc`);
    tscInfo.value = { ...tscInfo.value, [projectId]: info };
    tscError.value = { ...tscError.value, [projectId]: null };
  } catch (err) {
    tscError.value = { ...tscError.value, [projectId]: errorMessage(err) };
  }
}

export async function startTsc(projectId: string, configs?: string[], mode?: TscMode): Promise<void> {
  try {
    const r = await api<{ run: TscRun }>('POST', `/api/projects/${projectId}/problems/tsc`, configs ? { configs, mode } : {});
    setRun(projectId, r.run);
  } catch (err) {
    notify('error', errorMessage(err));
  }
}

export async function cancelTsc(projectId: string): Promise<void> {
  try {
    await api('POST', `/api/projects/${projectId}/problems/tsc/cancel`, {});
  } catch (err) {
    notify('error', errorMessage(err));
  }
}

function setRun(projectId: string, run: TscRun): void {
  const prev = tscInfo.value[projectId];
  if (prev) tscInfo.value = { ...tscInfo.value, [projectId]: { ...prev, run } };
  else void loadTsc(projectId);
  if (run.state !== 'running') tscStale.value = { ...tscStale.value, [projectId]: false };
}

onServerEvent((e) => {
  if (e.type === 'tsc') setRun(e.projectId, e.run);
});

onFsEvents({
  changes: (pid, changes) => {
    const run = tscInfo.value[pid]?.run;
    if (!run || run.state === 'running' || tscStale.value[pid]) return;
    if (changes.some((c) => SOURCE_RE.test(c.path))) tscStale.value = { ...tscStale.value, [pid]: true };
  },
  resync: (pid) => {
    if (tscInfo.value[pid]) void loadTsc(pid);
  },
});
