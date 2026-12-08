import { computed, effect, signal } from '@preact/signals';
import { z } from 'zod';
import type { OutputEntry, ProjectScripts, RunConfig, RunInfo } from '@wsls/shared';
import { api, ApiRequestError, errorMessage } from '../../services/api';
import { loadPref, savePref } from '../../services/storage';
import {
  activeProjectId,
  notify,
  notifyError,
  onFsEvents,
  onServerEvent,
  openSession,
  setLayout,
} from '../../app/store';
import { confirmDialog } from '../../components/Dialog';

/* ---------------- stav ---------------- */

export const runs = signal<RunInfo[]>([]);
export const runConfigs = signal<Record<string, RunConfig[]>>({});
export const projectScripts = signal<Record<string, ProjectScripts | { loadError: string }>>({});
export const outputEntries = signal<Record<string, OutputEntry[]>>({});
/** Naposledy použitá konfigurace per projekt (tlačítko ▶ v horní liště). */
export const selectedConfig = signal<Record<string, string>>(loadPref('run:selected', z.record(z.string(), z.string()), {}));
effect(() => savePref('run:selected', selectedConfig.value));
/** Úloha zvolená pro náhled (jinak se vybere automaticky). */
export const previewRunChoice = signal<Record<string, string>>({});

export const ACTIVE_STATES = new Set<RunInfo['state']>(['starting', 'running', 'stopping']);
export const isActive = (r: RunInfo) => ACTIVE_STATES.has(r.state);

export const projectRuns = computed(() => runs.value.filter((r) => r.projectId === activeProjectId.value));
export const projectConfigs = computed(() => (activeProjectId.value ? (runConfigs.value[activeProjectId.value] ?? []) : []));
export const projectOutput = computed(() => (activeProjectId.value ? (outputEntries.value[activeProjectId.value] ?? []) : []));

/** Port náhledu úlohy: z konfigurace (zdroj pravdy). Detekovaná adresa je jen nabídka. */
export function previewUrlOf(r: RunInfo): string | null {
  return r.previewPort ? `http://localhost:${r.previewPort}${r.previewPath}` : null;
}

/** Úloha pro náhled: ručně zvolená, jinak nejnovější běžící s portem, jinak nejnovější s portem. */
export const previewRun = computed<RunInfo | null>(() => {
  const pid = activeProjectId.value;
  if (!pid) return null;
  const list = projectRuns.value;
  const chosen = previewRunChoice.value[pid];
  const byChoice = chosen ? list.find((r) => r.id === chosen) : undefined;
  if (byChoice) return byChoice;
  const withPort = [...list].reverse().filter((r) => r.previewPort || r.detectedUrl);
  return withPort.find(isActive) ?? withPort[0] ?? null;
});

/* ---------------- načítání ---------------- */

const upsert = (r: RunInfo) => {
  const i = runs.value.findIndex((x) => x.id === r.id);
  runs.value = i >= 0 ? runs.value.map((x, j) => (j === i ? r : x)) : [...runs.value, r];
};

export async function refreshRuns(): Promise<void> {
  try {
    runs.value = (await api<{ runs: RunInfo[] }>('GET', '/api/runs')).runs;
  } catch {
    /* chyba spojení se ukáže jinde */
  }
}

export async function refreshScripts(projectId: string): Promise<void> {
  try {
    const s = await api<ProjectScripts>('GET', `/api/projects/${projectId}/scripts`);
    projectScripts.value = { ...projectScripts.value, [projectId]: s };
  } catch (err) {
    projectScripts.value = { ...projectScripts.value, [projectId]: { loadError: errorMessage(err) } };
  }
}

export async function refreshProjectRunData(projectId: string): Promise<void> {
  await Promise.all([
    refreshRuns(),
    refreshScripts(projectId),
    api<{ configs: RunConfig[] }>('GET', `/api/projects/${projectId}/run-configs`)
      .then((r) => (runConfigs.value = { ...runConfigs.value, [projectId]: r.configs }))
      .catch(() => undefined),
    api<{ entries: OutputEntry[] }>('GET', `/api/projects/${projectId}/output`)
      .then((r) => (outputEntries.value = { ...outputEntries.value, [projectId]: r.entries }))
      .catch(() => undefined),
  ]);
}

onServerEvent((e) => {
  switch (e.type) {
    case 'run': {
      const prev = runs.value.find((r) => r.id === e.run.id);
      upsert(e.run);
      if (prev && prev.state !== e.run.state && e.run.state === 'failed' && e.run.projectId === activeProjectId.value) {
        notify('error', `Úloha ${e.run.name} skončila chybou${e.run.exitCode !== null ? ` (kód ${e.run.exitCode})` : ''}. Log je v jejím terminálu.`);
      }
      break;
    }
    case 'run-removed':
      runs.value = runs.value.filter((r) => r.id !== e.runId);
      break;
    case 'run-configs':
      runConfigs.value = { ...runConfigs.value, [e.projectId]: e.configs };
      break;
    case 'output': {
      const list = [...(outputEntries.value[e.entry.projectId] ?? []), e.entry].slice(-300);
      outputEntries.value = { ...outputEntries.value, [e.entry.projectId]: list };
      break;
    }
  }
});

onFsEvents({
  // Odběr projektu je aktivní / po výpadku spojení → dorovnat stav.
  resync: (pid) => void refreshProjectRunData(pid),
  changes: (pid, changes) => {
    if (changes.some((c) => c.path === 'package.json' || /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(c.path))) {
      void refreshScripts(pid);
    }
  },
});

/* ---------------- akce ---------------- */

export function openRunLog(r: RunInfo): void {
  setLayout({ panelVisible: true, bottomTab: 'terminal' });
  openSession(r.sessionId);
}

export async function startRun(
  projectId: string,
  target: { configId: string } | { script: string },
  opts: { restart?: boolean; ignorePortInUse?: boolean } = {},
): Promise<RunInfo | null> {
  try {
    const { run } = await api<{ run: RunInfo }>('POST', `/api/projects/${projectId}/runs`, { ...target, ...opts });
    upsert(run);
    selectedConfig.value = { ...selectedConfig.value, [projectId]: run.configId };
    // Nový běh je i cílem náhledu.
    previewRunChoice.value = { ...previewRunChoice.value, [projectId]: run.id };
    return run;
  } catch (err) {
    if (err instanceof ApiRequestError && err.code === 'RUN_ACTIVE' && !opts.restart) {
      const ok = await confirmDialog({
        title: 'Úloha už běží',
        message: 'Restartovat ji? Běžící proces se nejdřív zastaví (Ctrl+C, případně řízená eskalace).',
        confirmLabel: 'Restartovat',
      });
      return ok ? startRun(projectId, target, { ...opts, restart: true }) : null;
    }
    if (err instanceof ApiRequestError && err.code === 'PORT_IN_USE' && !opts.ignorePortInUse) {
      const ok = await confirmDialog({
        title: 'Port je obsazený',
        message: `${err.message} Pokud úlohu spustíš, náhled může ukazovat ten jiný proces.`,
        confirmLabel: 'Spustit přesto',
      });
      return ok ? startRun(projectId, target, { ...opts, ignorePortInUse: true }) : null;
    }
    notifyError('Spuštění úlohy', err);
    return null;
  }
}

export async function stopRun(r: RunInfo): Promise<void> {
  try {
    upsert((await api<{ run: RunInfo }>('POST', `/api/runs/${r.id}/stop`)).run);
  } catch (err) {
    notifyError('Zastavení úlohy', err);
  }
}

export async function removeRun(r: RunInfo): Promise<void> {
  const ok = await confirmDialog({
    title: 'Zavřít úlohu?',
    message: `Ukončí se i terminál s logem úlohy „${r.name}“. Konfigurace zůstane.`,
    confirmLabel: 'Zavřít',
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/runs/${r.id}`, { confirm: true });
    runs.value = runs.value.filter((x) => x.id !== r.id);
  } catch (err) {
    notifyError('Zavření úlohy', err);
  }
}

export async function saveConfig(projectId: string, id: string | null, data: Omit<RunConfig, 'id' | 'projectId'>): Promise<RunConfig | null> {
  try {
    const { config } = id
      ? await api<{ config: RunConfig }>('PATCH', `/api/projects/${projectId}/run-configs/${id}`, data)
      : await api<{ config: RunConfig }>('POST', `/api/projects/${projectId}/run-configs`, data);
    const list = runConfigs.value[projectId] ?? [];
    runConfigs.value = {
      ...runConfigs.value,
      [projectId]: list.some((c) => c.id === config.id) ? list.map((c) => (c.id === config.id ? config : c)) : [...list, config],
    };
    return config;
  } catch (err) {
    notifyError('Uložení konfigurace', err);
    return null;
  }
}

export async function deleteConfig(c: RunConfig): Promise<void> {
  const ok = await confirmDialog({ title: 'Smazat konfiguraci?', message: `Konfigurace „${c.name}“ se odstraní.`, confirmLabel: 'Smazat', danger: true });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${c.projectId}/run-configs/${c.id}`, { confirm: true });
    runConfigs.value = { ...runConfigs.value, [c.projectId]: (runConfigs.value[c.projectId] ?? []).filter((x) => x.id !== c.id) };
  } catch (err) {
    notifyError('Smazání konfigurace', err);
  }
}

/** „Použít port z výstupu pro náhled“ – uloží se do konfigurace (zdroj pravdy). */
export async function usePortForPreview(r: RunInfo): Promise<void> {
  if (!r.detectedUrl) return;
  const u = new URL(r.detectedUrl);
  const cfg = (runConfigs.value[r.projectId] ?? []).find((c) => c.id === r.configId);
  if (!cfg) return notify('warn', 'Konfigurace úlohy už neexistuje.');
  const { id: _id, projectId: _p, ...rest } = cfg;
  await saveConfig(r.projectId, cfg.id, { ...rest, previewPort: Number(u.port), previewPath: u.pathname || '/' });
}
