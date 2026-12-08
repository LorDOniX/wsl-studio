import { computed, effect, signal } from '@preact/signals';
import type { DockerContainer, DockerContainerDetail, DockerOverview } from '@wsls/shared';
import { api, ApiRequestError, errorMessage } from '../../services/api';
import { layout, notify, notifyError } from '../../app/store';
import { confirmDialog } from '../../components/Dialog';

/*
 * Panel Docker: přehled se načítá jen když je panel vidět (polling 5 s, pozastavený ve skrytém okně).
 * Detail kontejneru se zobrazí ve stejném panelu (selectedContainer).
 */

const POLL_MS = 5000;

export const dockerOverview = signal<DockerOverview | null>(null);
export const dockerLoading = signal(false);
export const dockerError = signal<string | null>(null);
/** ID kontejneru zobrazeného v detailu (null = seznam) */
export const selectedContainer = signal<string | null>(null);
export const containerDetail = signal<{ id: string; data: DockerContainerDetail | null; error: string | null; gone: boolean } | null>(null);
export const stopping = signal<Record<string, boolean>>({});

let inflight: Promise<void> | null = null;

export function refreshDocker(force = false): Promise<void> {
  if (inflight) return inflight;
  dockerLoading.value = true;
  const p = api<DockerOverview>('GET', `/api/docker${force ? '?refresh=1' : ''}`)
    .then((o) => {
      dockerOverview.value = o;
      dockerError.value = null;
    })
    .catch((err: unknown) => {
      dockerError.value = errorMessage(err);
    })
    .finally(() => {
      dockerLoading.value = false;
      inflight = null;
    });
  inflight = p;
  return p;
}

export async function loadDetail(id: string): Promise<void> {
  const cur = containerDetail.value?.id === id ? containerDetail.value : null;
  containerDetail.value = { id, data: cur?.data ?? null, error: null, gone: false };
  try {
    const data = await api<DockerContainerDetail>('GET', `/api/docker/containers/${encodeURIComponent(id)}`);
    if (selectedContainer.value === id) containerDetail.value = { id, data, error: null, gone: false };
  } catch (err) {
    if (selectedContainer.value !== id) return;
    const gone = err instanceof ApiRequestError && err.code === 'CONTAINER_NOT_FOUND';
    containerDetail.value = { id, data: cur?.data ?? null, error: gone ? null : errorMessage(err), gone };
  }
}

export function openContainer(id: string): void {
  selectedContainer.value = id;
  containerDetail.value = null;
  void loadDetail(id);
}

export function closeContainer(): void {
  selectedContainer.value = null;
  containerDetail.value = null;
}

/** Zastavení s potvrzením (docker stop: SIGTERM, po 10 s SIGKILL). */
export async function stopContainer(
  c: Pick<DockerContainer, 'id' | 'name' | 'image'> & { autoRemove?: boolean; compose?: { project: string } | null; devcontainer?: string | null },
): Promise<void> {
  const ok = await confirmDialog({
    title: `Zastavit kontejner ${c.name}?`,
    message: (
      <>
        <p>
          Spustí se <code>docker stop {c.name}</code>: procesu v kontejneru se pošle SIGTERM a po 10 s SIGKILL. Image <code>{c.image}</code>.
        </p>
        {c.autoRemove && <p class="warn-text">Kontejner byl spuštěn s --rm – po zastavení ho Docker smaže.</p>}
        {c.devcontainer && <p class="warn-text">Je to Dev Container – připojený VS Code (nebo jiný editor) se odpojí.</p>}
        {c.compose && (
          <p class="muted small">
            Patří do compose projektu <b>{c.compose.project}</b>; ostatní služby poběží dál. Znovu ho spustíš např. <code>docker start {c.name}</code>.
          </p>
        )}
      </>
    ),
    confirmLabel: 'Zastavit',
    danger: true,
  });
  if (!ok) return;
  stopping.value = { ...stopping.value, [c.id]: true };
  try {
    await api('POST', `/api/docker/containers/${encodeURIComponent(c.id)}/stop`, { confirm: true });
    notify('info', `Kontejner ${c.name} zastaven.`, 4000);
  } catch (err) {
    notifyError(`Zastavení ${c.name}`, err);
  } finally {
    stopping.value = { ...stopping.value, [c.id]: false };
    await refreshDocker(true);
    if (selectedContainer.value === c.id) await loadDetail(c.id);
  }
}

/* ---------------- polling, jen když je panel vidět ---------------- */

let timer: number | null = null;
const visible = signal(document.visibilityState === 'visible');
document.addEventListener('visibilitychange', () => (visible.value = document.visibilityState === 'visible'));

// computed – změny layoutu (např. tažení splitteru) polling nerestartují
const panelShown = computed(() => layout.value.sidebarVisible && layout.value.activeView === 'docker' && visible.value);

effect(() => {
  const on = panelShown.value;
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  if (!on) return;
  void refreshDocker();
  timer = window.setInterval(() => {
    void refreshDocker();
    const sel = selectedContainer.peek();
    if (sel && !containerDetail.peek()?.gone) void loadDetail(sel);
  }, POLL_MS);
});
