import { computed, effect, signal } from '@preact/signals';
import { z } from 'zod';
import type { HealthInfo, ProjectInfo, ServerEvent, TerminalSessionInfo } from '@wsls/shared';
import { api, ApiRequestError, errorMessage, onUnauthorized } from '../services/api';
import { EventsClient } from '../services/events';
import { loadPref, savePref } from '../services/storage';

/* ---------------- autentizace ---------------- */

export type AuthState = 'checking' | 'authenticated' | 'anonymous';
export const authState = signal<AuthState>('checking');
export const authError = signal<string | null>(null);

/* ---------------- data ze serveru ---------------- */

export const health = signal<HealthInfo | null>(null);
export const projects = signal<ProjectInfo[]>([]);
export const sessions = signal<TerminalSessionInfo[]>([]);

/* ---------------- notifikace ---------------- */

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'warn';
  text: string;
}
export const toasts = signal<Toast[]>([]);
let toastSeq = 0;
export function notify(kind: Toast['kind'], text: string, ms = 6000): void {
  const id = ++toastSeq;
  toasts.value = [...toasts.value.slice(-4), { id, kind, text }];
  window.setTimeout(() => dismissToast(id), ms);
}
export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((t) => t.id !== id);
}
export function notifyError(prefix: string, err: unknown): void {
  notify('error', `${prefix}: ${errorMessage(err)}`);
}

/* ---------------- aktivní projekt ---------------- */

export const activeProjectId = signal<string | null>(loadPref('activeProject', z.string().nullable(), null));
export const activeProject = computed(() => projects.value.find((p) => p.id === activeProjectId.value) ?? null);
effect(() => savePref('activeProject', activeProjectId.value));

/* ---------------- layout ---------------- */

const LayoutSchema = z.object({
  sidebarW: z.number().min(160).max(900),
  sidebarVisible: z.boolean(),
  previewVisible: z.boolean(),
  /** podíl editoru v horní řadě (0–1) */
  editorRatio: z.number().min(0.15).max(0.85),
  panelVisible: z.boolean(),
  /** výška spodního panelu jako podíl pracovní plochy */
  panelRatio: z.number().min(0.12).max(0.85),
  sessionsW: z.number().min(140).max(500),
  activeView: z.enum(['explorer', 'search', 'git', 'run', 'agents', 'docker']),
  bottomTab: z.enum(['terminal', 'git', 'problems', 'output']),
  sessionsFilter: z.enum(['project', 'all']),
});
export type Layout = z.infer<typeof LayoutSchema>;

export const DEFAULT_LAYOUT: Layout = {
  sidebarW: 240,
  sidebarVisible: true,
  previewVisible: true,
  editorRatio: 0.55,
  panelVisible: true,
  panelRatio: 0.33,
  sessionsW: 200,
  activeView: 'explorer',
  bottomTab: 'terminal',
  sessionsFilter: 'project',
};

export const layout = signal<Layout>(loadPref('layout', LayoutSchema, DEFAULT_LAYOUT));
effect(() => savePref('layout', layout.value));

export function setLayout(patch: Partial<Layout>): void {
  layout.value = { ...layout.value, ...patch };
}

/* ---------------- terminály v tomto okně ---------------- */

const TerminalPrefsSchema = z.object({ active: z.string().nullable(), open: z.array(z.string()).max(50) });
function terminalPrefsKey(projectId: string) {
  return `project:${projectId}:terminals`;
}
/** Relace otevřené (připojené) v tomto okně prohlížeče. */
export const openSessionIds = signal<string[]>([]);
export const activeSessionId = signal<string | null>(null);

function restoreTerminalPrefs(projectId: string | null): void {
  if (!projectId) {
    openSessionIds.value = [];
    activeSessionId.value = null;
    return;
  }
  const prefs = loadPref(terminalPrefsKey(projectId), TerminalPrefsSchema, { active: null, open: [] });
  openSessionIds.value = prefs.open;
  activeSessionId.value = prefs.active;
}

effect(() => {
  const pid = activeProjectId.peek();
  const open = openSessionIds.value;
  const active = activeSessionId.value;
  if (pid) savePref(terminalPrefsKey(pid), { open, active });
});

export function openSession(id: string): void {
  if (!openSessionIds.value.includes(id)) openSessionIds.value = [...openSessionIds.value, id];
  activeSessionId.value = id;
}

export function closeSessionView(id: string): void {
  openSessionIds.value = openSessionIds.value.filter((x) => x !== id);
  if (activeSessionId.value === id) activeSessionId.value = openSessionIds.value.at(-1) ?? null;
}

/* ---------------- načítání ---------------- */

export async function refreshHealth(force = false): Promise<void> {
  try {
    health.value = await api<HealthInfo>('GET', `/api/health${force ? '?refresh=1' : ''}`);
  } catch (err) {
    notifyError('Stav backendu', err);
  }
}

export async function refreshProjects(): Promise<void> {
  try {
    const r = await api<{ projects: ProjectInfo[] }>('GET', '/api/projects');
    projects.value = r.projects;
    if (activeProjectId.value && !r.projects.some((p) => p.id === activeProjectId.value)) {
      selectProject(r.projects[0]?.id ?? null);
    } else if (!activeProjectId.value && r.projects.length) {
      selectProject(r.projects[0]!.id);
    }
  } catch (err) {
    notifyError('Načtení projektů', err);
  }
}

export async function refreshSessions(): Promise<void> {
  try {
    const r = await api<{ sessions: TerminalSessionInfo[] }>('GET', '/api/terminals');
    sessions.value = r.sessions;
    // Otevřené pohledy na relace, které už neexistují, zavřít.
    const known = new Set(r.sessions.map((s) => s.id));
    openSessionIds.value = openSessionIds.value.filter((id) => known.has(id));
    if (activeSessionId.value && !known.has(activeSessionId.value)) activeSessionId.value = openSessionIds.value.at(-1) ?? null;
  } catch (err) {
    notifyError('Načtení relací', err);
  }
}

export function selectProject(id: string | null): void {
  const prev = activeProjectId.value;
  if (prev === id) {
    restoreTerminalPrefs(id);
    return;
  }
  if (prev) events.value?.unsubscribe(prev);
  activeProjectId.value = id;
  restoreTerminalPrefs(id);
  if (id) {
    events.value?.subscribe(id);
    void api('POST', `/api/projects/${id}/open`).catch(() => undefined);
  }
}

/* ---------------- události ---------------- */

/** Odběratelé souborových událostí (editor, Explorer) – bez cyklických importů. */
type FsListener = {
  changes?: (projectId: string, changes: import('@wsls/shared').FsChange[]) => void;
  resync?: (projectId: string) => void;
};
const fsListeners = new Set<FsListener>();
export function onFsEvents(l: FsListener): () => void {
  fsListeners.add(l);
  return () => fsListeners.delete(l);
}
/** Obecní odběratelé událostí (run manager, výstup…) – bez cyklických importů. */
const eventListeners = new Set<(e: ServerEvent) => void>();
export function onServerEvent(l: (e: ServerEvent) => void): () => void {
  eventListeners.add(l);
  return () => eventListeners.delete(l);
}
export const watchStatus = signal<Record<string, { mode: 'native' | 'polling' | 'off'; warning: string | null }>>({});
/** Počítadlo zvýšené při (re)synchronizaci – komponenty si podle něj obnoví data. */
export const resyncTick = signal(0);

function onEvent(e: ServerEvent): void {
  switch (e.type) {
    case 'session': {
      const list = sessions.value;
      const idx = list.findIndex((s) => s.id === e.session.id);
      sessions.value = idx >= 0 ? list.map((s, i) => (i === idx ? e.session : s)) : [...list, e.session];
      break;
    }
    case 'session-removed':
      removeSessionLocally(e.sessionId);
      break;
    case 'projects-changed':
      void refreshProjects();
      break;
    case 'health':
      health.value = e.health;
      break;
    case 'fs':
      for (const l of fsListeners) l.changes?.(e.projectId, e.changes);
      break;
    case 'fs-resync':
    case 'subscribed':
      for (const l of fsListeners) l.resync?.(e.projectId);
      break;
    case 'watch-status': {
      const prev = watchStatus.value[e.projectId];
      watchStatus.value = { ...watchStatus.value, [e.projectId]: { mode: e.mode, warning: e.warning } };
      if (e.warning && e.warning !== prev?.warning) notify('warn', e.warning, 10000);
      break;
    }
  }
  for (const l of eventListeners) l(e);
}

function resync(): void {
  void refreshProjects();
  void refreshSessions();
  void refreshHealth();
  resyncTick.value++;
  const pid = activeProjectId.value;
  if (pid) for (const l of fsListeners) l.resync?.(pid);
}

/** Klient /ws/events (signál, aby se komponenty překreslily po jeho vytvoření). */
export const events = signal<EventsClient | null>(null);

export function handleAuthLost(): void {
  if (authState.value === 'authenticated') {
    authState.value = 'anonymous';
    authError.value = 'Přihlášení vypršelo nebo bylo zrušeno.';
  }
  events.value?.dispose();
  events.value = null;
}

onUnauthorized(handleAuthLost);

/** Inicializace po přihlášení. */
export async function startSession(): Promise<void> {
  events.value?.dispose();
  const client = new EventsClient(onEvent, resync, handleAuthLost);
  events.value = client;
  await Promise.all([refreshProjects(), refreshSessions(), refreshHealth()]);
  restoreTerminalPrefs(activeProjectId.value);
  if (activeProjectId.value) client.subscribe(activeProjectId.value);
  client.start();
}

/** Ověření přihlášení; pokud je v URL fragmentu bootstrap token, vymění ho za cookie. */
export async function bootstrapAuth(): Promise<void> {
  const m = /(?:^#|&)token=([A-Za-z0-9_-]{16,256})/.exec(location.hash);
  if (m) {
    // Token z adresního řádku hned odstranit (historie, sdílení obrazovky).
    history.replaceState(null, '', location.pathname + location.search);
    try {
      await api('POST', '/api/auth/bootstrap', { token: m[1] });
    } catch (err) {
      authError.value = errorMessage(err);
    }
  }
  try {
    const r = await api<{ authenticated: boolean }>('GET', '/api/session');
    authState.value = r.authenticated ? 'authenticated' : 'anonymous';
  } catch (err) {
    authState.value = 'anonymous';
    authError.value ??= errorMessage(err);
  }
  if (authState.value === 'authenticated') {
    authError.value = null;
    await startSession();
  }
}

export async function logout(): Promise<void> {
  try {
    await api('POST', '/api/auth/logout');
  } finally {
    handleAuthLost();
    authState.value = 'anonymous';
    authError.value = null;
  }
}

/* ---------------- akce s relacemi ---------------- */

/** Nový terminál; `opts` jako řetězec = pracovní adresář. `prefill` se jen vepíše (Enter dá uživatel). */
export async function createTerminal(projectId: string, opts?: string | { cwd?: string; prefill?: string; name?: string }): Promise<void> {
  const body = typeof opts === 'string' ? { cwd: opts } : (opts ?? {});
  try {
    const r = await api<{ session: TerminalSessionInfo }>('POST', `/api/projects/${projectId}/terminals`, body);
    if (!sessions.value.some((s) => s.id === r.session.id)) sessions.value = [...sessions.value, r.session];
    openSession(r.session.id);
    if (!layout.value.panelVisible || layout.value.bottomTab !== 'terminal') setLayout({ panelVisible: true, bottomTab: 'terminal' });
  } catch (err) {
    notifyError('Nový terminál', err);
  }
}

export async function renameTerminal(id: string, name: string): Promise<void> {
  try {
    await api('PATCH', `/api/terminals/${id}`, { name });
  } catch (err) {
    notifyError('Přejmenování', err);
  }
}

function removeSessionLocally(id: string): void {
  sessions.value = sessions.value.filter((s) => s.id !== id);
  closeSessionView(id);
}

export async function terminateTerminal(id: string): Promise<void> {
  try {
    await api('DELETE', `/api/terminals/${id}`, { confirm: true });
    removeSessionLocally(id);
  } catch (err) {
    // Server relaci nezná (už byla odebrána) → jen uklidit seznam, ne hlásit chybu.
    if (err instanceof ApiRequestError && err.code === 'SESSION_NOT_FOUND') return removeSessionLocally(id);
    notifyError('Ukončení relace', err);
  }
}
