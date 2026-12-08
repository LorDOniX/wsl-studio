import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ExternalLink, RotateCw, Play, Activity, Maximize2, Minimize2 } from 'lucide-preact';
import { BridgeMessage, type CameraAction, type PreviewCheck, type RunInfo } from '@wsls/shared';
import { activeProject, layout, setLayout } from '../../app/store';
import { api, errorMessage } from '../../services/api';
import { loadPref, savePref } from '../../services/storage';
import { z } from 'zod';
import { isActive, openRunLog, previewRun, previewRunChoice, previewUrlOf, projectRuns, startRun, usePortForPreview } from '../run/run-store';
import { runStateLabel } from '../run/RunView';

/** Sandbox náhledu: jiný origin než IDE → allow-same-origin nedává přístup k IDE; bez top-navigation. */
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock';

const VIEWPORTS = [
  { id: 'fill', label: 'Celá plocha', w: 0, h: 0 },
  { id: 'mobile', label: 'Mobil 375×667', w: 375, h: 667 },
  { id: 'tablet', label: 'Tablet 768×1024', w: 768, h: 1024 },
  { id: 'laptop', label: 'Notebook 1280×800', w: 1280, h: 800 },
] as const;
type ViewportId = (typeof VIEWPORTS)[number]['id'];

/** URL náhledu smí mířit jen na localhost / 127.0.0.1 a povolený port. */
export function parsePreviewUrl(text: string, allowedPorts: Set<number>): { url: string; error: null } | { url: null; error: string } {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return { url: null, error: 'Neplatná adresa.' };
  }
  if (u.protocol !== 'http:') return { url: null, error: 'Jen http:// na localhost.' };
  if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return { url: null, error: 'Náhled smí ukazovat jen localhost.' };
  if (u.username || u.password) return { url: null, error: 'Adresa nesmí obsahovat přihlašovací údaje.' };
  const port = Number(u.port);
  if (!allowedPorts.has(port)) return { url: null, error: `Port ${u.port || '80'} není portem náhledu žádné úlohy projektu.` };
  return { url: u.href, error: null };
}

interface Stats {
  fps?: number;
  frameMs?: number;
  triangles?: number;
  drawCalls?: number;
  geometries?: number;
  textures?: number;
}

export function PreviewPanel() {
  const project = activeProject.value;
  const run = previewRun.value;
  const runs = projectRuns.value.filter((r) => r.previewPort || r.detectedUrl);
  const baseUrl = run ? previewUrlOf(run) : null;
  const allowedPorts = new Set(projectRuns.value.flatMap((r) => (r.previewPort ? [r.previewPort] : [])));

  const [url, setUrl] = useState<string | null>(baseUrl);
  const [urlText, setUrlText] = useState(baseUrl ?? '');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [check, setCheck] = useState<PreviewCheck | { error: string } | null>(null);
  const [forceShow, setForceShow] = useState(false);
  const [viewport, setViewport] = useState<ViewportId>(() => loadPref('preview:viewport', z.enum(['fill', 'mobile', 'tablet', 'laptop']), 'fill'));
  useEffect(() => savePref('preview:viewport', viewport), [viewport]);

  // Změna úlohy nebo jejího portu → nová výchozí URL.
  useEffect(() => {
    setUrl(baseUrl);
    setUrlText(baseUrl ?? '');
    setUrlError(null);
    setForceShow(false);
  }, [run?.id, baseUrl]);

  const ready = !!run && isActive(run) && run.ready;
  const showFrame = !!url && !!run && isActive(run) && (ready || forceShow);

  // Před vložením zjistit, zda to stránka dovolí (X-Frame-Options / frame-ancestors).
  useEffect(() => {
    setCheck(null);
    if (!showFrame || !url || !project) return;
    const u = new URL(url);
    let cancelled = false;
    api<PreviewCheck>('GET', `/api/projects/${project.id}/preview-check?port=${u.port}&path=${encodeURIComponent(u.pathname + u.search)}`)
      .then((c) => !cancelled && setCheck(c))
      .catch((err) => !cancelled && setCheck({ error: errorMessage(err) }));
    return () => {
      cancelled = true;
    };
  }, [showFrame, url, project?.id, reloadKey]);

  const navigate = (e: Event) => {
    e.preventDefault();
    const res = parsePreviewUrl(urlText, allowedPorts);
    setUrlError(res.error);
    if (res.url) {
      setUrl(res.url);
      setUrlText(res.url);
      setReloadKey((k) => k + 1);
    }
  };

  const openExternal = () => url && window.open(url, '_blank', 'noopener,noreferrer');
  const maximized = !layout.value.sidebarVisible && !layout.value.panelVisible && layout.value.editorRatio <= 0.16;

  return (
    <section class="preview-area">
      <div class="pane-header preview-header">
        <span>Náhled</span>
        {runs.length > 1 && project && (
          <select
            class="input preview-run-select"
            value={run?.id ?? ''}
            title="Úloha zobrazená v náhledu"
            onChange={(e) => (previewRunChoice.value = { ...previewRunChoice.value, [project.id]: (e.target as HTMLSelectElement).value })}
          >
            {runs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} {r.previewPort ? `:${r.previewPort}` : ''} – {runStateLabel(r).text}
              </option>
            ))}
          </select>
        )}
        <div class="pane-actions">
          <select
            class="input preview-viewport"
            value={viewport}
            title="Velikost viewportu"
            onChange={(e) => setViewport((e.target as HTMLSelectElement).value as ViewportId)}
          >
            {VIEWPORTS.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
          <button class="icon-btn" title="Obnovit náhled" disabled={!showFrame} onClick={() => setReloadKey((k) => k + 1)}>
            <RotateCw size={14} />
          </button>
          <button class="icon-btn" title="Otevřít v nové kartě" disabled={!url} onClick={openExternal}>
            <ExternalLink size={14} />
          </button>
          <button
            class="icon-btn"
            title={maximized ? 'Obnovit rozložení' : 'Maximalizovat náhled'}
            onClick={() =>
              maximized
                ? setLayout({ sidebarVisible: true, panelVisible: true, editorRatio: 0.55 })
                : setLayout({ sidebarVisible: false, panelVisible: false, editorRatio: 0.15 })
            }
          >
            {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        </div>
      </div>
      {url && (
        <form class="preview-urlbar" onSubmit={navigate}>
          <input
            class={`input mono${urlError ? ' invalid' : ''}`}
            value={urlText}
            aria-label="Adresa náhledu"
            spellcheck={false}
            onInput={(e) => setUrlText((e.target as HTMLInputElement).value)}
          />
          {urlError && <div class="field-error small">{urlError}</div>}
        </form>
      )}
      <div class="preview-body">
        <PreviewBody
          run={run}
          url={url}
          showFrame={showFrame}
          check={check}
          reloadKey={reloadKey}
          viewport={viewport}
          onForceShow={() => setForceShow(true)}
          onExternal={openExternal}
        />
      </div>
    </section>
  );
}

function PreviewBody(p: {
  run: RunInfo | null;
  url: string | null;
  showFrame: boolean;
  check: PreviewCheck | { error: string } | null;
  reloadKey: number;
  viewport: ViewportId;
  onForceShow: () => void;
  onExternal: () => void;
}) {
  const project = activeProject.value;
  const r = p.run;
  if (!project) return <div class="placeholder">Nejdřív vyber projekt.</div>;
  if (!r) {
    return (
      <div class="placeholder">
        <div>Náhled se zobrazí po spuštění dev serveru s nastaveným portem náhledu.</div>
        <div class="muted small">Spusť skript tlačítkem ▶ v horní liště (např. „dev“). Port nastavíš v konfiguraci úlohy.</div>
      </div>
    );
  }
  if (!r.previewPort) {
    return (
      <div class="placeholder">
        <div>
          Úloha <b>{r.name}</b> nemá nastavený port náhledu.
        </div>
        {r.detectedUrl ? (
          <div>
            Ve výstupu procesu je adresa <span class="mono">{r.detectedUrl}</span>.{' '}
            <button class="btn btn-small btn-primary" onClick={() => void usePortForPreview(r)}>
              Použít pro náhled
            </button>
          </div>
        ) : (
          <div class="muted small">{isActive(r) ? 'Čekám, jestli proces vypíše adresu…' : 'Nastav port v konfiguraci úlohy.'}</div>
        )}
      </div>
    );
  }
  if (!isActive(r)) {
    const st = runStateLabel(r);
    return (
      <div class="placeholder">
        <div>
          Úloha <b>{r.name}</b> neběží ({st.text}).
        </div>
        <div class="placeholder-actions">
          <button class="btn btn-small btn-primary" onClick={() => void startRun(r.projectId, { configId: r.configId })}>
            <Play size={12} /> Spustit znovu
          </button>
          <button class="btn btn-small" onClick={() => openRunLog(r)}>
            Zobrazit log
          </button>
        </div>
      </div>
    );
  }
  if (!p.showFrame) {
    return (
      <div class="placeholder">
        {r.readyTimedOut ? (
          <>
            <div class="warn-text">
              Port {r.previewPort} neodpověděl v nastaveném čase. Proces běží – zkontroluj log, zda server naslouchá na správném portu.
            </div>
            {r.detectedUrl && Number(new URL(r.detectedUrl).port) !== r.previewPort && (
              <div>
                Proces hlásí <span class="mono">{r.detectedUrl}</span>{' '}
                <button class="btn btn-small" onClick={() => void usePortForPreview(r)}>
                  Použít pro náhled
                </button>
              </div>
            )}
          </>
        ) : (
          <div>
            <span class="spinner" /> Čekám, až odpoví <span class="mono">http://localhost:{r.previewPort}</span>…
          </div>
        )}
        <div class="placeholder-actions">
          <button class="btn btn-small" onClick={() => openRunLog(r)}>
            Zobrazit log
          </button>
          <button class="btn btn-small" onClick={p.onForceShow}>
            Přesto zobrazit
          </button>
        </div>
      </div>
    );
  }
  if (!p.check) return <div class="placeholder muted">Ověřuji náhled…</div>;
  if ('error' in p.check) return <div class="placeholder error-text">{p.check.error}</div>;
  if (!p.check.reachable) {
    return (
      <div class="placeholder">
        <div class="warn-text">{p.check.reason}</div>
      </div>
    );
  }
  if (!p.check.frameable) {
    return (
      <div class="placeholder">
        <div>Stránku nelze vložit do náhledu.</div>
        <div class="muted small">{p.check.reason} Ochrana stránky se neobchází.</div>
        <button class="btn btn-small btn-primary" onClick={p.onExternal}>
          <ExternalLink size={12} /> Otevřít v nové kartě
        </button>
      </div>
    );
  }
  return <PreviewFrame key={`${p.url}#${p.reloadKey}`} url={p.url!} viewport={p.viewport} />;
}

/* ---------------- iframe + bridge ---------------- */

function PreviewFrame({ url, viewport }: { url: string; viewport: ViewportId }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [caps, setCaps] = useState<string[] | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [showStats, setShowStats] = useState(() => loadPref('preview:stats', z.boolean(), true));
  useEffect(() => savePref('preview:stats', showStats), [showStats]);
  const origin = new URL(url).origin;
  const vp = VIEWPORTS.find((v) => v.id === viewport)!;

  // Pevný viewport se zmenší, aby se vešel (CSS transform).
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !vp.w) return setScale(1);
    const update = () => setScale(Math.min(1, (host.clientWidth - 16) / vp.w, (host.clientHeight - 16) / vp.h));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(host);
    return () => ro.disconnect();
  }, [vp.w, vp.h]);

  // Bridge: zprávy jen z přesného originu náhledu a z jeho okna; validace + rate limit 20/s.
  useEffect(() => {
    let windowStart = Date.now();
    let count = 0;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== frameRef.current?.contentWindow) return;
      const now = Date.now();
      if (now - windowStart > 1000) {
        windowStart = now;
        count = 0;
      }
      if (++count > 20) return;
      const msg = BridgeMessage.safeParse(e.data);
      if (!msg.success) return;
      if (msg.data.type === 'hello') setCaps(msg.data.capabilities);
      else if (msg.data.type === 'stats') {
        const { fps, frameMs, triangles, drawCalls, geometries, textures } = msg.data;
        setStats({ fps, frameMs, triangles, drawCalls, geometries, textures });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin]);

  const onLoad = () => {
    // Nové načtení (i HMR full reload) → bridge se ohlásí znovu.
    setCaps(null);
    setStats(null);
    frameRef.current?.contentWindow?.postMessage({ source: 'wsl-studio', v: 1, type: 'init' }, origin);
  };
  const camera = (action: CameraAction) =>
    frameRef.current?.contentWindow?.postMessage({ source: 'wsl-studio', v: 1, type: 'camera', action }, origin);

  const style = vp.w ? { width: `${vp.w}px`, height: `${vp.h}px`, transform: `scale(${scale})` } : undefined;
  return (
    <div class={`preview-frame-host${vp.w ? ' fixed' : ''}`} ref={hostRef}>
      <div class="preview-frame-box" style={vp.w ? { width: `${vp.w * scale}px`, height: `${vp.h * scale}px` } : undefined}>
        <iframe
          ref={frameRef}
          class="preview-frame"
          src={url}
          title="Náhled aplikace"
          sandbox={SANDBOX}
          allow="fullscreen; clipboard-write"
          referrerpolicy="no-referrer"
          style={style}
          onLoad={onLoad}
        />
      </div>
      {vp.w > 0 && scale < 1 && <div class="preview-scale muted small">{Math.round(scale * 100)} %</div>}
      {caps && (
        <div class="preview-stats">
          <button class="icon-btn" title={showStats ? 'Skrýt statistiky' : 'Zobrazit statistiky aplikace'} onClick={() => setShowStats(!showStats)}>
            <Activity size={14} />
          </button>
          {showStats && stats && (
            <div class="stats-grid" aria-label="Statistiky z aplikace">
              {stats.fps !== undefined && (
                <>
                  <span>FPS</span>
                  <b>{stats.fps.toFixed(0)}</b>
                </>
              )}
              {stats.frameMs !== undefined && (
                <>
                  <span>snímek</span>
                  <b>{stats.frameMs.toFixed(1)} ms</b>
                </>
              )}
              {stats.triangles !== undefined && (
                <>
                  <span>trojúhelníky</span>
                  <b>{stats.triangles.toLocaleString('cs')}</b>
                </>
              )}
              {stats.drawCalls !== undefined && (
                <>
                  <span>draw calls</span>
                  <b>{stats.drawCalls}</b>
                </>
              )}
              {stats.geometries !== undefined && (
                <>
                  <span>geometrie</span>
                  <b>{stats.geometries}</b>
                </>
              )}
              {stats.textures !== undefined && (
                <>
                  <span>textury</span>
                  <b>{stats.textures}</b>
                </>
              )}
            </div>
          )}
          {showStats && caps.includes('camera') && (
            <div class="camera-tools" role="group" aria-label="Kamera">
              <button class="btn btn-small" onClick={() => camera('reset')}>
                Reset
              </button>
              <button class="btn btn-small" onClick={() => camera('fit')}>
                Celá scéna
              </button>
              <button class="btn btn-small" onClick={() => camera('top')}>
                Shora
              </button>
              <button class="btn btn-small" onClick={() => camera('front')}>
                Zepředu
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
