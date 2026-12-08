import { computed, effect, signal } from '@preact/signals';
import { z } from 'zod';
import type { GitBranches, GitChange, GitDiff, GitDiffMode, GitOpResult, GitResetPreview, GitStash, GitStatus, GitStatusResponse } from '@wsls/shared';
import { api, ApiRequestError, errorMessage } from '../../services/api';
import { loadPref, savePref } from '../../services/storage';
import { activeProjectId, createTerminal, notify, notifyError, onFsEvents, onServerEvent, setLayout } from '../../app/store';
import { choiceDialog, confirmDialog } from '../../components/Dialog';
import { dirtyCount, fileActivated, openFiles } from '../editor/editor-store';

/* ---------------- stav ---------------- */

interface GitState {
  data: GitStatusResponse | null;
  error: string | null;
  loading: boolean;
}

export const gitStates = signal<Record<string, GitState>>({});
/** Probíhající operace per projekt (popisek pro indikaci průběhu), null = nic. */
export const gitBusy = signal<Record<string, string | null>>({});

export const projectGit = computed<GitState | null>(() => (activeProjectId.value ? (gitStates.value[activeProjectId.value] ?? null) : null));
export const projectRepo = computed<GitStatus | null>(() => {
  const d = projectGit.value?.data;
  return d && d.isRepo ? d : null;
});

/** Počet změněných souborů (badge v railu). */
export const gitChangeCount = computed(() => {
  const s = projectRepo.value;
  if (!s) return 0;
  return new Set([...s.staged, ...s.unstaged, ...s.untracked, ...s.conflicted].map((c) => c.path)).size;
});

/* ---------------- dekorace Exploreru ---------------- */

export interface GitDeco {
  letter: string;
  cls: 'modified' | 'added' | 'deleted' | 'untracked' | 'conflict' | 'renamed';
  title: string;
}

/** Písmeno/barva pro soubor podle posledního statusu; složky dostanou nejzávažnější stav obsahu. */
export const gitDecorations = computed(() => {
  const files = new Map<string, GitDeco>();
  const dirs = new Map<string, GitDeco['cls']>();
  const s = projectRepo.value;
  if (!s) return { files, dirs };
  const rank: Record<GitDeco['cls'], number> = { conflict: 5, modified: 3, renamed: 3, deleted: 2, added: 2, untracked: 1 };
  const put = (path: string, d: GitDeco) => {
    const cur = files.get(path);
    if (!cur || rank[d.cls] > rank[cur.cls]) files.set(path, d);
    const parts = path.replace(/\/$/, '').split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const c = dirs.get(dir);
      if (!c || rank[d.cls] > rank[c]) dirs.set(dir, d.cls);
    }
  };
  for (const c of s.untracked) put(c.path.replace(/\/$/, ''), { letter: 'U', cls: 'untracked', title: 'Nesledovaný (untracked)' });
  for (const c of s.staged) {
    if (c.status === 'A') put(c.path, { letter: 'A', cls: 'added', title: 'Přidaný (připraveno)' });
    else if (c.status === 'R' || c.status === 'C') put(c.path, { letter: c.status, cls: 'renamed', title: `Přejmenováno z ${c.origPath ?? '?'}` });
    else if (c.status === 'D') put(c.path, { letter: 'D', cls: 'deleted', title: 'Smazaný (připraveno)' });
    else put(c.path, { letter: 'M', cls: 'modified', title: 'Změněný (připraveno)' });
  }
  for (const c of s.unstaged) {
    if (c.status === 'D') put(c.path, { letter: 'D', cls: 'deleted', title: 'Smazaný' });
    else put(c.path, { letter: 'M', cls: 'modified', title: 'Změněný' });
  }
  for (const c of s.conflicted) put(c.path, { letter: 'C', cls: 'conflict', title: `Konflikt (${c.conflict ?? 'U'})` });
  return { files, dirs };
});

/* ---------------- načítání ---------------- */

const inflight = new Map<string, Promise<void>>();
const again = new Set<string>();
const timers = new Map<string, number>();

function patchState(pid: string, p: Partial<GitState>): void {
  const cur = gitStates.value[pid] ?? { data: null, error: null, loading: false };
  gitStates.value = { ...gitStates.value, [pid]: { ...cur, ...p } };
}

/** Načte status; souběžné požadavky se sloučí (po doběhnutí se případně načte ještě jednou). */
export function refreshGit(pid: string): Promise<void> {
  const running = inflight.get(pid);
  if (running) {
    again.add(pid);
    return running;
  }
  patchState(pid, { loading: true });
  const p = api<GitStatusResponse>('GET', `/api/projects/${pid}/git/status`)
    .then((data) => {
      patchState(pid, { data, error: null, loading: false });
      void reloadGitDiff(pid);
    })
    .catch((err) => patchState(pid, { error: errorMessage(err), loading: false }))
    .finally(() => {
      inflight.delete(pid);
      if (again.delete(pid)) void refreshGit(pid);
    });
  inflight.set(pid, p);
  return p;
}

export function scheduleGitRefresh(pid: string, ms = 400): void {
  const t = timers.get(pid);
  if (t) clearTimeout(t);
  timers.set(
    pid,
    window.setTimeout(() => {
      timers.delete(pid);
      void refreshGit(pid);
    }, ms),
  );
}

onServerEvent((e) => {
  if (e.type === 'git-changed') scheduleGitRefresh(e.projectId, 150);
});

onFsEvents({
  resync: (pid) => void refreshGit(pid),
  changes: (pid) => scheduleGitRefresh(pid, 500),
});

// Změny v souborech, které watcher nevidí (vyloučené složky), se dorovnají při návratu do okna.
window.addEventListener('focus', () => {
  const pid = activeProjectId.value;
  if (pid) scheduleGitRefresh(pid, 100);
});

/* ---------------- zpráva commitu ---------------- */

const drafts = signal<Record<string, string>>({});
export function commitDraft(pid: string): string {
  if (!(pid in drafts.value)) drafts.value = { ...drafts.value, [pid]: loadPref(`project:${pid}:git:message`, z.string().max(65536), '') };
  return drafts.value[pid] ?? '';
}
export function setCommitDraft(pid: string, text: string): void {
  drafts.value = { ...drafts.value, [pid]: text };
  savePref(`project:${pid}:git:message`, text);
}

/* ---------------- porovnání ---------------- */

export interface GitDiffView {
  projectId: string;
  change: GitChange;
  mode: GitDiffMode;
  data: GitDiff | null;
  error: string | null;
  /** zobrazeno místo aktivního souboru (jinak jen záložka) */
  active: boolean;
}
export const gitDiffs = signal<Record<string, GitDiffView | null>>({});
export const projectDiff = computed(() => (activeProjectId.value ? (gitDiffs.value[activeProjectId.value] ?? null) : null));

const setDiff = (pid: string, v: GitDiffView | null) => (gitDiffs.value = { ...gitDiffs.value, [pid]: v });

export async function openGitDiff(pid: string, change: GitChange, mode: GitDiffMode): Promise<void> {
  const view: GitDiffView = { projectId: pid, change, mode, data: null, error: null, active: true };
  setDiff(pid, view);
  const q = new URLSearchParams({ path: change.path, mode });
  if (mode === 'staged' && change.origPath) q.set('origPath', change.origPath);
  try {
    const data = await api<GitDiff>('GET', `/api/projects/${pid}/git/diff?${q}`);
    if (gitDiffs.value[pid] === view) setDiff(pid, { ...view, data });
  } catch (err) {
    if (gitDiffs.value[pid] === view) setDiff(pid, { ...view, error: errorMessage(err) });
  }
}

export function closeGitDiff(pid: string): void {
  setDiff(pid, null);
}
export function showGitDiff(pid: string): void {
  const d = gitDiffs.value[pid];
  if (d) setDiff(pid, { ...d, active: true });
}

// Aktivace souboru v editoru (záložka, Explorer, hledání) porovnání odsune do záložky.
effect(() => {
  const a = fileActivated.value;
  if (!a) return;
  const d = gitDiffs.peek()[a.projectId];
  if (d?.active) setDiff(a.projectId, { ...d, active: false });
});

/** Po změně statusu tiše obnovit otevřené porovnání (soubor se mohl změnit); starý obsah zůstane do načtení nového. */
async function reloadGitDiff(pid: string): Promise<void> {
  const d = gitDiffs.value[pid];
  if (!d || (!d.data && !d.error)) return;
  const s = gitStates.value[pid]?.data;
  // Položka se mohla přesunout (stage/unstage) – najít její aktuální podobu.
  const list = s?.isRepo ? { staged: s.staged, unstaged: s.unstaged, untracked: s.untracked, conflict: s.conflicted }[d.mode] : [];
  const change = list.find((c) => c.path === d.change.path) ?? d.change;
  const q = new URLSearchParams({ path: change.path, mode: d.mode });
  if (d.mode === 'staged' && change.origPath) q.set('origPath', change.origPath);
  try {
    const data = await api<GitDiff>('GET', `/api/projects/${pid}/git/diff?${q}`);
    const cur = gitDiffs.value[pid];
    if (cur && cur.change.path === d.change.path && cur.mode === d.mode) {
      const same = cur.data && cur.data.original === data.original && cur.data.modified === data.modified && cur.data.binary === data.binary;
      if (!same || cur.change !== change) setDiff(pid, { ...cur, change, data, error: null });
    }
  } catch {
    /* ponechat poslední obsah */
  }
}

/* ---------------- operace ---------------- */

async function op<T>(pid: string, label: string, fn: () => Promise<T>): Promise<T | null> {
  if (gitBusy.value[pid]) {
    notify('info', `Počkej, až doběhne: ${gitBusy.value[pid]}.`);
    return null;
  }
  gitBusy.value = { ...gitBusy.value, [pid]: label };
  try {
    return await fn();
  } catch (err) {
    await handleGitError(pid, label, err);
    return null;
  } finally {
    gitBusy.value = { ...gitBusy.value, [pid]: null };
    void refreshGit(pid);
  }
}

/** Příkaz, který si uživatel spustí v terminálu (přihlášení se do IDE neukládá). */
const AUTH_COMMANDS: Record<string, string> = {
  fetch: 'git fetch',
  pull: 'git pull --ff-only',
  push: 'git push',
};

async function handleGitError(pid: string, label: string, err: unknown, command?: string): Promise<void> {
  if (err instanceof ApiRequestError && err.code === 'GIT_AUTH_REQUIRED') {
    const choice = await choiceDialog({
      title: 'Vyžaduje přihlášení',
      message: (
        <>
          <p>{err.message}</p>
          <p class="muted small">
            V terminálu se otevře relace s předvyplněným příkazem <code>{command ?? lastNetworkCommand ?? 'git fetch'}</code> – potvrdíš ho Enterem a přihlásíš
            se tam (SSH klíč, token, credential helper).
          </p>
        </>
      ),
      choices: [
        { id: 'terminal', label: 'Otevřít terminál', primary: true },
        { id: 'cancel', label: 'Zavřít' },
      ],
    });
    if (choice === 'terminal') await createTerminal(pid, { prefill: command ?? lastNetworkCommand ?? 'git fetch', name: 'Git přihlášení' });
    return;
  }
  notifyError(label, err);
}
let lastNetworkCommand: string | null = null;

export async function stage(pid: string, changes: GitChange[]): Promise<void> {
  if (!changes.length) return;
  await op(pid, 'Stage', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/stage`, { paths: changes.map((c) => c.path) }));
}

export async function unstage(pid: string, changes: GitChange[]): Promise<void> {
  if (!changes.length) return;
  // U přejmenování se vrací obě cesty (nová i původní).
  const paths = [...new Set(changes.flatMap((c) => (c.origPath ? [c.path, c.origPath] : [c.path])))];
  await op(pid, 'Unstage', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/unstage`, { paths }));
}

export async function markResolved(pid: string, changes: GitChange[]): Promise<void> {
  const ok = await confirmDialog({
    title: 'Označit jako vyřešené?',
    message: `${changes.length === 1 ? `Soubor ${changes[0]!.path}` : `${changes.length} souborů`} se přidá do indexu (git add). Zkontroluj, že v nich nezůstaly konfliktní značky <<<<<<< / >>>>>>>.`,
    confirmLabel: 'Označit (git add)',
  });
  if (ok) await stage(pid, changes);
}

export async function commit(pid: string, message: string): Promise<boolean> {
  const s = gitStates.value[pid]?.data;
  if (s?.isRepo && s.outside.staged > 0) {
    const ok = await confirmDialog({
      title: 'Commit zahrne i změny mimo projekt',
      message: `V repozitáři je připraveno ${s.outside.staged} změn mimo adresář projektu. Commit je zahrne také.`,
      confirmLabel: 'Commitnout vše',
    });
    if (!ok) return false;
  }
  const res = await op(pid, 'Commit', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/commit`, { message }));
  if (!res) return false;
  setCommitDraft(pid, '');
  notify('info', `Commit ${res.commit ?? ''} vytvořen.`, 4000);
  return true;
}

export async function fetchRemote(pid: string): Promise<void> {
  lastNetworkCommand = AUTH_COMMANDS.fetch!;
  const res = await op(pid, 'Fetch', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/fetch`, {}));
  if (res) notify('info', 'Fetch dokončen.', 3000);
}

export async function pull(pid: string): Promise<void> {
  const s = gitStates.value[pid]?.data;
  const ok = await confirmDialog({
    title: 'Stáhnout změny (pull)?',
    message: (
      <>
        Spustí se <code>git pull --ff-only</code>
        {s?.isRepo && s.upstream ? ` z ${s.upstream}` : ''}. Soubory v projektu se mohou změnit; nikdy nevznikne merge commit.
        {dirtyCount.value > 0 && <p class="warn-text">V editoru máš {dirtyCount.value} neuložených souborů – při změně na disku uvidíš konflikt.</p>}
      </>
    ),
    confirmLabel: 'Pull',
  });
  if (!ok) return;
  lastNetworkCommand = AUTH_COMMANDS.pull!;
  const res = await op(pid, 'Pull', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/pull`, {}));
  if (res) notify('info', 'Pull dokončen.', 3000);
}

export async function push(pid: string): Promise<void> {
  const s = gitStates.value[pid]?.data;
  if (!s?.isRepo || !s.branch) return notify('warn', 'Není aktivní žádná větev (odpojená HEAD).');
  if (!s.upstream) return pushSetUpstream(pid, s.branch);
  const ok = await confirmDialog({
    title: 'Odeslat commity (push)?',
    message: `Větev ${s.branch} → ${s.upstream}${s.ahead != null ? ` (${s.ahead} commitů)` : ''}. Bez --force: odmítnutý push se jen oznámí.`,
    confirmLabel: 'Push',
  });
  if (!ok) return;
  lastNetworkCommand = AUTH_COMMANDS.push!;
  const res = await op(pid, 'Push', async () => {
    try {
      return await api<GitOpResult>('POST', `/api/projects/${pid}/git/push`, {});
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'GIT_NO_UPSTREAM') return 'no-upstream' as const;
      throw err;
    }
  });
  if (res === 'no-upstream') return pushSetUpstream(pid, s.branch);
  if (res) notify('info', 'Push dokončen.', 3000);
}

async function pushSetUpstream(pid: string, branch: string): Promise<void> {
  const ok = await confirmDialog({
    title: 'Větev nemá upstream',
    message: (
      <>
        Větev <b>{branch}</b> zatím na vzdáleném repozitáři není. Odeslat ji a nastavit sledování (<code>git push -u origin {branch}</code>)?
      </>
    ),
    confirmLabel: 'Odeslat a sledovat',
  });
  if (!ok) return;
  lastNetworkCommand = `git push -u origin ${branch}`;
  const res = await op(pid, 'Push', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/push`, { setUpstream: true }));
  if (res) notify('info', `Větev ${branch} odeslána.`, 3000);
}

export async function loadBranches(pid: string): Promise<GitBranches | null> {
  try {
    return await api<GitBranches>('GET', `/api/projects/${pid}/git/branches`);
  } catch (err) {
    notifyError('Větve', err);
    return null;
  }
}

export async function switchBranch(pid: string, branch: string, create: boolean): Promise<void> {
  if (dirtyCount.value > 0) {
    const ok = await confirmDialog({
      title: 'Neuložené soubory v editoru',
      message: `Máš ${dirtyCount.value} neuložených souborů. Přepnutí větve může změnit soubory na disku a u neuložených uvidíš konflikt. Pokračovat?`,
      confirmLabel: create ? 'Vytvořit větev' : 'Přepnout',
    });
    if (!ok) return;
  }
  const res = await op(pid, create ? 'Nová větev' : 'Přepnutí větve', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/switch`, { branch, create }));
  if (res) notify('info', create ? `Vytvořena větev ${branch}.` : `Přepnuto na ${branch}.`, 3000);
}

export function openGitView(): void {
  setLayout({ sidebarVisible: true, activeView: 'git' });
}

/* ---------------- destruktivní operace: zahodit změny, stash, srovnat s remote ---------------- */

/** Neuložené soubory editoru v projektu, kterých se týkají dané cesty (u adresářů `dir/` vše pod nimi). */
export function dirtyPathsUnder(pid: string, paths: string[] | null): string[] {
  const out: string[] = [];
  for (const f of Object.values(openFiles.value)) {
    if (f.projectId !== pid || !f.dirty) continue;
    if (!paths || paths.some((p) => (p.endsWith('/') ? f.path.startsWith(p) : f.path === p))) out.push(f.path);
  }
  return out;
}

function PathList({ paths, total, max = 12 }: { paths: string[]; total?: number; max?: number }) {
  const all = total ?? paths.length;
  return (
    <ul class="git-path-list">
      {paths.slice(0, max).map((p) => (
        <li key={p}>
          <code>{p}</code>
        </li>
      ))}
      {all > Math.min(max, paths.length) && <li class="muted">… a dalších {all - Math.min(max, paths.length)}</li>}
    </ul>
  );
}

/**
 * Zahodit změny: u sledovaných souborů `git restore --worktree` (připravené části zůstanou),
 * nesledované se přesunou do koše IDE.
 */
export async function discardChanges(pid: string, changes: GitChange[], mode: 'unstaged' | 'untracked'): Promise<void> {
  if (!changes.length) return;
  const paths = changes.map((c) => c.path);
  const dirty = dirtyPathsUnder(pid, paths);
  const one = paths.length === 1;
  const ok = await confirmDialog({
    title:
      mode === 'untracked'
        ? one
          ? 'Přesunout nesledovaný soubor do koše?'
          : `Přesunout ${paths.length} nesledovaných položek do koše?`
        : one
          ? 'Zahodit změny v souboru?'
          : `Zahodit změny v ${paths.length} souborech?`,
    message: (
      <>
        <PathList paths={paths} />
        {mode === 'untracked' ? (
          <p>
            Položky se přesunou do koše IDE (adresář <code>trash</code> ve stavovém adresáři WSL Studia, výchozí <code>~/.local/state/wsl-studio/trash</code>;
            uchovává se 14 dní) – odtud je můžeš vrátit ručně.
          </p>
        ) : (
          <p>
            Nepřipravené změny se <b>nevratně</b> zahodí (<code>git restore --worktree</code>) a soubory se vrátí do stavu z indexu. Připravené (staged) změny
            zůstanou.
          </p>
        )}
        {dirty.length > 0 && (
          <p class="warn-text">
            V editoru {dirty.length === 1 ? `máš neuložený soubor ${dirty[0]}` : `máš ${dirty.length} neuložených souborů`} – po zahození uvidíš konflikt s
            diskem.
          </p>
        )}
      </>
    ),
    confirmLabel: mode === 'untracked' ? 'Přesunout do koše' : 'Zahodit změny',
    danger: true,
  });
  if (!ok) return;
  const res = await op(pid, 'Zahodit změny', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/discard`, { paths, confirm: true }));
  if (res) notify('info', res.trashDir ? `Hotovo. Nesledované položky jsou v koši: ${res.trashDir}` : 'Změny zahozeny.', res.trashDir ? 10000 : 3000);
}

/** Otevřený dialog Gitu (stash / srovnání s remote) – jeden pro celou aplikaci. */
export const gitDialog = signal<{ kind: 'stash' | 'reset'; pid: string } | null>(null);
export const openStashDialog = (pid: string) => (gitDialog.value = { kind: 'stash', pid });
export const openResetDialog = (pid: string) => (gitDialog.value = { kind: 'reset', pid });
export const closeGitDialog = () => (gitDialog.value = null);

export async function loadStashes(pid: string): Promise<GitStash[]> {
  const r = await api<{ stashes: GitStash[] }>('GET', `/api/projects/${pid}/git/stashes`);
  return r.stashes;
}

export async function stashPush(pid: string, message: string, includeUntracked: boolean): Promise<boolean> {
  const res = await op(pid, 'Stash', () =>
    api<GitOpResult>('POST', `/api/projects/${pid}/git/stash`, { message: message.trim() || undefined, includeUntracked }),
  );
  if (res) notify('info', 'Změny uloženy do stash.', 3000);
  return !!res;
}

export async function stashApply(pid: string, s: GitStash, pop: boolean): Promise<boolean> {
  const res = await op(pid, pop ? 'Stash pop' : 'Stash apply', () =>
    api<GitOpResult>('POST', `/api/projects/${pid}/git/stash/apply`, { index: s.index, hash: s.hash, pop }),
  );
  if (res) notify('info', pop ? `stash@{${s.index}} obnoven a odstraněn.` : `stash@{${s.index}} obnoven.`, 3000);
  return !!res;
}

export async function stashDrop(pid: string, s: GitStash): Promise<boolean> {
  const res = await op(pid, 'Stash drop', () =>
    api<GitOpResult>('POST', `/api/projects/${pid}/git/stash/drop`, { index: s.index, hash: s.hash, confirm: true }),
  );
  if (res) notify('info', `stash@{${s.index}} smazán.`, 3000);
  return !!res;
}

export async function loadResetPreview(pid: string): Promise<GitResetPreview> {
  return api<GitResetPreview>('GET', `/api/projects/${pid}/git/reset-preview`);
}

export async function resetToUpstream(pid: string, p: GitResetPreview, backup: boolean, removeUntracked: boolean): Promise<boolean> {
  const res = await op(pid, 'Srovnat s remote', () =>
    api<GitOpResult>('POST', `/api/projects/${pid}/git/reset-upstream`, { confirm: true, head: p.head, upstreamHash: p.upstreamHash, backup, removeUntracked }),
  );
  if (!res) return false;
  notify(
    'info',
    `Větev ${p.branch} srovnána s ${p.upstream}. Předchozí HEAD ${p.head.slice(0, 12)} (vrátíš: git reset --hard ${p.head.slice(0, 12)}).` +
      (res.trashDir ? ` Nesledované položky jsou v koši: ${res.trashDir}` : ''),
    12000,
  );
  return true;
}

/** Fetch bez hlášky (z náhledu resetu); vrací, zda proběhl. */
export async function fetchQuiet(pid: string): Promise<boolean> {
  lastNetworkCommand = AUTH_COMMANDS.fetch!;
  return !!(await op(pid, 'Fetch', () => api<GitOpResult>('POST', `/api/projects/${pid}/git/fetch`, {})));
}
