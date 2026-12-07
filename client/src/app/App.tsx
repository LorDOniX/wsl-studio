import { useEffect, useRef } from 'preact/hooks';
import {
  Files,
  Search,
  GitBranch,
  Play,
  Bot,
  Square,
  PanelLeft,
  PanelBottom,
  PanelRight,
  LogOut,
  Code2,
  RefreshCw,
  ExternalLink,
} from 'lucide-preact';
import {
  activeProject,
  authError,
  authState,
  bootstrapAuth,
  createTerminal,
  events,
  health,
  layout,
  logout,
  refreshHealth,
  setLayout,
  DEFAULT_LAYOUT,
  type Layout,
} from './store';
import { Splitter } from '../components/Splitter';
import { DialogHost, confirmDialog } from '../components/Dialog';
import { Toasts } from '../components/Toasts';
import { ProjectPicker } from '../features/projects/ProjectPicker';
import { TerminalPanel } from '../features/terminal/TerminalPanel';
import { StatusBar, ConnectionPill } from '../features/statusbar/StatusBar';

export function App() {
  useEffect(() => {
    void bootstrapAuth();
  }, []);

  if (authState.value === 'checking') return <div class="center-screen muted">Načítám…</div>;
  if (authState.value === 'anonymous') return <LoginScreen />;
  return (
    <>
      <Workbench />
      <DialogHost />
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
      if (target?.closest('.xterm')) return;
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
  const toggle = (key: keyof Pick<Layout, 'sidebarVisible' | 'panelVisible' | 'previewVisible'>) =>
    setLayout({ [key]: !l[key] } as Partial<Layout>);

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
      <div class="run-group" title="Spouštění npm skriptů přibude v etapě 3 (Run manager).">
        <button class="btn run-btn" disabled>
          <Play size={14} /> Spustit
        </button>
        <button class="btn icon-only" disabled aria-label="Zastavit">
          <Square size={13} />
        </button>
      </div>
      <div class="toggle-group" role="group" aria-label="Rozložení">
        <button class={`icon-btn${l.sidebarVisible ? ' on' : ''}`} title="Postranní panel (Ctrl+B)" aria-pressed={l.sidebarVisible} onClick={() => toggle('sidebarVisible')}>
          <PanelLeft size={17} />
        </button>
        <button class={`icon-btn${l.panelVisible ? ' on' : ''}`} title="Spodní panel (Ctrl+J)" aria-pressed={l.panelVisible} onClick={() => toggle('panelVisible')}>
          <PanelBottom size={17} />
        </button>
        <button class={`icon-btn${l.previewVisible ? ' on' : ''}`} title="Náhled (Ctrl+Alt+P)" aria-pressed={l.previewVisible} onClick={() => toggle('previewVisible')}>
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
  { id: 'search', label: 'Hledání', icon: Search, ready: false, stage: 'etapa 2' },
  { id: 'git', label: 'Git', icon: GitBranch, ready: false, stage: 'etapa 4' },
  { id: 'run', label: 'Spouštění a úlohy', icon: Play, ready: false, stage: 'etapa 3' },
  { id: 'agents', label: 'AI agenti', icon: Bot, ready: false, stage: 'etapa 5' },
];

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
          </button>
        );
      })}
    </nav>
  );
}

function SideBar() {
  const p = activeProject.value;
  return (
    <aside class="sidebar">
      <div class="pane-header">
        <span>Průzkumník</span>
      </div>
      <div class="sidebar-body">
        {p ? (
          <>
            <div class="project-card">
              <div class="project-name">{p.name}</div>
              <div class="muted small break">{p.root}</div>
              {!p.available && <div class="field-error">Adresář projektu neexistuje.</div>}
            </div>
            <div class="placeholder small">
              Strom souborů, editor a sledování změn přibudou v etapě 2. Soubory zatím můžeš procházet v terminálu.
            </div>
          </>
        ) : (
          <div class="placeholder small">Vyber projekt v horní liště nebo přidej nový přes „Projekt ▾ → Přidat projekt…“.</div>
        )}
      </div>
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
          <PreviewArea />
        </>
      )}
    </div>
  );
}

function ToolRow({ label, status }: { label: string; status: { available: boolean; version: string | null; error?: string } | undefined }) {
  if (!status) return null;
  return (
    <tr>
      <td>{label}</td>
      <td class={status.available ? 'ok-text' : 'error-text'}>
        {status.available ? `✓ ${status.version ?? 'dostupné'}` : `✕ ${status.error ?? 'nedostupné'}`}
      </td>
    </tr>
  );
}

function EditorArea() {
  const h = health.value;
  return (
    <section class="editor-area">
      <div class="tabbar">
        <div class="tab active">Vítej</div>
      </div>
      <div class="welcome">
        <h2>WSL Studio</h2>
        <p class="muted">
          Hotový je terminál nad tmux (etapa 1). Editor Monaco, strom souborů, náhled a Git přibudou v dalších etapách.
        </p>
        <div class="welcome-cols">
          <div>
            <h3>Stav backendu</h3>
            {h ? (
              <table class="kv">
                <tbody>
                  <tr>
                    <td>Distribuce</td>
                    <td>{h.wslDistro ?? h.osName ?? 'neznámá'}</td>
                  </tr>
                  <tr>
                    <td>Node (backend)</td>
                    <td>{h.node}</td>
                  </tr>
                  <ToolRow label="node-pty" status={h.tools.nodePty} />
                  <ToolRow label="tmux" status={h.tools.tmux} />
                  <ToolRow label="git" status={h.tools.git} />
                  <ToolRow label="ripgrep (rg)" status={h.tools.rg} />
                </tbody>
              </table>
            ) : (
              <p class="muted">Načítám…</p>
            )}
            <button class="btn btn-small" onClick={() => void refreshHealth(true)}>
              <RefreshCw size={13} /> Znovu zkontrolovat
            </button>
          </div>
          <div>
            <h3>Klávesové zkratky</h3>
            <table class="kv">
              <tbody>
                <tr><td>Ctrl+Shift+`</td><td>nový terminál</td></tr>
                <tr><td>Ctrl+B / Ctrl+J</td><td>postranní / spodní panel</td></tr>
                <tr><td>Ctrl+Alt+P</td><td>náhled</td></tr>
                <tr><td>Ctrl+C (s výběrem)</td><td>kopírovat z terminálu</td></tr>
                <tr><td>Ctrl+V, Ctrl+Shift+V</td><td>vložit do terminálu</td></tr>
              </tbody>
            </table>
            <p class="muted small">
              Prohlížeč si rezervuje některé zkratky (Ctrl+W, Ctrl+T, Ctrl+N), takže k terminálu se nedostanou.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function PreviewArea() {
  return (
    <section class="preview-area">
      <div class="pane-header">
        <span>Náhled</span>
        <div class="pane-actions">
          <button class="icon-btn" disabled title="Otevřít v nové kartě – po spuštění dev serveru (etapa 3)">
            <ExternalLink size={14} />
          </button>
        </div>
      </div>
      <div class="placeholder">
        Živý náhled běžící aplikace se zobrazí po spuštění dev serveru přes Run manager (etapa 3).
        <br />
        Do té doby můžeš dev server spustit v terminálu a otevřít ho v nové kartě.
      </div>
    </section>
  );
}

const BOTTOM_TABS: { id: Layout['bottomTab'] | 'debug'; label: string; ready: boolean; note?: string }[] = [
  { id: 'terminal', label: 'Terminál', ready: true },
  { id: 'git', label: 'Git', ready: false, note: 'etapa 4' },
  { id: 'problems', label: 'Problémy', ready: false, note: 'etapa 2 (Monaco)' },
  { id: 'output', label: 'Výstup', ready: false, note: 'etapa 6' },
  { id: 'debug', label: 'Ladění', ready: false, note: 'debugger (DAP) je plánován až po v1' },
];

function BottomPanel() {
  const l = layout.value;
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
            onClick={() => t.id !== 'debug' && setLayout({ bottomTab: t.id })}
          >
            {t.label}
          </button>
        ))}
        <div class="topbar-spacer" />
        {events.value?.state.value === 'reconnecting' && <span class="warn-text small">⟳ obnovuji spojení s backendem…</span>}
      </div>
      <div class="panel-body">
        <TerminalPanel />
      </div>
    </section>
  );
}
