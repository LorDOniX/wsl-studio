/**
 * Volitelný „bridge“ mezi aplikací v náhledu a WSL Studio.
 *
 * - IDE po načtení iframe pošle {source:'wsl-studio', v:1, type:'init'} – přijímá se jen od rodičovského okna.
 * - Aplikace pak posílá do přesného originu IDE 'hello' (schopnosti) a ~2× za sekundu 'stats'
 *   se skutečnými hodnotami z rendereru (nic se nevymýšlí).
 * - Příkazy kamery z IDE se přijímají jen z originu, který poslal 'init'.
 *
 * Mimo WSL Studio (aplikace není v iframe nebo nikdo nepošle 'init') bridge nic nedělá.
 */

export type CameraAction = 'reset' | 'fit' | 'top' | 'front';

export interface RendererInfoLike {
  info: {
    render: { triangles: number; calls: number };
    memory: { geometries: number; textures: number };
  };
}

export interface BridgeOptions {
  app: string;
  renderer: RendererInfoLike;
  onCamera?: (action: CameraAction) => void;
  /** jak často posílat statistiky (ms) */
  intervalMs?: number;
}

const CAMERA_ACTIONS: readonly CameraAction[] = ['reset', 'fit', 'top', 'front'];

export function connectWslStudio(opts: BridgeOptions): { frame(): void; dispose(): void } {
  const noop = { frame() {}, dispose() {} };
  if (window.parent === window) return noop;

  let ideOrigin: string | null = null;
  let frames = 0;
  let everFramed = false;
  let frameTimeSum = 0;
  let lastFrameAt = performance.now();
  let windowStart = performance.now();

  const post = (msg: Record<string, unknown>) => {
    if (ideOrigin) window.parent.postMessage({ source: 'wsl-studio-bridge', v: 1, ...msg }, ideOrigin);
  };

  const onMessage = (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    const d = e.data as { source?: unknown; v?: unknown; type?: unknown; action?: unknown } | null;
    if (!d || d.source !== 'wsl-studio' || d.v !== 1) return;
    if (d.type === 'init') {
      if (ideOrigin && ideOrigin !== e.origin) return;
      ideOrigin = e.origin;
      post({ type: 'hello', app: opts.app, capabilities: opts.onCamera ? ['stats', 'camera'] : ['stats'] });
    } else if (d.type === 'camera' && e.origin === ideOrigin && CAMERA_ACTIONS.includes(d.action as CameraAction)) {
      opts.onCamera?.(d.action as CameraAction);
    }
  };
  window.addEventListener('message', onMessage);

  const timer = window.setInterval(() => {
    const now = performance.now();
    const elapsed = now - windowStart;
    if (!ideOrigin || elapsed <= 0) return;
    const { render, memory } = opts.renderer.info;
    post({
      type: 'stats',
      // FPS jen pokud aplikace snímky skutečně hlásí – jinak by „0“ bylo nepravdivé.
      fps: everFramed ? (frames * 1000) / elapsed : undefined,
      frameMs: frames ? frameTimeSum / frames : undefined,
      triangles: render.triangles,
      drawCalls: render.calls,
      geometries: memory.geometries,
      textures: memory.textures,
    });
    frames = 0;
    frameTimeSum = 0;
    windowStart = now;
  }, opts.intervalMs ?? 500);

  return {
    /** Volat jednou za vykreslený snímek. */
    frame() {
      const now = performance.now();
      frames++;
      everFramed = true;
      frameTimeSum += now - lastFrameAt;
      lastFrameAt = now;
    },
    dispose() {
      window.clearInterval(timer);
      window.removeEventListener('message', onMessage);
    },
  };
}
