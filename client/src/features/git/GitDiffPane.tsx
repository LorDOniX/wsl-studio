import { useEffect, useRef } from 'preact/hooks';
import { FileWarning, GitCompare, X } from 'lucide-preact';
import { loadMonaco, openFile } from '../editor/editor-store';
import { closeGitDiff, gitBusy, markResolved, showGitDiff, stage, unstage, type GitDiffView } from './git-store';

const MODE_LABEL: Record<GitDiffView['mode'], string> = {
  staged: 'připraveno',
  unstaged: 'pracovní strom',
  untracked: 'nový',
  conflict: 'konflikt',
};

/** Pseudo-záložka porovnání v liště editoru. */
export function GitDiffTab({ d }: { d: GitDiffView }) {
  const name = d.change.path.replace(/\/$/, '').split('/').pop();
  return (
    <div
      role="tab"
      aria-selected={d.active}
      class={`tab git-diff-tab${d.active ? ' active' : ''}`}
      title={`Porovnání ${d.change.path} (${MODE_LABEL[d.mode]})`}
      onClick={() => showGitDiff(d.projectId)}
      onAuxClick={(e) => e.button === 1 && closeGitDiff(d.projectId)}
    >
      <GitCompare size={13} />
      <span class="tab-name">
        {name} <span class="muted">({MODE_LABEL[d.mode]})</span>
      </span>
      <button
        class="tab-close"
        title="Zavřít porovnání"
        aria-label="Zavřít porovnání"
        onClick={(e) => {
          e.stopPropagation();
          closeGitDiff(d.projectId);
        }}
      >
        <X size={13} class="x" />
      </button>
    </div>
  );
}

export function GitDiffPane({ d }: { d: GitDiffView }) {
  const pid = d.projectId;
  const c = d.change;
  const busy = !!gitBusy.value[pid];
  const data = d.data;
  return (
    <div class="diff-view git-diff">
      <div class="diff-header">
        <span class="small">
          <b>{c.path}</b>
          {data && (
            <span class="muted">
              {' '}
              · vlevo: {data.originalLabel} · vpravo: {data.modifiedLabel} (jen ke čtení)
            </span>
          )}
        </span>
        <div class="topbar-spacer" />
        {d.mode === 'staged' && (
          <button class="btn btn-small" disabled={busy} onClick={() => void unstage(pid, [c])}>
            Vrátit z připravených
          </button>
        )}
        {(d.mode === 'unstaged' || d.mode === 'untracked') && (
          <button class="btn btn-small" disabled={busy} onClick={() => void stage(pid, [c])}>
            Připravit (stage)
          </button>
        )}
        {d.mode === 'conflict' && (
          <button class="btn btn-small" disabled={busy} onClick={() => void markResolved(pid, [c])}>
            Označit jako vyřešené
          </button>
        )}
        {c.status !== 'D' && !c.path.endsWith('/') && (
          <button class="btn btn-small" onClick={() => void openFile(pid, c.path)}>
            Otevřít soubor
          </button>
        )}
      </div>
      {!data && !d.error && <div class="placeholder">Načítám porovnání…</div>}
      {d.error && (
        <div class="placeholder">
          <FileWarning size={28} />
          <div class="error-text">{d.error}</div>
        </div>
      )}
      {data && (data.binary || data.tooLarge || data.submodule) && (
        <div class="placeholder">
          <FileWarning size={28} />
          <div>
            {data.binary
              ? 'Binární soubor – obsah se neporovnává.'
              : data.tooLarge
                ? 'Soubor je větší než 2 MB – obsah se neporovnává.'
                : 'Adresář nebo submodul – obsah se neporovnává.'}
          </div>
        </div>
      )}
      {data && !data.binary && !data.tooLarge && !data.submodule && <DiffEditor original={data.original} modified={data.modified} path={c.path} />}
    </div>
  );
}

function DiffEditor({ original, modified, path }: { original: string | null; modified: string | null; path: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    let cleanup = () => undefined as void;
    void loadMonaco().then((m) => {
      if (disposed || !hostRef.current) return;
      const lang = m.languageFor(path);
      const a = m.monaco.editor.createModel(original ?? '', lang);
      const b = m.monaco.editor.createModel(modified ?? '', lang);
      const diff = m.monaco.editor.createDiffEditor(hostRef.current, {
        theme: 'wsl-studio-dark',
        automaticLayout: true,
        renderSideBySide: true,
        readOnly: true,
        originalEditable: false,
        fontFamily: '"Cascadia Code", Consolas, monospace',
        fontSize: 13,
        renderOverviewRuler: true,
      });
      diff.setModel({ original: a, modified: b });
      cleanup = () => {
        diff.setModel(null);
        diff.dispose();
        a.dispose();
        b.dispose();
      };
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [original, modified, path]);
  return (
    <>
      {original === null && <div class="git-diff-note small muted">Soubor je nový – vlevo není nic.</div>}
      {modified === null && <div class="git-diff-note small muted">Soubor je smazaný – vpravo není nic.</div>}
      <div class="diff-host" ref={hostRef} />
    </>
  );
}
