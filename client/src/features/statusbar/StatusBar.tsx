import { events, health, sessions, activeProjectId } from '../../app/store';

/** Stav spojení s backendem – vždy symbol + text. */
export function ConnectionPill() {
  const state = events.value?.state.value ?? 'connecting';
  const attempt = events.value?.attempt.value ?? 0;
  const map = {
    connected: { cls: 'ok', symbol: '●', text: 'WSL připojeno' },
    connecting: { cls: 'idle', symbol: '○', text: 'Připojuji…' },
    reconnecting: { cls: 'warn', symbol: '⟳', text: `Znovu připojuji (${attempt})` },
    failed: { cls: 'error', symbol: '✕', text: 'Odpojeno' },
  } as const;
  const s = map[state];
  return (
    <div class={`conn-pill ${s.cls}`} role="status" title={state === 'failed' ? 'Kliknutím zkusíš znovu' : undefined}>
      <span aria-hidden="true">{s.symbol}</span> {s.text}
      {state === 'failed' && (
        <button class="link" onClick={() => events.value?.retry()}>
          zkusit znovu
        </button>
      )}
    </div>
  );
}

export function StatusBar() {
  const h = health.value;
  const all = sessions.value;
  const live = all.filter((s) => s.state === 'attached' || s.state === 'detached');
  const foreign = live.filter((s) => s.projectId !== activeProjectId.value).length;
  const state = events.value?.state.value ?? 'connecting';
  return (
    <footer class="statusbar">
      <span class="sb-item">{state === 'connected' ? '● připojeno' : state === 'failed' ? '✕ odpojeno' : '⟳ připojuji'}</span>
      {h && <span class="sb-item">WSL: {h.wslDistro ?? h.osName ?? '?'}</span>}
      {h && <span class="sb-item">Node (backend) {h.node}</span>}
      <span class="sb-item">
        Relace: {live.length}
        {foreign > 0 && ` (${foreign} v jiných projektech)`}
      </span>
      <span class="sb-spacer" />
      {h && !h.tools.tmux.available && <span class="sb-item sb-warn">! tmux chybí</span>}
      {h && !h.tools.nodePty.available && <span class="sb-item sb-warn">! node-pty nedostupný</span>}
      {h && !h.tools.rg.available && <span class="sb-item sb-warn" title="sudo apt install ripgrep">! rg chybí</span>}
      {h?.tools.tmux.available && <span class="sb-item">tmux {h.tools.tmux.version}</span>}
      <span class="sb-item">UTF-8</span>
    </footer>
  );
}
