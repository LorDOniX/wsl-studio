import { computed, signal } from '@preact/signals';
import { z } from 'zod';
import type { editor as MonacoEditorNs } from 'monaco-editor';
import type { FileContent, FsChange, WriteResult } from '@wsls/shared';
import { api, ApiRequestError, errorMessage } from '../../services/api';
import { loadPref, savePref } from '../../services/storage';
import { activeProjectId, notify, onFsEvents } from '../../app/store';
import { choiceDialog } from '../../components/Dialog';

type MonacoModule = typeof import('./monaco');
type ITextModel = MonacoEditorNs.ITextModel;
type ViewState = MonacoEditorNs.ICodeEditorViewState | null;

/* ---------------- líné načtení Monaca ---------------- */

let monacoPromise: Promise<MonacoModule> | null = null;
export const monacoReady = signal(false);
export function loadMonaco(): Promise<MonacoModule> {
  monacoPromise ??= import('./monaco').then((m) => {
    monacoReady.value = true;
    m.monaco.editor.onDidChangeMarkers(() => updateProblems(m));
    return m;
  });
  return monacoPromise;
}

/* ---------------- stav otevřených souborů ---------------- */

export type OpenKind = 'loading' | 'text' | 'image' | 'binary' | 'too-large' | 'error';

export interface OpenFileState {
  key: string;
  projectId: string;
  path: string;
  kind: OpenKind;
  error?: string;
  size?: number;
  limit?: number;
  mime?: string;
  /** revize disku (u obrázků pro obnovení náhledu) */
  revision?: string;
  dirty: boolean;
  saving: boolean;
  conflict: { diskRevision: string; diskContent: string } | null;
  conflictHidden: boolean;
  deletedOnDisk: boolean;
  eol?: 'LF' | 'CRLF';
  bom?: boolean;
  language?: string;
}

interface ModelEntry {
  model: ITextModel;
  baseRevision: string | null;
  savedAltId: number;
  viewState: ViewState;
  dispose: () => void;
}

export const openFiles = signal<Record<string, OpenFileState>>({});
const models = new Map<string, ModelEntry>();
/** pořadí záložek podle projektu */
export const tabsByProject = signal<Record<string, string[]>>({});
export const activeTabByProject = signal<Record<string, string | null>>({});
/** klíč souboru, pro který je zobrazené porovnání disk ↔ buffer */
export const diffKey = signal<string | null>(null);
/** pozice kurzoru aktivního editoru pro stavovou lištu */
export const cursorInfo = signal<{ line: number; col: number; selected: number; indent: string } | null>(null);

export const fileKey = (projectId: string, path: string) => `${projectId}:${path}`;

export const activeTabs = computed(() => {
  const pid = activeProjectId.value;
  return pid ? (tabsByProject.value[pid] ?? []) : [];
});
export const activeKey = computed(() => {
  const pid = activeProjectId.value;
  return pid ? (activeTabByProject.value[pid] ?? null) : null;
});
export const activeFile = computed(() => (activeKey.value ? (openFiles.value[activeKey.value] ?? null) : null));
export const dirtyCount = computed(() => Object.values(openFiles.value).filter((f) => f.dirty).length);

function patch(key: string, p: Partial<OpenFileState>): void {
  const cur = openFiles.value[key];
  if (!cur) return;
  openFiles.value = { ...openFiles.value, [key]: { ...cur, ...p } };
}

export function getModel(key: string): ITextModel | null {
  return models.get(key)?.model ?? null;
}

export function setViewState(key: string, vs: ViewState): void {
  const e = models.get(key);
  if (e) e.viewState = vs;
  persistEditorPrefs(openFiles.value[key]?.projectId ?? '');
}

export function getViewState(key: string): ViewState {
  return models.get(key)?.viewState ?? null;
}

/* ---------------- autosave ---------------- */

export type AutosaveMode = 'off' | 'afterDelay';
export const autosave = signal<AutosaveMode>(loadPref('autosave', z.enum(['off', 'afterDelay']), 'off'));
export function setAutosave(mode: AutosaveMode): void {
  autosave.value = mode;
  savePref('autosave', mode, 0);
}
const AUTOSAVE_DELAY_MS = 1000;
const autosaveTimers = new Map<string, number>();

/* ---------------- perzistence záložek ---------------- */

const EditorPrefs = z.object({
  tabs: z.array(z.string().max(4096)).max(100),
  active: z.string().max(4096).nullable(),
  viewStates: z.record(z.string(), z.unknown()),
});

function persistEditorPrefs(projectId: string): void {
  if (!projectId) return;
  const keys = tabsByProject.value[projectId] ?? [];
  const viewStates: Record<string, unknown> = {};
  for (const k of keys) {
    const vs = models.get(k)?.viewState;
    if (vs) viewStates[openFiles.value[k]!.path] = vs;
  }
  const active = activeTabByProject.value[projectId];
  savePref(`project:${projectId}:editor`, {
    tabs: keys.map((k) => openFiles.value[k]?.path).filter(Boolean),
    active: active ? (openFiles.value[active]?.path ?? null) : null,
    viewStates,
  });
}

const restored = new Set<string>();
/** Po otevření projektu obnoví jeho záložky (jen poprvé v tomto okně). */
export async function restoreTabs(projectId: string): Promise<void> {
  if (restored.has(projectId)) return;
  restored.add(projectId);
  const prefs = loadPref(`project:${projectId}:editor`, EditorPrefs, { tabs: [], active: null, viewStates: {} });
  const missing: string[] = [];
  // Pokud uživatel během obnovy sám něco otevře, jeho volbu nepřebíjíme.
  const activeBefore = activeTabByProject.value[projectId] ?? null;
  for (const path of prefs.tabs) {
    const ok = await openFile(projectId, path, { activate: false, viewState: (prefs.viewStates[path] as ViewState) ?? null, quiet: true });
    if (!ok) missing.push(path);
  }
  const userActivated = (activeTabByProject.value[projectId] ?? null) !== activeBefore;
  if (userActivated) {
    persistEditorPrefs(projectId);
  } else if (prefs.active && (tabsByProject.value[projectId] ?? []).includes(fileKey(projectId, prefs.active))) {
    activate(projectId, fileKey(projectId, prefs.active));
  } else if (!activeTabByProject.value[projectId]) {
    const first = tabsByProject.value[projectId]?.[0];
    if (first) activate(projectId, first);
  }
  if (missing.length) notify('info', `Některé dříve otevřené soubory už neexistují: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''}`);
}

/* ---------------- otevírání ---------------- */

/** Zvýší se při každé aktivaci souboru (např. skryje porovnání z Gitu). */
export const fileActivated = signal<{ projectId: string; seq: number } | null>(null);

function activate(projectId: string, key: string | null): void {
  fileActivated.value = { projectId, seq: (fileActivated.value?.seq ?? 0) + 1 };
  activeTabByProject.value = { ...activeTabByProject.value, [projectId]: key };
  persistEditorPrefs(projectId);
}

export function activateTab(key: string): void {
  const f = openFiles.value[key];
  if (f) activate(f.projectId, key);
}

/** Požadavek na posun editoru na řádek (zpracuje MonacoHost). */
export const revealRequest = signal<{ key: string; line: number; col: number; length?: number; seq: number } | null>(null);
let revealSeq = 0;

export async function openFile(
  projectId: string,
  path: string,
  opts: { activate?: boolean; viewState?: ViewState; reveal?: { line: number; col: number; length?: number }; quiet?: boolean } = {},
): Promise<boolean> {
  const key = fileKey(projectId, path);
  const shouldActivate = opts.activate !== false;
  if (openFiles.value[key]) {
    if (shouldActivate) activate(projectId, key);
    if (opts.reveal) revealRequest.value = { key, ...opts.reveal, seq: ++revealSeq };
    return true;
  }
  openFiles.value = {
    ...openFiles.value,
    [key]: { key, projectId, path, kind: 'loading', dirty: false, saving: false, conflict: null, conflictHidden: false, deletedOnDisk: false },
  };
  tabsByProject.value = { ...tabsByProject.value, [projectId]: [...(tabsByProject.value[projectId] ?? []), key] };
  if (shouldActivate) activate(projectId, key);

  let content: FileContent;
  try {
    content = await api<FileContent>('GET', `/api/projects/${projectId}/file?path=${encodeURIComponent(path)}`);
  } catch (err) {
    if (opts.quiet) {
      removeTab(key);
      return false;
    }
    patch(key, { kind: 'error', error: errorMessage(err) });
    return false;
  }
  if (!openFiles.value[key]) return false; // mezitím zavřeno

  if (content.kind === 'text') {
    const m = await loadMonaco();
    const uri = m.modelUri(projectId, path);
    m.monaco.editor.getModel(uri)?.dispose();
    const model = m.monaco.editor.createModel(content.content, m.languageFor(path), uri);
    const entry: ModelEntry = {
      model,
      baseRevision: content.revision,
      savedAltId: model.getAlternativeVersionId(),
      viewState: opts.viewState ?? null,
      dispose: () => undefined,
    };
    const sub = model.onDidChangeContent(() => onModelChanged(key));
    entry.dispose = () => sub.dispose();
    models.set(key, entry);
    patch(key, { kind: 'text', revision: content.revision, size: content.size, eol: content.eol, bom: content.bom, language: model.getLanguageId() });
  } else if (content.kind === 'image') {
    patch(key, { kind: 'image', mime: content.mime, size: content.size, revision: content.revision });
  } else if (content.kind === 'binary') {
    patch(key, { kind: 'binary', size: content.size, revision: content.revision });
  } else {
    patch(key, { kind: 'too-large', size: content.size, limit: content.limit });
  }
  if (opts.reveal) revealRequest.value = { key, ...opts.reveal, seq: ++revealSeq };
  persistEditorPrefs(projectId);
  return true;
}

function onModelChanged(key: string): void {
  const e = models.get(key);
  const f = openFiles.value[key];
  if (!e || !f) return;
  const dirty = e.model.getAlternativeVersionId() !== e.savedAltId;
  if (dirty !== f.dirty) patch(key, { dirty });
  if (dirty && autosave.value === 'afterDelay' && !f.conflict && !f.deletedOnDisk) {
    const prev = autosaveTimers.get(key);
    if (prev) clearTimeout(prev);
    autosaveTimers.set(
      key,
      window.setTimeout(() => {
        autosaveTimers.delete(key);
        void saveFile(key, { auto: true });
      }, AUTOSAVE_DELAY_MS),
    );
  }
}

/* ---------------- ukládání ---------------- */

/**
 * Uloží buffer s očekávanou revizí. Při konfliktu (soubor změnil někdo jiný) nic nepřepíše,
 * načte verzi z disku a nabídne řešení. `overwriteRevision` = vědomé přepsání konkrétní revize.
 */
export async function saveFile(key: string, opts: { overwriteRevision?: string; auto?: boolean } = {}): Promise<boolean> {
  const e = models.get(key);
  const f = openFiles.value[key];
  if (!e || !f || f.kind !== 'text') return false;
  if (f.conflict && opts.overwriteRevision === undefined) {
    patch(key, { conflictHidden: false });
    if (!opts.auto) notify('warn', `${f.path}: soubor se na disku změnil – vyřeš konflikt (porovnat / načíst / přepsat).`);
    return false;
  }
  if (f.saving) return false;
  const altAtSave = e.model.getAlternativeVersionId();
  const expectedRevision = opts.overwriteRevision ?? (f.deletedOnDisk ? null : e.baseRevision);
  patch(key, { saving: true });
  try {
    const r = await api<WriteResult>('PUT', `/api/projects/${f.projectId}/file`, {
      path: f.path,
      content: e.model.getValue(),
      expectedRevision,
      bom: f.bom ?? false,
    });
    e.baseRevision = r.revision;
    e.savedAltId = altAtSave;
    patch(key, {
      saving: false,
      dirty: e.model.getAlternativeVersionId() !== altAtSave,
      conflict: null,
      conflictHidden: false,
      deletedOnDisk: false,
      revision: r.revision,
      size: r.size,
    });
    if (diffKey.value === key) diffKey.value = null;
    return true;
  } catch (err) {
    patch(key, { saving: false });
    if (err instanceof ApiRequestError && (err.code === 'REVISION_CONFLICT' || err.code === 'ENTRY_EXISTS')) {
      await refreshFromDisk(key, { forceConflict: true });
      notify('warn', `${f.path}: soubor byl mezitím změněn na disku. Nic nebylo přepsáno.`);
      return false;
    }
    notify('error', `Uložení ${f.path} selhalo: ${errorMessage(err)}`);
    return false;
  }
}

export async function saveAll(projectId?: string): Promise<void> {
  for (const f of Object.values(openFiles.value)) {
    if (f.dirty && (!projectId || f.projectId === projectId)) await saveFile(f.key);
  }
}

/* ---------------- externí změny ---------------- */

function applyContent(e: ModelEntry, content: string): void {
  // pushEditOperations zachová undo historii; pozici kurzoru Monaco přizpůsobí.
  const full = e.model.getFullModelRange();
  e.model.pushEditOperations([], [{ range: full, text: content }], () => null);
  e.model.pushStackElement();
}

/** Načte stav souboru z disku a podle stavu bufferu ho převezme nebo ohlásí konflikt. */
export async function refreshFromDisk(key: string, opts: { forceConflict?: boolean } = {}): Promise<void> {
  const f = openFiles.value[key];
  if (!f) return;
  let content: FileContent;
  try {
    content = await api<FileContent>('GET', `/api/projects/${f.projectId}/file?path=${encodeURIComponent(f.path)}`);
  } catch (err) {
    if (err instanceof ApiRequestError && err.code === 'NOT_FOUND') patch(key, { deletedOnDisk: true });
    return;
  }
  const cur = openFiles.value[key];
  if (!cur) return;
  if (cur.kind !== 'text' || content.kind !== 'text') {
    patch(key, { deletedOnDisk: false, revision: 'revision' in content ? content.revision : undefined, size: content.size });
    return;
  }
  const e = models.get(key);
  if (!e) return;
  if (content.revision === e.baseRevision && !cur.deletedOnDisk) return; // vlastní zápis / beze změny
  if (!cur.dirty && !opts.forceConflict) {
    applyContent(e, content.content);
    e.baseRevision = content.revision;
    e.savedAltId = e.model.getAlternativeVersionId();
    patch(key, { dirty: false, deletedOnDisk: false, conflict: null, revision: content.revision, size: content.size });
    return;
  }
  if (e.model.getValue() === content.content) {
    // Disk obsahuje totéž co buffer – žádný skutečný konflikt.
    e.baseRevision = content.revision;
    e.savedAltId = e.model.getAlternativeVersionId();
    patch(key, { dirty: false, deletedOnDisk: false, conflict: null, revision: content.revision });
    return;
  }
  patch(key, {
    deletedOnDisk: false,
    conflict: { diskRevision: content.revision, diskContent: content.content },
    conflictHidden: false,
  });
}

/** Zahodí změny v bufferu a převezme verzi z disku (volá se po potvrzení). */
export function acceptDisk(key: string): void {
  const e = models.get(key);
  const f = openFiles.value[key];
  if (!e || !f?.conflict) return;
  applyContent(e, f.conflict.diskContent);
  e.baseRevision = f.conflict.diskRevision;
  e.savedAltId = e.model.getAlternativeVersionId();
  patch(key, { conflict: null, conflictHidden: false, dirty: false, revision: f.conflict.diskRevision });
  if (diffKey.value === key) diffKey.value = null;
}

export function hideConflict(key: string): void {
  patch(key, { conflictHidden: true });
}

const pendingChecks = new Map<string, number>();
function scheduleCheck(key: string): void {
  const prev = pendingChecks.get(key);
  if (prev) clearTimeout(prev);
  pendingChecks.set(
    key,
    window.setTimeout(() => {
      pendingChecks.delete(key);
      void refreshFromDisk(key);
    }, 80),
  );
}

/** Zpracování událostí watcheru pro otevřené soubory. */
export function handleFsChanges(projectId: string, changes: FsChange[]): void {
  const open = Object.values(openFiles.value).filter((f) => f.projectId === projectId);
  if (!open.length) return;
  for (const c of changes) {
    for (const f of open) {
      const under = f.path === c.path || f.path.startsWith(c.path + '/');
      if (!under) continue;
      if (c.kind === 'unlink' || c.kind === 'unlinkDir') {
        // smazání může být i součást atomického zápisu (rename) – ověřit dotazem
        scheduleCheck(f.key);
      } else if (f.path === c.path) scheduleCheck(f.key);
    }
  }
}

export function resyncProjectFiles(projectId: string): void {
  for (const f of Object.values(openFiles.value)) if (f.projectId === projectId) scheduleCheck(f.key);
}

/* ---------------- zavírání ---------------- */

function removeTab(key: string): void {
  const f = openFiles.value[key];
  if (!f) return;
  const e = models.get(key);
  if (e) {
    e.dispose();
    e.model.dispose();
    models.delete(key);
  }
  const timer = autosaveTimers.get(key);
  if (timer) clearTimeout(timer);
  const tabs = (tabsByProject.value[f.projectId] ?? []).filter((k) => k !== key);
  tabsByProject.value = { ...tabsByProject.value, [f.projectId]: tabs };
  const rest = { ...openFiles.value };
  delete rest[key];
  openFiles.value = rest;
  if (activeTabByProject.value[f.projectId] === key) {
    const old = (tabsByProject.peek()[f.projectId] ?? []);
    activate(f.projectId, old.at(-1) ?? null);
  }
  if (diffKey.value === key) diffKey.value = null;
  persistEditorPrefs(f.projectId);
}

/** Zavře záložku; u neuložené se zeptá (Uložit / Neukládat / Zrušit). */
export async function closeTab(key: string): Promise<boolean> {
  const f = openFiles.value[key];
  if (!f) return true;
  if (f.dirty) {
    const choice = await choiceDialog({
      title: 'Uložit změny?',
      message: `Soubor „${f.path}“ obsahuje neuložené změny.`,
      choices: [
        { id: 'save', label: 'Uložit', primary: true },
        { id: 'discard', label: 'Neukládat', danger: true },
      ],
    });
    if (choice === null) return false;
    if (choice === 'save' && !(await saveFile(key))) return false;
  }
  removeTab(key);
  return true;
}

export async function closeTabs(keys: string[]): Promise<void> {
  for (const k of keys) if (!(await closeTab(k))) return;
}

/** Po smazání z IDE: čisté záložky zavřít, neuložené ponechat označené jako smazané. */
export function onEntryDeleted(projectId: string, path: string): void {
  for (const f of Object.values(openFiles.value)) {
    if (f.projectId !== projectId || !(f.path === path || f.path.startsWith(path + '/'))) continue;
    if (f.dirty) patch(f.key, { deletedOnDisk: true });
    else removeTab(f.key);
  }
}

/** Po přejmenování/přesunu z IDE přesune otevřené soubory na nové cesty (buffer zůstane). */
export async function onEntryRenamed(projectId: string, from: string, to: string): Promise<void> {
  const affected = Object.values(openFiles.value).filter(
    (f) => f.projectId === projectId && (f.path === from || f.path.startsWith(from + '/')),
  );
  if (!affected.length) return;
  const m = await loadMonaco();
  for (const f of affected) {
    const newPath = to + f.path.slice(from.length);
    const newKey = fileKey(projectId, newPath);
    const old = models.get(f.key);
    const state: OpenFileState = { ...f, key: newKey, path: newPath };
    if (old) {
      const uri = m.modelUri(projectId, newPath);
      m.monaco.editor.getModel(uri)?.dispose();
      const model = m.monaco.editor.createModel(old.model.getValue(), m.languageFor(newPath), uri);
      const entry: ModelEntry = {
        model,
        baseRevision: old.baseRevision,
        savedAltId: f.dirty ? -1 : model.getAlternativeVersionId(),
        viewState: old.viewState,
        dispose: () => undefined,
      };
      const sub = model.onDidChangeContent(() => onModelChanged(newKey));
      entry.dispose = () => sub.dispose();
      old.dispose();
      old.model.dispose();
      models.delete(f.key);
      models.set(newKey, entry);
      state.language = model.getLanguageId();
    }
    const files = { ...openFiles.value };
    delete files[f.key];
    files[newKey] = state;
    openFiles.value = files;
    tabsByProject.value = {
      ...tabsByProject.value,
      [projectId]: (tabsByProject.value[projectId] ?? []).map((k) => (k === f.key ? newKey : k)),
    };
    if (activeTabByProject.value[projectId] === f.key) activate(projectId, newKey);
  }
  persistEditorPrefs(projectId);
}

/* ---------------- Problémy (Monaco markers) ---------------- */

export interface Problem {
  projectId: string;
  path: string;
  line: number;
  col: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  source: string;
}
export const problems = signal<Problem[]>([]);

function updateProblems(m: MonacoModule): void {
  const out: Problem[] = [];
  for (const mk of m.monaco.editor.getModelMarkers({})) {
    const id = m.parseModelUri(mk.resource);
    if (!id) continue;
    const sev = mk.severity >= 8 ? 'error' : mk.severity >= 4 ? 'warning' : 'info';
    if (sev === 'info') continue;
    out.push({
      ...id,
      line: mk.startLineNumber,
      col: mk.startColumn,
      severity: sev,
      message: mk.message,
      source: mk.source ?? mk.owner,
    });
  }
  out.sort((a, b) => (a.severity === b.severity ? a.path.localeCompare(b.path) || a.line - b.line : a.severity === 'error' ? -1 : 1));
  problems.value = out;
}

/* ---------------- ochrana neuložené práce ---------------- */

window.addEventListener('beforeunload', (e) => {
  if (dirtyCount.value > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});

onFsEvents({ changes: handleFsChanges, resync: resyncProjectFiles });
