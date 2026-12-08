import { signal } from '@preact/signals';
import type { BackendLogEntry } from '@wsls/shared';
import { onServerEvent } from '../../app/store';
import { api } from '../../services/api';

const MAX = 1000;

/** Log backendu (Výstup → Backend): načte se při prvním zobrazení, pak přibývá z událostí. */
export const backendLogs = signal<BackendLogEntry[] | null>(null);
export const backendLogsError = signal<string | null>(null);

export async function loadBackendLogs(): Promise<void> {
  try {
    const r = await api<{ entries: BackendLogEntry[] }>('GET', '/api/system/logs');
    const known = backendLogs.value ?? [];
    const last = r.entries.at(-1)?.seq ?? 0;
    // záznamy, které mezitím přišly událostí, nezdvojit
    backendLogs.value = [...r.entries.filter((e) => e.level !== 'debug'), ...known.filter((e) => e.seq > last)].slice(-MAX);
    backendLogsError.value = null;
  } catch (err) {
    backendLogsError.value = (err as Error).message;
  }
}

onServerEvent((e) => {
  if (e.type !== 'backend-log' || !backendLogs.value) return;
  backendLogs.value = [...backendLogs.value, e.entry].slice(-MAX);
});
