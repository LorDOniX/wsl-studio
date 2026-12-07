import { useEffect, useRef, useState } from 'preact/hooks';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { TerminalConnection } from '../../services/terminal-conn';
import { handleAuthLost, notify } from '../../app/store';

export const TERMINAL_THEME: ITheme = {
  background: '#15181C',
  foreground: '#D5D9E0',
  cursor: '#D5D9E0',
  cursorAccent: '#15181C',
  selectionBackground: '#8267E855',
  black: '#1B1F24',
  red: '#E46B75',
  green: '#52D38B',
  yellow: '#E5B45E',
  blue: '#3278C9',
  magenta: '#A48BF0',
  cyan: '#4FC1D6',
  white: '#D5D9E0',
  brightBlack: '#5C6370',
  brightRed: '#F08A93',
  brightGreen: '#7BE3A8',
  brightYellow: '#F0CB85',
  brightBlue: '#5A9BE0',
  brightMagenta: '#BBA7F5',
  brightCyan: '#7DD6E6',
  brightWhite: '#FFFFFF',
};

const STATE_TEXT: Record<string, string> = {
  connecting: 'Připojuji…',
  reconnecting: 'Spojení přerušeno – znovu připojuji',
  failed: 'Spojení se nepodařilo obnovit',
  exited: 'Relace skončila',
  closed: 'Odpojeno od relace (relace běží dál)',
};

interface Props {
  sessionId: string;
  visible: boolean;
  /** Registrace spojení pro akce z nadřazené komponenty (detach, takeover). */
  onConnection?: (id: string, conn: TerminalConnection | null) => void;
}

/**
 * Jeden xterm.js terminál napojený na tmux relaci. Instance zůstává naživu i když je skrytá
 * (zachová scrollback a spojení); přepnutí záložky jen změní viditelnost.
 */
export function TerminalView({ sessionId, visible, onConnection }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const connRef = useRef<TerminalConnection | null>(null);
  // Stav kvůli přerenderování – signály spojení se čtou až po jeho vytvoření.
  const [conn, setConn] = useState<TerminalConnection | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  useEffect(() => {
    const host = hostRef.current!;
    const term = new Terminal({
      fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, "JetBrains Mono", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      theme: TERMINAL_THEME,
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const unicode = new Unicode11Addon();
    term.loadAddon(unicode);
    term.unicode.activeVersion = '11';
    term.loadAddon(
      new WebLinksAddon((_e, uri) => {
        if (/^https?:\/\//i.test(uri)) window.open(uri, '_blank', 'noopener,noreferrer');
      }),
    );
    term.open(host);
    // WebGL renderer je rychlejší; při nedostupnosti zůstane výchozí DOM renderer.
    void import('@xterm/addon-webgl')
      .then(({ WebglAddon }) => {
        if (!termRef.current) return;
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
      })
      .catch(() => undefined);

    termRef.current = term;
    fitRef.current = fit;

    const safeFit = () => {
      if (!visibleRef.current || host.clientWidth < 20 || host.clientHeight < 20) return;
      try {
        fit.fit();
      } catch {
        /* terminál není v DOM */
      }
    };
    safeFit();

    const conn = new TerminalConnection(
      sessionId,
      {
        write: (data, cb) => term.write(data, cb),
        size: () => ({ cols: term.cols, rows: term.rows }),
      },
      handleAuthLost,
    );
    connRef.current = conn;
    setConn(conn);
    onConnection?.(sessionId, conn);

    term.onData((d) => conn.input(d));
    term.onBinary((d) => conn.input(d));
    term.onResize(({ cols, rows }) => conn.resize(cols, rows));

    const copySelection = () => {
      const sel = term.getSelection();
      if (sel) void navigator.clipboard?.writeText(sel).catch(() => notify('warn', 'Kopírování do schránky selhalo.'));
    };
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const key = e.key.toLowerCase();
      // Ctrl+C s výběrem = kopírovat; bez výběru jde ^C do PTY (SIGINT).
      if (e.ctrlKey && !e.shiftKey && !e.altKey && key === 'c' && term.hasSelection()) {
        copySelection();
        term.clearSelection();
        return false;
      }
      if (e.ctrlKey && e.shiftKey && key === 'c') {
        copySelection();
        return false;
      }
      if (e.ctrlKey && e.shiftKey && key === 'v') {
        void navigator.clipboard
          ?.readText()
          .then((t) => t && term.paste(t))
          .catch(() => notify('warn', 'Čtení schránky prohlížeč nepovolil – použij Ctrl+V.'));
        return false;
      }
      // Ctrl+V: necháme prohlížeč vyvolat nativní paste → xterm ho zpracuje (bracketed paste).
      if (e.ctrlKey && !e.shiftKey && !e.altKey && key === 'v') return false;
      return true;
    });

    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(safeFit);
    });
    ro.observe(host);

    conn.start();

    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      onConnection?.(sessionId, null);
      conn.dispose();
      term.dispose();
      termRef.current = null;
      connRef.current = null;
      setConn(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    if (!visible) return;
    const id = requestAnimationFrame(() => {
      const host = hostRef.current;
      if (host && host.clientWidth >= 20 && host.clientHeight >= 20) {
        try {
          fitRef.current?.fit();
        } catch {
          /* ignore */
        }
      }
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [visible]);

  const state = conn?.state.value ?? 'connecting';
  const role = conn?.role.value ?? 'writer';
  const attempt = conn?.attempt.value ?? 0;
  const lastError = conn?.lastError.value ?? null;

  return (
    <div class="terminal-view" style={{ display: visible ? 'flex' : 'none' }}>
      {state === 'attached' && role === 'observer' && (
        <div class="terminal-banner">
          <span>👁 Pouze sledování – vstup má jiné okno.</span>
          <button class="btn btn-small" onClick={() => conn?.takeover()}>
            Převzít vstup
          </button>
        </div>
      )}
      <div class="terminal-host" ref={hostRef} onMouseDown={() => termRef.current?.focus()} />
      {state !== 'attached' && (
        <div class={`terminal-overlay state-${state}`}>
          <div class="terminal-overlay-box">
            <div>
              {state === 'reconnecting' ? `⟳ ${STATE_TEXT[state]} (pokus ${attempt})…` : STATE_TEXT[state]}
            </div>
            {lastError && state !== 'connecting' && <div class="muted">{lastError}</div>}
            {state === 'reconnecting' && <div class="muted">Vstup je během výpadku vypnutý a nic se neodešle znovu.</div>}
            {(state === 'failed' || state === 'closed') && (
              <button class="btn btn-small" onClick={() => conn?.retry()}>
                {state === 'closed' ? 'Znovu připojit' : 'Zkusit znovu'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
