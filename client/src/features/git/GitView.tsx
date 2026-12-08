import { useState } from 'preact/hooks';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Ellipsis,
  GitBranch,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Undo2,
} from 'lucide-preact';
import type { GitChange, GitDiffMode, GitStatus } from '@wsls/shared';
import { GitBranchName } from '@wsls/shared';
import { activeProject, createTerminal, health } from '../../app/store';
import { openContextMenu, type MenuEntry } from '../../components/ContextMenu';
import { promptDialog } from '../../components/Dialog';
import { openFile } from '../editor/editor-store';
import { FileIcon } from '../explorer/file-icons';
import {
  commit,
  commitDraft,
  discardChanges,
  fetchRemote,
  gitBusy,
  gitStates,
  loadBranches,
  markResolved,
  openGitDiff,
  openResetDialog,
  openStashDialog,
  projectDiff,
  pull,
  push,
  refreshGit,
  setCommitDraft,
  stage,
  switchBranch,
  unstage,
} from './git-store';

const OPERATION_LABEL: Record<NonNullable<GitStatus['operation']>, string> = {
  merge: 'Probíhá merge',
  rebase: 'Probíhá rebase',
  'cherry-pick': 'Probíhá cherry-pick',
  revert: 'Probíhá revert',
  bisect: 'Probíhá bisect',
};

const STATUS_TITLE: Record<string, string> = {
  M: 'změněno',
  A: 'přidáno',
  D: 'smazáno',
  R: 'přejmenováno',
  C: 'zkopírováno',
  T: 'změněn typ',
  U: 'konflikt',
  '?': 'nesledováno',
};

/** Git panel: postranní (rail) i spodní záložka (`wide` = dva sloupce). */
export function GitView({ wide = false }: { wide?: boolean }) {
  const project = activeProject.value;
  if (!project) return <div class="placeholder small">Nejdřív vyber projekt.</div>;
  const pid = project.id;
  const st = gitStates.value[pid];
  const busy = gitBusy.value[pid] ?? null;
  const h = health.value;

  const header = (
    <div class="pane-header">
      <span>Git{busy && <span class="muted small git-busy"> · {busy}…</span>}</span>
      <div class="pane-actions">
        {st?.data?.isRepo && (
          <>
            <button class="icon-btn" title="Fetch (stáhnout informace z remote)" disabled={!!busy} onClick={() => void fetchRemote(pid)}>
              <CloudDownload size={15} />
            </button>
            <button class="icon-btn" title="Pull (git pull --ff-only)" disabled={!!busy} onClick={() => void pull(pid)}>
              <ArrowDown size={15} />
            </button>
            <button class="icon-btn" title="Push" disabled={!!busy} onClick={() => void push(pid)}>
              <ArrowUp size={15} />
            </button>
            <button
              class="icon-btn"
              title="Další akce (stash, srovnat s remote)"
              aria-label="Další akce Gitu"
              onClick={(e) => {
                const s = st.data?.isRepo ? st.data : null;
                openContextMenu(e, [
                  { label: 'Stash (uložit / obnovit změny)…', icon: <Archive size={13} />, action: () => openStashDialog(pid) },
                  'separator',
                  {
                    label: s?.upstream ? `Srovnat s ${s.upstream} (reset --hard)…` : 'Srovnat s remote – větev nemá upstream',
                    icon: <RotateCcw size={13} />,
                    disabled: !s?.upstream || !!busy,
                    action: () => openResetDialog(pid),
                  },
                ]);
              }}
            >
              <Ellipsis size={15} />
            </button>
          </>
        )}
        <button class="icon-btn" title="Obnovit stav" onClick={() => void refreshGit(pid)}>
          <RefreshCw size={14} class={st?.loading ? 'spin' : ''} />
        </button>
      </div>
    </div>
  );

  let body;
  if (h && !h.tools.git.available) {
    body = <div class="placeholder small">Git není nainstalován: sudo apt install git</div>;
  } else if (!st || (!st.data && !st.error)) {
    body = <div class="placeholder small">Načítám stav Gitu…</div>;
  } else if (st.error && !st.data) {
    body = <div class="field-error small git-note">{st.error}</div>;
  } else if (st.data && !st.data.isRepo) {
    body = (
      <div class="git-note small">
        <p>{st.data.reason ?? 'Projekt není Git repozitář.'}</p>
        {!st.data.reason && (
          <button class="btn btn-small" onClick={() => void createTerminal(pid, { prefill: 'git init', name: 'Git' })}>
            Otevřít terminál s „git init“
          </button>
        )}
      </div>
    );
  } else if (st.data?.isRepo) {
    body = <RepoView pid={pid} s={st.data} busy={busy} wide={wide} error={st.error} />;
  }

  return (
    <div class={`git-view${wide ? ' wide' : ''}`}>
      {header}
      {body}
    </div>
  );
}

function RepoView({ pid, s, busy, wide, error }: { pid: string; s: GitStatus; busy: string | null; wide: boolean; error: string | null }) {
  const message = commitDraft(pid);
  const canCommit = !busy && s.staged.length > 0 && message.trim().length > 0 && s.conflicted.length === 0;
  const doCommit = () => {
    if (canCommit) void commit(pid, message);
  };

  const top = (
    <div class="git-top">
      <BranchRow pid={pid} s={s} busy={busy} />
      {error && <div class="field-error small">Obnovení stavu selhalo: {error}</div>}
      {s.operation && (
        <div class="git-banner warn small">
          {OPERATION_LABEL[s.operation]} – dokonči nebo přeruš ho v terminálu (<code>git {s.operation} --continue</code> / <code>--abort</code>).
        </div>
      )}
      {s.outside.staged + s.outside.other > 0 && (
        <div class="git-banner small" title={`Projekt je podadresář repozitáře (${s.prefix}).`}>
          Mimo projekt: {s.outside.staged > 0 && <b class="warn-text">{s.outside.staged} připravených (commit je zahrne)</b>}
          {s.outside.staged > 0 && s.outside.other > 0 && ', '}
          {s.outside.other > 0 && `${s.outside.other} dalších změn`}
        </div>
      )}
      <textarea
        class="git-message"
        placeholder={`Zpráva commitu (Ctrl+Enter = commit na ${s.branch ?? 'HEAD'})`}
        aria-label="Zpráva commitu"
        value={message}
        rows={wide ? 4 : 3}
        maxLength={65536}
        onInput={(e) => setCommitDraft(pid, (e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            doCommit();
          }
        }}
      />
      <button
        class="btn btn-primary git-commit-btn"
        disabled={!canCommit}
        title={
          s.conflicted.length
            ? 'Nejdřív vyřeš konflikty'
            : !s.staged.length
              ? 'Nic není připraveno (stage) – zaškrtni soubory'
              : !message.trim()
                ? 'Napiš zprávu commitu'
                : 'Vytvořit commit z připravených změn'
        }
        onClick={doCommit}
      >
        <Check size={14} /> Commit ({s.staged.length})
      </button>
    </div>
  );

  const lists = (
    <div class="git-lists">
      {s.truncated && <div class="git-banner warn small">Změn je příliš mnoho – zobrazen jen začátek seznamů.</div>}
      {s.untrackedMode === 'normal' && (
        <div class="git-banner small">Nesledovaných souborů je hodně, adresáře se ukazují jako celek. Zvaž doplnění .gitignore.</div>
      )}
      {s.conflicted.length > 0 && (
        <Section
          title="Konflikty"
          items={s.conflicted}
          mode="conflict"
          pid={pid}
          busy={busy}
          actionLabel="Označit vše jako vyřešené"
          onAll={() => void markResolved(pid, s.conflicted)}
        />
      )}
      <Section
        title="Připravené změny"
        items={s.staged}
        mode="staged"
        pid={pid}
        busy={busy}
        actionLabel="Vrátit vše z připravených"
        onAll={() => void unstage(pid, s.staged)}
      />
      <Section
        title="Změny"
        items={s.unstaged}
        mode="unstaged"
        pid={pid}
        busy={busy}
        actionLabel="Připravit vše"
        onAll={() => void stage(pid, s.unstaged)}
        discardLabel="Zahodit všechny změny"
        onDiscardAll={() => void discardChanges(pid, s.unstaged, 'unstaged')}
      />
      <Section
        title="Nesledované"
        items={s.untracked}
        mode="untracked"
        pid={pid}
        busy={busy}
        actionLabel="Připravit vše"
        onAll={() => void stage(pid, s.untracked)}
        discardLabel="Přesunout vše do koše"
        onDiscardAll={() => void discardChanges(pid, s.untracked, 'untracked')}
      />
      {s.staged.length + s.unstaged.length + s.untracked.length + s.conflicted.length === 0 && (
        <div class="muted small git-note">Žádné změny{s.initial ? ' – repozitář zatím nemá commit.' : '.'}</div>
      )}
    </div>
  );

  return wide ? (
    <div class="git-wide">
      {top}
      {lists}
    </div>
  ) : (
    <div class="git-scroll">
      {top}
      {lists}
    </div>
  );
}

function BranchRow({ pid, s, busy }: { pid: string; s: GitStatus; busy: string | null }) {
  const openMenu = async (e: MouseEvent) => {
    const { clientX, clientY } = e;
    const b = await loadBranches(pid);
    if (!b) return;
    const items: MenuEntry[] = b.local.map((l) => ({
      label: l.name,
      icon: l.name === b.current ? <Check size={13} /> : undefined,
      disabled: l.name === b.current || !!busy,
      action: () => void switchBranch(pid, l.name, false),
    }));
    const localNames = new Set(b.local.map((l) => l.name));
    const remoteOnly = b.remote.map((r) => ({ full: r, short: r.slice(r.indexOf('/') + 1) })).filter((r) => !localNames.has(r.short));
    if (remoteOnly.length) {
      items.push('separator');
      for (const r of remoteOnly.slice(0, 30)) {
        items.push({ label: r.full, icon: <CloudDownload size={13} />, disabled: !!busy, action: () => void switchBranch(pid, r.short, false) });
      }
    }
    items.push('separator', {
      label: 'Nová větev…',
      icon: <Plus size={13} />,
      disabled: !!busy,
      action: async () => {
        const name = await promptDialog({
          title: 'Nová větev',
          message: `Větev se vytvoří z ${s.branch ?? 'aktuální HEAD'} a přepne se na ni (git switch -c).`,
          confirmLabel: 'Vytvořit',
          validate: (v) => {
            const r = GitBranchName.safeParse(v.trim());
            if (!r.success) return r.error.issues[0]?.message ?? 'Neplatný název.';
            if (localNames.has(v.trim())) return 'Větev už existuje.';
            return null;
          },
        });
        if (name) await switchBranch(pid, name.trim(), true);
      },
    });
    openContextMenu({ clientX, clientY, preventDefault() {}, stopPropagation() {} } as MouseEvent, items);
  };

  return (
    <div class="git-branch-row">
      <button class="btn btn-small git-branch-btn" title="Přepnout nebo vytvořit větev" onClick={(e) => void openMenu(e)}>
        <GitBranch size={13} />
        <span class="git-branch-name">{s.branch ?? `odpojená HEAD ${s.head ?? ''}`}</span>
        <ChevronDown size={12} />
      </button>
      {s.upstream ? (
        <span class="muted small" title={`Upstream ${s.upstream} (podle posledního fetch)`}>
          ↑{s.ahead ?? '?'} ↓{s.behind ?? '?'}
        </span>
      ) : (
        s.branch && (
          <span class="muted small" title="Větev nemá upstream – Push nabídne jeho nastavení">
            bez upstreamu
          </span>
        )
      )}
    </div>
  );
}

function Section(props: {
  title: string;
  items: GitChange[];
  mode: GitDiffMode;
  pid: string;
  busy: string | null;
  actionLabel: string;
  onAll: () => void;
  discardLabel?: string;
  onDiscardAll?: () => void;
}) {
  const { title, items, mode, pid, busy } = props;
  const [open, setOpen] = useState(true);
  if (!items.length && mode !== 'staged' && mode !== 'unstaged') return null;
  return (
    <div class="git-section">
      <div class="git-section-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{title}</span>
        <span class="git-count">{items.length}</span>
        <div class="topbar-spacer" />
        {items.length > 0 && props.onDiscardAll && (
          <button
            class="icon-btn"
            title={props.discardLabel}
            aria-label={`${props.discardLabel} (${title})`}
            disabled={!!busy}
            onClick={(e) => {
              e.stopPropagation();
              props.onDiscardAll!();
            }}
          >
            <Undo2 size={14} />
          </button>
        )}
        {items.length > 0 && (
          <button
            class="icon-btn"
            title={props.actionLabel}
            aria-label={`${props.actionLabel} (${title})`}
            disabled={!!busy}
            onClick={(e) => {
              e.stopPropagation();
              props.onAll();
            }}
          >
            {mode === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
          </button>
        )}
      </div>
      {open && items.map((c) => <ChangeRow key={`${mode}:${c.path}`} c={c} mode={mode} pid={pid} busy={busy} />)}
    </div>
  );
}

function ChangeRow({ c, mode, pid, busy }: { c: GitChange; mode: GitDiffMode; pid: string; busy: string | null }) {
  const slash = c.path.replace(/\/$/, '').lastIndexOf('/');
  const name = c.path.slice(slash + 1);
  const dir = slash >= 0 ? c.path.slice(0, slash) : '';
  const diff = projectDiff.value;
  const selected = diff?.change.path === c.path && diff.mode === mode;
  const staged = mode === 'staged';
  // Optimisticky přepnuté zaškrtnutí, dokud nepřijde nový status (řádek se pak přesune do jiné sekce).
  const [pending, setPending] = useState(false);
  const toggle = async () => {
    setPending(true);
    try {
      if (mode === 'staged') await unstage(pid, [c]);
      else if (mode === 'conflict') await markResolved(pid, [c]);
      else await stage(pid, [c]);
    } finally {
      setPending(false);
    }
  };
  const isDir = c.path.endsWith('/');
  const label = `${STATUS_TITLE[c.status] ?? c.status}${c.origPath ? ` (z ${c.origPath})` : ''}`;
  return (
    <div
      class={`git-row${selected ? ' selected' : ''}`}
      data-git-path={c.path}
      data-git-mode={mode}
      title={`${c.path} – ${label}${c.submodule ? ' (submodul)' : ''}`}
      onClick={() => void openGitDiff(pid, c, mode)}
      onContextMenu={(e) =>
        openContextMenu(e, [
          { label: 'Porovnat', action: () => void openGitDiff(pid, c, mode) },
          { label: 'Otevřít soubor', disabled: c.status === 'D' || isDir, action: () => void openFile(pid, c.path) },
          'separator',
          mode === 'staged'
            ? { label: 'Vrátit z připravených (unstage)', disabled: !!busy, action: () => void unstage(pid, [c]) }
            : mode === 'conflict'
              ? { label: 'Označit jako vyřešené (git add)', disabled: !!busy, action: () => void markResolved(pid, [c]) }
              : { label: 'Připravit (stage)', disabled: !!busy, action: () => void stage(pid, [c]) },
          ...(mode === 'unstaged' || mode === 'untracked'
            ? [
                {
                  label: mode === 'untracked' ? 'Přesunout do koše…' : 'Zahodit změny…',
                  disabled: !!busy,
                  danger: true,
                  action: () => void discardChanges(pid, [c], mode),
                },
              ]
            : []),
          'separator',
          { label: 'Kopírovat relativní cestu', action: () => void navigator.clipboard?.writeText(c.path).catch(() => undefined) },
        ])
      }
    >
      <input
        type="checkbox"
        checked={pending ? !staged : staged}
        disabled={!!busy}
        aria-label={staged ? `Vrátit ${c.path} z připravených` : mode === 'conflict' ? `Označit ${c.path} jako vyřešené` : `Připravit ${c.path}`}
        onClick={(e) => e.stopPropagation()}
        onChange={() => void toggle()}
      />
      <FileIcon name={name} dir={isDir} open={false} symlink={false} />
      <span class={`git-name${c.status === 'D' ? ' deleted' : ''}`}>{name}</span>
      {c.origPath && <span class="muted small git-dir">← {c.origPath}</span>}
      {!c.origPath && dir && <span class="muted small git-dir">{dir}</span>}
      <span class={`git-letter ${c.status === '?' ? 's-untracked' : c.status === 'U' ? 's-conflict' : `s-${c.status.toLowerCase()}`}`} title={label}>
        {c.status === '?' ? 'U' : c.status === 'U' ? 'C' : c.status}
      </span>
    </div>
  );
}
