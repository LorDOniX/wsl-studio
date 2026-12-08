import { useCallback, useRef } from 'preact/hooks';
import { Plus, Pencil, Unplug, Trash2, TerminalSquare, Play, Bot } from 'lucide-preact';
import type { TerminalSessionInfo } from '@wsls/shared';
import {
  activeProject,
  activeProjectId,
  activeSessionId,
  closeSessionView,
  createTerminal,
  layout,
  openSession,
  openSessionIds,
  projects,
  renameTerminal,
  sessions,
  setLayout,
  terminateTerminal,
} from '../../app/store';
import { confirmDialog, promptDialog } from '../../components/Dialog';
import { Splitter } from '../../components/Splitter';
import type { TerminalConnection } from '../../services/terminal-conn';
import { TerminalView } from './TerminalView';

/** Stav relace vždy symbolem i textem (ne jen barvou). */
export function sessionStateLabel(s: TerminalSessionInfo): { symbol: string; text: string; cls: string } {
  // Úloha/agent: proces skončil, relace zůstává s výstupem (remain-on-exit).
  if (s.processExited && (s.state === 'attached' || s.state === 'detached')) {
    const how = s.processExitSignal ? `signál ${s.processExitSignal}` : s.processExitCode !== null ? `kód ${s.processExitCode}` : '';
    return { symbol: '■', text: `proces skončil${how ? ` (${how})` : ''}`, cls: s.processExitCode === 0 ? 'idle' : 'warn' };
  }
  switch (s.state) {
    case 'attached':
      return { symbol: '●', text: s.clients > 1 ? `připojeno (${s.clients})` : 'připojeno', cls: 'ok' };
    case 'detached':
      return { symbol: '○', text: 'odpojeno, běží', cls: 'idle' };
    case 'exited':
      return { symbol: '✕', text: s.exitCode != null ? `skončilo (${s.exitCode})` : 'skončilo', cls: 'dead' };
    default:
      return { symbol: '!', text: 'nedostupné', cls: 'warn' };
  }
}

function KindIcon({ kind }: { kind: TerminalSessionInfo['kind'] }) {
  if (kind === 'run') return <Play size={14} />;
  if (kind === 'agent') return <Bot size={14} />;
  return <TerminalSquare size={14} />;
}

export function TerminalPanel() {
  const project = activeProject.value;
  const filter = layout.value.sessionsFilter;
  const all = sessions.value;
  const visibleSessions = filter === 'all' ? all : all.filter((s) => s.projectId === activeProjectId.value);
  const projectName = (id: string) => projects.value.find((p) => p.id === id)?.name ?? 'neregistrovaný projekt';
  const open = openSessionIds.value;
  const active = activeSessionId.value;
  const activeInfo = all.find((s) => s.id === active) ?? null;
  const conns = useRef(new Map<string, TerminalConnection>());
  const onConnection = useCallback((id: string, c: TerminalConnection | null) => {
    if (c) conns.current.set(id, c);
    else conns.current.delete(id);
  }, []);

  const select = (s: TerminalSessionInfo) => {
    if (s.state === 'exited' || s.state === 'unavailable') {
      activeSessionId.value = s.id;
      return;
    }
    openSession(s.id);
  };

  const rename = async (s: TerminalSessionInfo) => {
    const name = await promptDialog({ title: 'Přejmenovat relaci', initial: s.name, confirmLabel: 'Přejmenovat' });
    if (name && name !== s.name) await renameTerminal(s.id, name);
  };

  const terminate = async (s: TerminalSessionInfo) => {
    const live = s.state === 'attached' || s.state === 'detached';
    const ok = await confirmDialog({
      title: live ? 'Ukončit relaci?' : 'Odebrat relaci ze seznamu?',
      message: live ? (
        <>
          Relace <b>{s.name}</b> ({projectName(s.projectId)}) bude ukončena včetně všech procesů, které v ní běží.
          Tuto akci nelze vrátit.
        </>
      ) : (
        <>Relace <b>{s.name}</b> už neběží; odebere se jen ze seznamu.</>
      ),
      confirmLabel: live ? 'Ukončit relaci' : 'Odebrat',
      danger: live,
    });
    if (ok) await terminateTerminal(s.id);
  };

  const detach = (s: TerminalSessionInfo) => {
    conns.current.get(s.id)?.detach();
    closeSessionView(s.id);
  };

  return (
    <div class="terminal-panel" style={{ gridTemplateColumns: `${layout.value.sessionsW}px 4px 1fr` }}>
      <div class="sessions">
        <div class="pane-header">
          <span>Terminály</span>
          <div class="pane-actions">
            <button
              class="icon-btn"
              title={project ? `Nový terminál v projektu ${project.name}` : 'Nejdřív vyber projekt'}
              disabled={!project}
              onClick={() => project && void createTerminal(project.id)}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>
        <div class="sessions-filter" role="radiogroup" aria-label="Filtr relací">
          <button
            class={filter === 'project' ? 'chip active' : 'chip'}
            role="radio"
            aria-checked={filter === 'project'}
            onClick={() => setLayout({ sessionsFilter: 'project' })}
          >
            Tento projekt
          </button>
          <button
            class={filter === 'all' ? 'chip active' : 'chip'}
            role="radio"
            aria-checked={filter === 'all'}
            onClick={() => setLayout({ sessionsFilter: 'all' })}
          >
            Všechny ({all.length})
          </button>
        </div>
        <ul class="session-list">
          {visibleSessions.length === 0 && (
            <li class="empty">{project ? 'Žádné relace. Vytvoř terminál tlačítkem +.' : 'Vyber nebo přidej projekt.'}</li>
          )}
          {visibleSessions.map((s) => {
            const st = sessionStateLabel(s);
            const foreign = s.projectId !== activeProjectId.value;
            return (
              <li
                key={s.id}
                class={`session-item${s.id === active ? ' active' : ''}`}
                onClick={() => select(s)}
                title={`${s.name} – ${st.text}${foreign ? ` – projekt ${projectName(s.projectId)}` : ''}`}
              >
                <span class={`state-dot ${st.cls}`} aria-hidden="true">
                  {st.symbol}
                </span>
                <KindIcon kind={s.kind} />
                <span class="session-name">
                  {s.name}
                  {foreign && <span class="badge">{projectName(s.projectId)}</span>}
                  <span class="session-state">{st.text}</span>
                </span>
                <span class="row-actions" onClick={(e) => e.stopPropagation()}>
                  <button class="icon-btn" title="Přejmenovat" onClick={() => void rename(s)}>
                    <Pencil size={13} />
                  </button>
                  {open.includes(s.id) && s.state !== 'exited' && (
                    <button class="icon-btn" title="Odpojit toto okno (relace běží dál)" onClick={() => detach(s)}>
                      <Unplug size={13} />
                    </button>
                  )}
                  <button class="icon-btn danger" title="Ukončit relaci…" onClick={() => void terminate(s)}>
                    <Trash2 size={13} />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      <Splitter
        axis="x"
        label="Šířka seznamu terminálů"
        getValue={() => layout.value.sessionsW}
        onChange={(v) => setLayout({ sessionsW: Math.max(140, Math.min(500, v)) })}
        onReset={() => setLayout({ sessionsW: 200 })}
      />
      <div class="terminal-area">
        {open.map((id) => (
          <TerminalView key={id} sessionId={id} visible={id === active} onConnection={onConnection} />
        ))}
        {(!active || !open.includes(active)) && (
          <div class="placeholder">
            {activeInfo && (activeInfo.state === 'exited' || activeInfo.state === 'unavailable') ? (
              <>
                <p>
                  Relace <b>{activeInfo.name}</b> {activeInfo.state === 'exited' ? 'již skončila.' : 'není dostupná (tmux neběží nebo chybí).'}
                </p>
                <button class="btn" onClick={() => void terminate(activeInfo)}>
                  Odebrat ze seznamu
                </button>
              </>
            ) : project ? (
              <>
                <p>Žádný otevřený terminál.</p>
                <button class="btn btn-primary" onClick={() => void createTerminal(project.id)}>
                  <Plus size={14} /> Nový terminál
                </button>
              </>
            ) : (
              <p>Nejdřív vyber nebo přidej projekt v horní liště.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
