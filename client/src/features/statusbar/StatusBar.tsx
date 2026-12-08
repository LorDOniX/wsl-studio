import { useEffect, useState } from 'preact/hooks';
import type { ProjectMeta } from '@wsls/shared';
import { events, health, sessions, activeProjectId, resyncTick, watchStatus } from '../../app/store';
import { api } from '../../services/api';
import { activeFile, cursorInfo, autosave } from '../editor/editor-store';
import { fetchRemote, gitBusy, openGitView, projectRepo } from '../git/git-store';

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
  const pid = activeProjectId.value;
  const [meta, setMeta] = useState<ProjectMeta | null>(null);
  useEffect(() => {
    setMeta(null);
    if (!pid) return;
    api<ProjectMeta>('GET', `/api/projects/${pid}/meta`)
      .then(setMeta)
      .catch(() => setMeta(null));
  }, [pid, resyncTick.value]);
  const file = activeFile.value;
  const cur = cursorInfo.value;
  const watch = pid ? watchStatus.value[pid] : undefined;
  const repo = projectRepo.value;
  const busy = pid ? gitBusy.value[pid] : null;
  return (
    <footer class="statusbar">
      <span class="sb-item">{state === 'connected' ? '● připojeno' : state === 'failed' ? '✕ odpojeno' : '⟳ připojuji'}</span>
      {repo && pid && (
        <>
          <button class="sb-item sb-btn" title="Git: větev (otevře panel Git)" onClick={openGitView}>
            ⎇ {repo.branch ?? `HEAD ${repo.head ?? ''}`}
            {repo.operation && ` (${repo.operation})`}
          </button>
          <button
            class="sb-item sb-btn"
            title={repo.upstream ? `↑ commity k odeslání, ↓ ke stažení (${repo.upstream}, podle posledního fetch). Kliknutím fetch.` : 'Větev nemá upstream'}
            disabled={!!busy || !repo.upstream}
            onClick={() => void fetchRemote(pid)}
          >
            {busy ? `⟳ ${busy}…` : repo.upstream ? `↑${repo.ahead ?? '?'} ↓${repo.behind ?? '?'}` : '↑↓ –'}
          </button>
        </>
      )}
      {h && <span class="sb-item">WSL: {h.wslDistro ?? h.osName ?? '?'}</span>}
      {h && <span class="sb-item">Node (backend) {h.node}</span>}
      <span class="sb-item">
        Relace: {live.length}
        {foreign > 0 && ` (${foreign} v jiných projektech)`}
      </span>
      {meta?.typescript && <span class="sb-item" title="Verze z node_modules projektu">TypeScript {meta.typescript}</span>}
      {meta?.vite && <span class="sb-item" title="Verze z node_modules projektu">Vite {meta.vite}</span>}
      {watch?.mode === 'polling' && (
        <span class="sb-item sb-warn" title={watch.warning ?? ''}>
          ! sledování změn: polling
        </span>
      )}
      <span class="sb-spacer" />
      {file?.kind === 'text' && cur && (
        <>
          <span class="sb-item">
            Ř {cur.line}, Sl {cur.col}
            {cur.selected > 0 && ` (vybráno ${cur.selected})`}
          </span>
          <span class="sb-item">{cur.indent}</span>
          <span class="sb-item">{file.bom ? 'UTF-8 s BOM' : 'UTF-8'}</span>
          <span class="sb-item">{file.eol ?? 'LF'}</span>
          <span class="sb-item">{file.language ?? 'plaintext'}</span>
        </>
      )}
      {autosave.value !== 'off' && <span class="sb-item" title="Automatické ukládání po 1 s nečinnosti">autosave</span>}
      {h && !h.tools.tmux.available && <span class="sb-item sb-warn">! tmux chybí</span>}
      {h && !h.tools.nodePty.available && <span class="sb-item sb-warn">! node-pty nedostupný</span>}
      {h && !h.tools.rg.available && <span class="sb-item sb-warn" title="sudo apt install ripgrep">! rg chybí</span>}
      {h?.tools.tmux.available && <span class="sb-item">tmux {h.tools.tmux.version}</span>}
    </footer>
  );
}
