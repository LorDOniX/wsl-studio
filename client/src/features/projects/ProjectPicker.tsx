import { useEffect, useRef, useState } from 'preact/hooks';
import { ChevronDown, FolderPlus, Folder, Check, X, GitBranch, Package, ChevronRight, ArrowUp } from 'lucide-preact';
import type { BrowseEntry, RootInfo } from '@wsls/shared';
import { activeProject, activeProjectId, notifyError, projects, refreshProjects, selectProject, sessions } from '../../app/store';
import { api, errorMessage } from '../../services/api';
import { confirmDialog, Modal } from '../../components/Dialog';

export function ProjectPicker() {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = activeProject.value;

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const sorted = [...projects.value].sort((a, b) => (b.lastOpenedAt ?? '').localeCompare(a.lastOpenedAt ?? ''));

  const remove = async (id: string, name: string) => {
    setOpen(false);
    const live = sessions.value.filter((s) => s.projectId === id && (s.state === 'attached' || s.state === 'detached'));
    const ok = await confirmDialog({
      title: 'Odebrat projekt ze seznamu?',
      message: (
        <>
          Projekt <b>{name}</b> se odebere jen z WSL Studio. <b>Soubory na disku zůstanou beze změny.</b>
          {live.length > 0 && (
            <p>Běžící relace projektu ({live.length}) zůstanou běžet a budou v seznamu označené jako relace neregistrovaného projektu.</p>
          )}
        </>
      ),
      confirmLabel: 'Odebrat ze seznamu',
    });
    if (!ok) return;
    try {
      await api('DELETE', `/api/projects/${id}`);
      await refreshProjects();
    } catch (err) {
      notifyError('Odebrání projektu', err);
    }
  };

  return (
    <div class="project-picker" ref={ref}>
      <button class="picker-btn" onClick={() => setOpen(!open)} aria-haspopup="listbox" aria-expanded={open}>
        <span class="muted">Projekt:</span>
        <span class="picker-value">{current ? current.name : 'žádný'}</span>
        {current && !current.available && <span class="warn-text"> (nedostupný)</span>}
        <ChevronDown size={14} />
      </button>
      {open && (
        <div class="dropdown" role="listbox">
          {sorted.length === 0 && <div class="dropdown-empty">Zatím žádné projekty.</div>}
          {sorted.map((p) => (
            <div
              key={p.id}
              role="option"
              aria-selected={p.id === activeProjectId.value}
              class={`dropdown-item${p.id === activeProjectId.value ? ' active' : ''}`}
              onClick={() => {
                selectProject(p.id);
                setOpen(false);
              }}
              title={p.root}
            >
              <span class="check">{p.id === activeProjectId.value ? <Check size={14} /> : null}</span>
              <span class="dropdown-label">
                {p.name}
                <span class="dropdown-sub">{p.root}{p.available ? '' : ' – adresář neexistuje'}</span>
              </span>
              <button
                class="icon-btn"
                title="Odebrat ze seznamu (soubory zůstanou)"
                onClick={(e) => {
                  e.stopPropagation();
                  void remove(p.id, p.name);
                }}
              >
                <X size={14} />
              </button>
            </div>
          ))}
          <div class="dropdown-sep" />
          <div
            class="dropdown-item"
            onClick={() => {
              setOpen(false);
              setAdding(true);
            }}
          >
            <span class="check">
              <FolderPlus size={14} />
            </span>
            <span class="dropdown-label">Přidat projekt…</span>
          </div>
        </div>
      )}
      {adding && <AddProjectDialog onClose={() => setAdding(false)} />}
    </div>
  );
}

export function AddProjectDialog({ onClose }: { onClose: () => void }) {
  const [roots, setRoots] = useState<RootInfo[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [rootIndex, setRootIndex] = useState<number | null>(null);
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<BrowseEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ roots: RootInfo[]; configPath: string }>('GET', '/api/roots')
      .then((r) => {
        setRoots(r.roots);
        setConfigPath(r.configPath);
        const first = r.roots.find((x) => x.exists);
        if (first) setRootIndex(first.index);
      })
      .catch((err) => setError(errorMessage(err)));
  }, []);

  useEffect(() => {
    if (rootIndex == null) return;
    setError(null);
    api<{ path: string; entries: BrowseEntry[]; truncated: boolean }>(
      'GET',
      `/api/roots/${rootIndex}/browse?path=${encodeURIComponent(path)}`,
    )
      .then((r) => {
        setEntries(r.entries);
        setTruncated(r.truncated);
      })
      .catch((err) => {
        setEntries([]);
        setError(errorMessage(err));
      });
  }, [rootIndex, path]);

  const add = async (relPath: string) => {
    if (rootIndex == null) return;
    setBusy(true);
    try {
      const r = await api<{ project: { id: string } }>('POST', '/api/projects', { rootIndex, path: relPath });
      await refreshProjects();
      selectProject(r.project.id);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const root = roots.find((r) => r.index === rootIndex);
  const crumbs = path ? path.split('/') : [];

  return (
    <Modal title="Přidat projekt" onClose={onClose} wide>
      <div class="modal-body">
        <div class="field-row">
          <label class="muted" for="root-select">
            Kořen:
          </label>
          <select
            id="root-select"
            class="input"
            value={rootIndex ?? ''}
            onChange={(e) => {
              setRootIndex(Number((e.target as HTMLSelectElement).value));
              setPath('');
            }}
          >
            {roots.map((r) => (
              <option key={r.index} value={r.index} disabled={!r.exists}>
                {r.path}
                {r.exists ? '' : ' (neexistuje)'}
              </option>
            ))}
          </select>
        </div>
        <div class="muted small">
          Povolené kořeny se nastavují v souboru <code>{configPath}</code>. Soubory mimo ně WSL Studio neotevře.
        </div>
        <div class="breadcrumbs">
          <button class="link" onClick={() => setPath('')}>
            {root?.path ?? '…'}
          </button>
          {crumbs.map((c, i) => (
            <span key={i}>
              <ChevronRight size={12} />
              <button class="link" onClick={() => setPath(crumbs.slice(0, i + 1).join('/'))}>
                {c}
              </button>
            </span>
          ))}
        </div>
        {path && (
          <div class="browse-actions">
            <button class="btn btn-small" onClick={() => setPath(crumbs.slice(0, -1).join('/'))}>
              <ArrowUp size={13} /> O úroveň výš
            </button>
            <button class="btn btn-small btn-primary" disabled={busy} onClick={() => void add(path)}>
              Přidat „{crumbs.at(-1)}“
            </button>
          </div>
        )}
        <ul class="browse-list">
          {entries.length === 0 && !error && <li class="empty">Žádné podadresáře.</li>}
          {entries.map((e) => (
            <li key={e.path} class="browse-item">
              <button class="browse-open" onClick={() => setPath(e.path)} title="Otevřít složku">
                <Folder size={14} />
                <span>{e.name}</span>
                {e.isGitRepo && (
                  <span class="tag" title="Git repozitář">
                    <GitBranch size={11} /> git
                  </span>
                )}
                {e.hasPackageJson && (
                  <span class="tag" title="Obsahuje package.json">
                    <Package size={11} /> npm
                  </span>
                )}
              </button>
              {e.registeredProjectId ? (
                <span class="muted small">přidáno</span>
              ) : (
                <button class="btn btn-small" disabled={busy} onClick={() => void add(e.path)}>
                  Přidat
                </button>
              )}
            </li>
          ))}
        </ul>
        {truncated && <div class="muted small">Zobrazeno prvních 2000 složek.</div>}
        {error && <div class="field-error">{error}</div>}
      </div>
      <div class="modal-actions">
        <button class="btn" onClick={onClose}>
          Zavřít
        </button>
      </div>
    </Modal>
  );
}
