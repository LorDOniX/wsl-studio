import { useEffect, useRef } from 'preact/hooks';
import { Files, Search, GitBranch, Play, Bot, PanelLeft, PanelBottom, PanelRight, LogOut, Code2 } from 'lucide-preact';
import { activeProject, authError, authState, bootstrapAuth, createTerminal, events, layout, logout, setLayout, DEFAULT_LAYOUT, type Layout } from './store';
import { Splitter } from '../components/Splitter';
import { DialogHost, confirmDialog } from '../components/Dialog';
import { GitDialogs } from '../features/git/GitDialogs';
import { Toasts } from '../components/Toasts';
import { ProjectPicker } from '../features/projects/ProjectPicker';
import { TerminalPanel } from '../features/terminal/TerminalPanel';
import { StatusBar, ConnectionPill } from '../features/statusbar/StatusBar';
import { EditorArea } from '../features/editor/EditorArea';
import { Explorer } from '../features/explorer/Explorer';
import { SearchView, searchFocusTick } from '../features/search/SearchView';
import { replaceOpen, searchMode } from '../features/search/content-search-store';
import { ProblemsPanel } from '../features/problems/ProblemsPanel';
import { tscCount } from '../features/problems/tsc-store';
import { ContextMenuHost } from '../components/ContextMenu';
import { activeKey, problems, saveFile } from '../features/editor/editor-store';
import { RunControls, RunView } from '../features/run/RunView';
import { PreviewPanel } from '../features/preview/PreviewPanel';
import { OutputPanel } from '../features/output/OutputPanel';
import { projectOutput } from '../features/run/run-store';
import { GitView } from '../features/git/GitView';
import { AgentsView } from '../features/agents/AgentsView';
import { DockerView } from '../features/docker/DockerView';
import { DockerIcon } from '../features/docker/DockerIcon';
import { agentSessions, isAgentRunning } from '../features/agents/agents-store';
import { gitChangeCount } from '../features/git/git-store';

export function App() {
  useEffect(() => {
    void bootstrapAuth();
  }, []);

  if (authState.value === 'checking') return <div class="center-screen muted">Načítám…</div>;
  if (authState.value === 'anonymous') return <LoginScreen />;
  return (
    <>
      <Workbench />
      <GitDialogs />
      <DialogHost />
      <ContextMenuHost />
      <Toasts />
    </>
  );
}

function LoginScreen() {
  return (
    <div class="center-screen">
      <div class="login-box">
        <div class="login-title">
          <Code2 size={22} /> WSL Studio
        </div>
        {authError.value && <div class="field-error">{authError.value}</div>}
        <p>Pro přihlášení otevři jednorázový odkaz, který vypsal server při startu do konzole.</p>
        <p>Nový odkaz vygeneruješ v adresáři projektu WSL Studio příkazem:</p>
        <pre class="code-block">npm run token</pre>
        <p class="muted small">
          Odkaz obsahuje token v části za <code>#</code>, který se neposílá v HTTP požadavcích ani neukládá do logů. Platí 10 minut a lze ho použít jen jednou.
        </p>
      </div>
    </div>
  );
}

/** Globální klávesové zkratky (mimo terminál, který dostává klávesy přednostně). */
function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const key = e.key.toLowerCase();
      // Ctrl+S mimo Monaco (např. v Exploreru) – uložit aktivní soubor, ne stránku prohlížeče.
      if (e.ctrlKey && !e.shiftKey && !e.altKey && key === 's' && !target?.closest('.xterm')) {
        e.preventDefault();
        if (!target?.closest('.monaco-editor') && activeKey.value) void saveFile(activeKey.value);
        return;
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && key === 'p' && !target?.closest('.xterm')) {
        e.preventDefault();
        setLayout({ sidebarVisible: true, activeView: 'search' });
        searchMode.value = 'files';
        searchFocusTick.value++;
        return;
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && key === 'f' && !target?.closest('.xterm')) {
        e.preventDefault();
        setLayout({ sidebarVisible: true, activeView: 'search' });
        searchMode.value = 'content';
        searchFocusTick.value++;
        return;
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && key === 'h' && !target?.closest('.xterm')) {
        e.preventDefault();
        setLayout({ sidebarVisible: true, activeView: 'search' });
        searchMode.value = 'content';
        replaceOpen.value = true;
        searchFocusTick.value++;
        return;
      }
      if (target?.closest('.xterm') || target?.closest('.monaco-editor')) return;
      const l = layout.value;
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        setLayout({ sidebarVisible: !l.sidebarVisible });
        e.preventDefault();
      } else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        setLayout({ panelVisible: !l.panelVisible });
        e.preventDefault();
      } else if (e.ctrlKey && e.altKey && e.key.toLowerCase() === 'p') {
        setLayout({ previewVisible: !l.previewVisible });
        e.preventDefault();
      } else if (e.ctrlKey && e.shiftKey && (e.key === '`' || e.key === '~' || e.code === 'Backquote')) {
        const p = activeProject.value;
        if (p) void createTerminal(p.id);
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function Workbench() {
  useShortcuts();
  const l = layout.value;
  const workbenchCols = l.sidebarVisible ? `48px ${l.sidebarW}px 4px 1fr` : '48px 1fr';

  return (
    <div class="app">
      <TopBar />
      <div class="workbench" style={{ gridTemplateColumns: workbenchCols }}>
        <ActivityRail />
        {l.sidebarVisible && (
          <>
            <SideBar />
            <Splitter
              axis="x"
              label="Šířka postranního panelu"
              getValue={() => layout.value.sidebarW}
              onChange={(v) => setLayout({ sidebarW: clamp(v, 160, Math.min(900, window.innerWidth * 0.5)) })}
              onReset={() => setLayout({ sidebarW: DEFAULT_LAYOUT.sidebarW })}
            />
          </>
        )}
        <MainArea />
      </div>
      <StatusBar />
    </div>
  );
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

function TopBar() {
  const l = layout.value;
  const toggle = (key: keyof Pick<Layout, 'sidebarVisible' | 'panelVisible' | 'previewVisible'>) => setLayout({ [key]: !l[key] } as Partial<Layout>);

  return (
    <header class="topbar">
      <div class="brand">
        <Code2 size={20} class="accent" />
        <span class="brand-name">WSL Studio</span>
        <span class="beta">BETA</span>
      </div>
      <ProjectPicker />
      <ConnectionPill />
      <div class="topbar-spacer" />
      <RunControls />
      <div class="toggle-group" role="group" aria-label="Rozložení">
        <button
          class={`icon-btn${l.sidebarVisible ? ' on' : ''}`}
          title="Postranní panel (Ctrl+B)"
          aria-pressed={l.sidebarVisible}
          onClick={() => toggle('sidebarVisible')}
        >
          <PanelLeft size={17} />
        </button>
        <button
          class={`icon-btn${l.panelVisible ? ' on' : ''}`}
          title="Spodní panel (Ctrl+J)"
          aria-pressed={l.panelVisible}
          onClick={() => toggle('panelVisible')}
        >
          <PanelBottom size={17} />
        </button>
        <button
          class={`icon-btn${l.previewVisible ? ' on' : ''}`}
          title="Náhled (Ctrl+Alt+P)"
          aria-pressed={l.previewVisible}
          onClick={() => toggle('previewVisible')}
        >
          <PanelRight size={17} />
        </button>
      </div>
      <button
        class="icon-btn"
        title="Odhlásit tento prohlížeč (relace v tmux běží dál)"
        onClick={async () => {
          if (await confirmDialog({ title: 'Odhlásit?', message: 'Prohlížeč se odhlásí. Terminálové relace v tmux poběží dál.', confirmLabel: 'Odhlásit' })) {
            await logout();
          }
        }}
      >
        <LogOut size={17} />
      </button>
    </header>
  );
}

const RAIL: { id: Layout['activeView']; label: string; icon: typeof Files; ready: boolean; stage?: string }[] = [
  { id: 'explorer', label: 'Průzkumník', icon: Files, ready: true },
  { id: 'search', label: 'Hledání (Ctrl+P, Ctrl+Shift+F, Ctrl+Shift+H)', icon: Search, ready: true },
  { id: 'git', label: 'Git', icon: GitBranch, ready: true },
  { id: 'run', label: 'Spouštění a úlohy', icon: Play, ready: true },
  { id: 'agents', label: 'AI agenti', icon: Bot, ready: true },
  { id: 'docker', label: 'Docker', icon: DockerIcon as unknown as typeof Files, ready: true },
];

/** Běžící agenti aktivního projektu (badge v railu). */
const runningAgents = () => agentSessions.value.filter((s) => s.projectId === activeProject.value?.id && isAgentRunning(s)).length;

function ActivityRail() {
  const l = layout.value;
  return (
    <nav class="rail" aria-label="Hlavní navigace">
      {RAIL.map((item) => {
        const Icon = item.icon;
        const active = l.sidebarVisible && l.activeView === item.id;
        return (
          <button
            key={item.id}
            class={`rail-btn${active ? ' active' : ''}`}
            title={item.ready ? item.label : `${item.label} – zatím není implementováno (${item.stage})`}
            aria-label={item.label}
            disabled={!item.ready}
            onClick={() => {
              if (active) setLayout({ sidebarVisible: false });
              else setLayout({ activeView: item.id, sidebarVisible: true });
            }}
          >
            <Icon size={22} />
            {item.id === 'agents' && runningAgents() > 0 && (
              <span class="rail-badge agent" aria-label={`${runningAgents()} běžících agentů`}>
                {runningAgents()}
              </span>
            )}
            {item.id === 'git' && gitChangeCount.value > 0 && (
              <span class="rail-badge" aria-label={`${gitChangeCount.value} změněných souborů`}>
                {gitChangeCount.value > 999 ? '999+' : gitChangeCount.value}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}

function SideBar() {
  const view = layout.value.activeView;
  return (
    <aside class="sidebar">
      {view === 'search' ? (
        <SearchView />
      ) : view === 'run' ? (
        <RunView />
      ) : view === 'git' ? (
        <GitView />
      ) : view === 'agents' ? (
        <AgentsView />
      ) : view === 'docker' ? (
        <DockerView />
      ) : (
        <Explorer />
      )}
    </aside>
  );
}

function MainArea() {
  const l = layout.value;
  const rows = l.panelVisible ? `minmax(80px, ${1 - l.panelRatio}fr) 4px minmax(120px, ${l.panelRatio}fr)` : '1fr';
  const mainRef = useRef<HTMLDivElement>(null);

  return (
    <div class="main" ref={mainRef} style={{ gridTemplateRows: rows }}>
      <TopRow />
      {l.panelVisible && (
        <>
          <Splitter
            axis="y"
            invert
            label="Výška spodního panelu"
            getValue={() => layout.value.panelRatio * (mainRef.current?.clientHeight ?? 600)}
            onChange={(px) => setLayout({ panelRatio: clamp(px / (mainRef.current?.clientHeight ?? 600), 0.12, 0.85) })}
            onReset={() => setLayout({ panelRatio: DEFAULT_LAYOUT.panelRatio })}
          />
          <BottomPanel />
        </>
      )}
    </div>
  );
}

function TopRow() {
  const l = layout.value;
  const rowRef = useRef<HTMLDivElement>(null);
  const cols = l.previewVisible ? `minmax(200px, ${l.editorRatio}fr) 4px minmax(200px, ${1 - l.editorRatio}fr)` : '1fr';
  return (
    <div class="top-row" ref={rowRef} style={{ gridTemplateColumns: cols }}>
      <EditorArea />
      {l.previewVisible && (
        <>
          <Splitter
            axis="x"
            label="Poměr editor / náhled"
            getValue={() => layout.value.editorRatio * (rowRef.current?.clientWidth ?? 1000)}
            onChange={(px) => setLayout({ editorRatio: clamp(px / (rowRef.current?.clientWidth ?? 1000), 0.15, 0.85) })}
            onReset={() => setLayout({ editorRatio: DEFAULT_LAYOUT.editorRatio })}
          />
          <PreviewPanel />
        </>
      )}
    </div>
  );
}

const BOTTOM_TABS: { id: Layout['bottomTab'] | 'debug'; label: string; ready: boolean; note?: string }[] = [
  { id: 'terminal', label: 'Terminál', ready: true },
  { id: 'git', label: 'Git', ready: true },
  { id: 'problems', label: 'Problémy', ready: true },
  { id: 'output', label: 'Výstup', ready: true },
  { id: 'debug', label: 'Ladění', ready: false, note: 'debugger (DAP) je plánován až po v1' },
];

/** Varování/chyby ve Výstupu, které uživatel ještě neviděl (od posledního otevření záložky). */
let outputSeenSeq = 0;
function unseenOutputWarnings(): number {
  return projectOutput.value.filter((e) => e.seq > outputSeenSeq && e.level !== 'info').length;
}

function BottomPanel() {
  const l = layout.value;
  const problemCount = problems.value.filter((p) => p.projectId === activeProject.value?.id).length + tscCount.value;
  const outputWarnings = l.bottomTab === 'output' ? 0 : unseenOutputWarnings();
  return (
    <section class="bottom-panel">
      <div class="panel-tabs" role="tablist">
        {BOTTOM_TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={l.bottomTab === t.id}
            class={`panel-tab${l.bottomTab === t.id ? ' active' : ''}`}
            disabled={!t.ready}
            title={t.ready ? t.label : `${t.label} – zatím není k dispozici (${t.note})`}
            onClick={() => {
              if (t.id === 'debug') return;
              if (l.bottomTab === 'output') outputSeenSeq = projectOutput.value.at(-1)?.seq ?? outputSeenSeq;
              setLayout({ bottomTab: t.id });
            }}
          >
            {t.label}
            {t.id === 'git' && gitChangeCount.value > 0 && <span class="count-badge info">{gitChangeCount.value}</span>}
            {t.id === 'problems' && problemCount > 0 && <span class="count-badge">{problemCount}</span>}
            {t.id === 'output' && outputWarnings > 0 && <span class="count-badge warn">{outputWarnings}</span>}
          </button>
        ))}
        <div class="topbar-spacer" />
        {events.value?.state.value === 'reconnecting' && <span class="warn-text small">⟳ obnovuji spojení s backendem…</span>}
      </div>
      <div class="panel-body">
        {/* Terminály zůstávají připojené i na jiných záložkách panelu. */}
        <div class="panel-page" style={{ display: l.bottomTab === 'terminal' ? 'flex' : 'none' }}>
          <TerminalPanel />
        </div>
        {l.bottomTab === 'git' && <GitView wide />}
        {l.bottomTab === 'problems' && <ProblemsPanel />}
        {l.bottomTab === 'output' && <OutputPanel />}
      </div>
    </section>
  );
}
