import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { z } from 'zod';
import { ChevronRight, ChevronDown, FilePlus, FolderPlus, RefreshCw, ChevronsDownUp, Copy, Pencil, Trash2, TerminalSquare } from 'lucide-preact';
import type { EntryInfo, FsChange, TreeEntry, TreeListing } from '@wsls/shared';
import { api, errorMessage } from '../../services/api';
import { loadPref, savePref } from '../../services/storage';
import { activeProject, createTerminal, notify, notifyError, onFsEvents } from '../../app/store';
import { confirmDialog, promptDialog } from '../../components/Dialog';
import { openContextMenu, type MenuEntry } from '../../components/ContextMenu';
import { activeKey, onEntryDeleted, onEntryRenamed, openFile, openFiles } from '../editor/editor-store';
import { FileIcon } from './file-icons';
import { gitDecorations } from '../git/git-store';

/* ---------------- stav stromu aktivního projektu ---------------- */

type DirState = { status: 'loading' } | { status: 'ok'; entries: TreeEntry[]; truncated: boolean } | { status: 'error'; message: string };

const tree = signal<Record<string, DirState>>({});
const expanded = signal<Set<string>>(new Set());
const selected = signal<string | null>(null);
let currentProject: string | null = null;

const ExpandedPref = z.array(z.string().max(4096)).max(2000);

function persistExpanded(): void {
  if (currentProject) savePref(`project:${currentProject}:explorer`, [...expanded.value]);
}

async function loadDir(projectId: string, path: string): Promise<void> {
  if (!tree.value[path]) tree.value = { ...tree.value, [path]: { status: 'loading' } };
  try {
    const r = await api<TreeListing>('GET', `/api/projects/${projectId}/tree?path=${encodeURIComponent(path)}`);
    if (currentProject !== projectId) return;
    tree.value = { ...tree.value, [path]: { status: 'ok', entries: r.entries, truncated: r.truncated } };
  } catch (err) {
    if (currentProject !== projectId) return;
    // Adresář zmizel → odebrat z rozbalených i z cache.
    const next = { ...tree.value };
    if (path === '') next[path] = { status: 'error', message: errorMessage(err) };
    else delete next[path];
    tree.value = next;
    if (path && expanded.value.has(path)) {
      const ex = new Set(expanded.value);
      ex.delete(path);
      expanded.value = ex;
      persistExpanded();
    }
  }
}

function switchProject(projectId: string | null): void {
  if (projectId === currentProject) return;
  currentProject = projectId;
  tree.value = {};
  selected.value = null;
  if (!projectId) {
    expanded.value = new Set();
    return;
  }
  const saved = loadPref(`project:${projectId}:explorer`, ExpandedPref, []);
  expanded.value = new Set(saved);
  void loadDir(projectId, '');
  for (const p of saved) void loadDir(projectId, p);
}

function reloadLoaded(projectId: string): void {
  for (const p of Object.keys(tree.value)) void loadDir(projectId, p);
}

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/* Události watcheru: znovu načíst jen dotčené (již načtené) adresáře, s krátkým debounce. */
const pendingDirs = new Set<string>();
let reloadTimer: number | null = null;
function onChanges(projectId: string, changes: FsChange[]): void {
  if (projectId !== currentProject) return;
  for (const c of changes) {
    if (c.kind === 'change') continue; // obsah souboru strom nemění
    pendingDirs.add(parentOf(c.path));
    if (c.kind === 'unlinkDir') {
      for (const p of Object.keys(tree.value)) if (p === c.path || p.startsWith(c.path + '/')) pendingDirs.add(p);
    }
  }
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = window.setTimeout(() => {
    reloadTimer = null;
    for (const d of pendingDirs) if (tree.value[d] || d === '') void loadDir(projectId, d);
    pendingDirs.clear();
  }, 100);
}
onFsEvents({ changes: onChanges, resync: (pid) => pid === currentProject && reloadLoaded(pid) });

/* ---------------- akce ---------------- */

const NAME_RE = /^[^/\0]+$/;
function validateName(v: string): string | null {
  if (!v) return 'Zadej název.';
  if (!NAME_RE.test(v)) return 'Název nesmí obsahovat „/“.';
  if (v === '.' || v === '..') return 'Neplatný název.';
  if (v.length > 255) return 'Název je příliš dlouhý.';
  return null;
}

function targetDirFor(path: string | null): string {
  if (!path) return '';
  const entry = findEntry(path);
  if (entry && (entry.type === 'dir' || entry.targetType === 'dir')) return path;
  return parentOf(path);
}

function findEntry(path: string): TreeEntry | null {
  const st = tree.value[parentOf(path)];
  return st?.status === 'ok' ? (st.entries.find((e) => e.path === path) ?? null) : null;
}

async function expand(projectId: string, path: string, open = true): Promise<void> {
  const ex = new Set(expanded.value);
  if (open) ex.add(path);
  else ex.delete(path);
  expanded.value = ex;
  persistExpanded();
  if (open) await loadDir(projectId, path);
}

async function createEntry(projectId: string, kind: 'file' | 'dir', base: string | null): Promise<void> {
  const dir = targetDirFor(base);
  const name = await promptDialog({
    title: kind === 'file' ? 'Nový soubor' : 'Nová složka',
    message: `Umístění: ${dir ? dir + '/' : '(kořen projektu)'}`,
    confirmLabel: 'Vytvořit',
    validate: validateName,
  });
  if (!name) return;
  const path = dir ? `${dir}/${name}` : name;
  try {
    await api('POST', `/api/projects/${projectId}/entries`, { path, kind });
    if (dir) await expand(projectId, dir, true);
    await loadDir(projectId, dir);
    selected.value = path;
    if (kind === 'file') await openFile(projectId, path);
  } catch (err) {
    notifyError(kind === 'file' ? 'Vytvoření souboru' : 'Vytvoření složky', err);
  }
}

async function renameEntry(projectId: string, entry: TreeEntry): Promise<void> {
  const name = await promptDialog({ title: 'Přejmenovat', initial: entry.name, confirmLabel: 'Přejmenovat', validate: validateName });
  if (!name || name === entry.name) return;
  const parent = parentOf(entry.path);
  await moveEntry(projectId, entry.path, parent ? `${parent}/${name}` : name);
}

async function moveEntry(projectId: string, from: string, to: string): Promise<void> {
  try {
    await api('PATCH', `/api/projects/${projectId}/entries`, { from, to });
    await onEntryRenamed(projectId, from, to);
    // rozbalené podadresáře přesunout
    const ex = new Set<string>();
    for (const p of expanded.value) ex.add(p === from || p.startsWith(from + '/') ? to + p.slice(from.length) : p);
    expanded.value = ex;
    persistExpanded();
    await Promise.all([loadDir(projectId, parentOf(from)), loadDir(projectId, parentOf(to))]);
    selected.value = to;
  } catch (err) {
    notifyError('Přesun / přejmenování', err);
  }
}

async function deleteEntry(projectId: string, entry: TreeEntry): Promise<void> {
  let info: EntryInfo | null = null;
  try {
    info = await api<EntryInfo>('GET', `/api/projects/${projectId}/entries/info?path=${encodeURIComponent(entry.path)}`);
  } catch (err) {
    notifyError('Smazání', err);
    return;
  }
  const isDir = info.type === 'dir';
  const ok = await confirmDialog({
    title: isDir ? 'Trvale smazat složku?' : 'Trvale smazat soubor?',
    message: (
      <>
        <p>
          <code>{entry.path}</code>
        </p>
        {isDir && (
          <p>
            Složka obsahuje {info.count}
            {info.countTruncated ? '+' : ''} položek, které budou smazány také.
          </p>
        )}
        {info.type === 'symlink' && <p>Smaže se jen symbolický odkaz, cíl zůstane.</p>}
        <p>
          <b>Smazání je trvalé</b> – soubory se nepřesouvají do koše.
        </p>
      </>
    ),
    confirmLabel: 'Trvale smazat',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/api/projects/${projectId}/entries`, { path: entry.path, confirm: true });
    onEntryDeleted(projectId, entry.path);
    await loadDir(projectId, parentOf(entry.path));
    if (selected.value === entry.path) selected.value = null;
  } catch (err) {
    notifyError('Smazání', err);
  }
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    notify('info', `${label} zkopírována.`, 2500);
  } catch {
    notify('warn', 'Prohlížeč nepovolil zápis do schránky.');
  }
}

/* ---------------- komponenta ---------------- */

interface Row {
  entry: TreeEntry;
  depth: number;
}

function visibleRows(): Row[] {
  const rows: Row[] = [];
  const walk = (dir: string, depth: number) => {
    const st = tree.value[dir];
    if (st?.status !== 'ok') return;
    for (const e of st.entries) {
      rows.push({ entry: e, depth });
      const isDir = e.type === 'dir' || e.targetType === 'dir';
      if (isDir && expanded.value.has(e.path)) walk(e.path, depth + 1);
    }
  };
  walk('', 0);
  return rows;
}

export function Explorer() {
  const project = activeProject.value;
  const pid = project?.id ?? null;
  const listRef = useRef<HTMLDivElement>(null);
  const dragFrom = useRef<string | null>(null);

  useEffect(() => {
    switchProject(pid);
  }, [pid]);

  if (!project) {
    return <div class="placeholder small">Vyber projekt v horní liště nebo přidej nový přes „Projekt ▾ → Přidat projekt…“.</div>;
  }

  const rows = visibleRows();
  const rootState = tree.value[''];
  const files = openFiles.value;
  const openPaths = new Map(Object.values(files).filter((f) => f.projectId === project.id).map((f) => [f.path, f]));
  const decos = gitDecorations.value;
  const activePath = activeKey.value?.startsWith(project.id + ':') ? activeKey.value.slice(project.id.length + 1) : null;

  const activateRow = (e: TreeEntry) => {
    selected.value = e.path;
    const isDir = e.type === 'dir' || e.targetType === 'dir';
    if (isDir) void expand(project.id, e.path, !expanded.value.has(e.path));
    else if (e.type === 'file' || e.targetType === 'file') void openFile(project.id, e.path);
    else notify('warn', 'Tento typ položky nelze otevřít.');
  };

  const menuFor = (e: TreeEntry | null): MenuEntry[] => {
    const base: MenuEntry[] = [
      { label: 'Nový soubor…', icon: <FilePlus size={14} />, action: () => void createEntry(project.id, 'file', e?.path ?? null) },
      { label: 'Nová složka…', icon: <FolderPlus size={14} />, action: () => void createEntry(project.id, 'dir', e?.path ?? null) },
      {
        label: 'Otevřít terminál zde',
        icon: <TerminalSquare size={14} />,
        action: () => void createTerminal(project.id, targetDirFor(e?.path ?? null) || undefined),
      },
    ];
    if (!e) return [...base, 'separator', { label: 'Obnovit', icon: <RefreshCw size={14} />, action: () => reloadLoaded(project.id) }];
    return [
      ...base,
      'separator',
      { label: 'Přejmenovat…', icon: <Pencil size={14} />, shortcut: 'F2', action: () => void renameEntry(project.id, e) },
      { label: 'Smazat…', icon: <Trash2 size={14} />, shortcut: 'Del', danger: true, action: () => void deleteEntry(project.id, e) },
      'separator',
      { label: 'Kopírovat relativní cestu', icon: <Copy size={14} />, action: () => void copyText(e.path, 'Relativní cesta') },
      { label: 'Kopírovat absolutní cestu', icon: <Copy size={14} />, action: () => void copyText(`${project.root}/${e.path}`, 'Absolutní cesta') },
    ];
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (!rows.length) return;
    const idx = rows.findIndex((r) => r.entry.path === selected.value);
    const cur = idx >= 0 ? rows[idx]!.entry : null;
    const isDir = cur && (cur.type === 'dir' || cur.targetType === 'dir');
    const move = (i: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, i))]!;
      selected.value = r.entry.path;
      listRef.current?.querySelector(`[data-path="${CSS.escape(r.entry.path)}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    switch (ev.key) {
      case 'ArrowDown':
        move(idx + 1);
        break;
      case 'ArrowUp':
        move(idx <= 0 ? 0 : idx - 1);
        break;
      case 'ArrowRight':
        if (cur && isDir && !expanded.value.has(cur.path)) void expand(project.id, cur.path, true);
        else move(idx + 1);
        break;
      case 'ArrowLeft':
        if (cur && isDir && expanded.value.has(cur.path)) void expand(project.id, cur.path, false);
        else if (cur && parentOf(cur.path)) selected.value = parentOf(cur.path);
        break;
      case 'Enter':
        if (cur) activateRow(cur);
        break;
      case 'F2':
        if (cur) void renameEntry(project.id, cur);
        break;
      case 'Delete':
        if (cur) void deleteEntry(project.id, cur);
        break;
      default:
        return;
    }
    ev.preventDefault();
  };

  const onDrop = async (ev: DragEvent, target: TreeEntry | null) => {
    ev.preventDefault();
    (ev.currentTarget as HTMLElement).classList.remove('drop-target');
    const from = dragFrom.current;
    dragFrom.current = null;
    if (!from) return;
    const dir = target ? targetDirFor(target.path) : '';
    const name = from.slice(from.lastIndexOf('/') + 1);
    const to = dir ? `${dir}/${name}` : name;
    if (to === from || parentOf(from) === dir) return;
    if (dir === from || dir.startsWith(from + '/')) {
      notify('warn', 'Složku nelze přesunout do sebe sama.');
      return;
    }
    const ok = await confirmDialog({
      title: 'Přesunout?',
      message: (
        <>
          <code>{from}</code> → <code>{to}</code>
        </>
      ),
      confirmLabel: 'Přesunout',
    });
    if (ok) await moveEntry(project.id, from, to);
  };

  return (
    <div class="explorer">
      <div class="pane-header">
        <span title={project.root}>{project.name}</span>
        <div class="pane-actions">
          <button class="icon-btn" title="Nový soubor" onClick={() => void createEntry(project.id, 'file', selected.value)}>
            <FilePlus size={15} />
          </button>
          <button class="icon-btn" title="Nová složka" onClick={() => void createEntry(project.id, 'dir', selected.value)}>
            <FolderPlus size={15} />
          </button>
          <button class="icon-btn" title="Obnovit" onClick={() => reloadLoaded(project.id)}>
            <RefreshCw size={14} />
          </button>
          <button
            class="icon-btn"
            title="Sbalit vše"
            onClick={() => {
              expanded.value = new Set();
              persistExpanded();
            }}
          >
            <ChevronsDownUp size={15} />
          </button>
        </div>
      </div>
      <div
        class="tree"
        ref={listRef}
        tabIndex={0}
        role="tree"
        aria-label="Soubory projektu"
        onKeyDown={onKeyDown}
        onContextMenu={(ev) => openContextMenu(ev, menuFor(null))}
        onDragOver={(ev) => ev.preventDefault()}
        onDrop={(ev) => void onDrop(ev, null)}
      >
        {rootState?.status === 'loading' && <div class="placeholder small">Načítám…</div>}
        {rootState?.status === 'error' && <div class="field-error small">{rootState.message}</div>}
        {rootState?.status === 'ok' && rows.length === 0 && <div class="placeholder small">Projekt je prázdný.</div>}
        {rows.map(({ entry: e, depth }) => {
          const isDir = e.type === 'dir' || e.targetType === 'dir';
          const isOpen = isDir && expanded.value.has(e.path);
          const loading = isOpen && tree.value[e.path]?.status === 'loading';
          const of = openPaths.get(e.path);
          const deco = isDir ? null : decos.files.get(e.path);
          const dirDeco = isDir ? decos.dirs.get(e.path) : undefined;
          return (
            <div
              key={e.path}
              data-path={e.path}
              role="treeitem"
              aria-expanded={isDir ? isOpen : undefined}
              aria-selected={selected.value === e.path}
              class={`tree-row${selected.value === e.path ? ' selected' : ''}${activePath === e.path ? ' active' : ''}${e.excluded ? ' excluded' : ''}`}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              title={`${e.path}${e.type === 'symlink' ? ' (symbolický odkaz)' : ''}${e.excluded ? ' – vyloučeno ze sledování a hledání' : ''}`}
              draggable
              onDragStart={(ev) => {
                dragFrom.current = e.path;
                ev.dataTransfer?.setData('text/plain', e.path);
              }}
              onDragOver={(ev) => {
                if (!dragFrom.current) return;
                ev.preventDefault();
                ev.stopPropagation();
                (ev.currentTarget as HTMLElement).classList.add('drop-target');
              }}
              onDragLeave={(ev) => (ev.currentTarget as HTMLElement).classList.remove('drop-target')}
              onDrop={(ev) => {
                ev.stopPropagation();
                void onDrop(ev, e);
              }}
              onClick={() => activateRow(e)}
              onContextMenu={(ev) => {
                selected.value = e.path;
                openContextMenu(ev, menuFor(e));
              }}
            >
              <span class="twisty">{isDir ? isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}</span>
              <FileIcon name={e.name} dir={isDir} open={isOpen} symlink={e.type === 'symlink' && !isDir} />
              <span class={`tree-name${deco ? ` git-${deco.cls}` : dirDeco ? ` git-${dirDeco}` : ''}`}>{e.name}</span>
              {loading && <span class="muted small">…</span>}
              {of?.dirty && (
                <span class="dirty-dot" title="Neuložené změny">
                  ●
                </span>
              )}
              {of && !of.dirty && <span class="open-dot" title="Otevřeno v editoru" />}
              {deco && (
                <span class={`git-letter s-${deco.cls}`} title={`Git: ${deco.title}`}>
                  {deco.letter}
                </span>
              )}
              {dirDeco && <span class={`git-dirdot s-${dirDeco}`} title="Obsahuje změny (Git)" />}
            </div>
          );
        })}
        {Object.entries(tree.value).some(([, s]) => s.status === 'ok' && s.truncated) && (
          <div class="muted small tree-note">Některé složky obsahují víc než 5000 položek – zobrazen jen začátek.</div>
        )}
      </div>
    </div>
  );
}

export function focusExplorerPath(path: string): void {
  selected.value = path;
}
