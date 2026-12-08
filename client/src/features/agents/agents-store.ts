import { computed, signal } from "@preact/signals";
import type { AgentProfileInfo, TerminalSessionInfo } from "@wsls/shared";
import { api, errorMessage } from "../../services/api";
import {
  activeProjectId,
  closeSessionView,
  notify,
  notifyError,
  onFsEvents,
  openSession,
  sessions,
  setLayout,
} from "../../app/store";

/* ---------------- profily ---------------- */

export const agentProfiles = signal<AgentProfileInfo[] | null>(null);
export const profilesError = signal<string | null>(null);
export const profilesLoading = signal(false);

export async function loadAgentProfiles(refresh = false): Promise<void> {
  profilesLoading.value = true;
  try {
    agentProfiles.value = (
      await api<{ profiles: AgentProfileInfo[] }>(
        "GET",
        `/api/agents/profiles${refresh ? "?refresh=1" : ""}`,
      )
    ).profiles;
    profilesError.value = null;
  } catch (err) {
    profilesError.value = errorMessage(err);
  } finally {
    profilesLoading.value = false;
  }
}

export const profileLabel = (id: string | null) =>
  agentProfiles.value?.find((p) => p.id === id)?.label ?? id ?? "agent";

/** Popisek tlačítka „přerušit“ podle kláves profilu (Escape → Esc). */
export function interruptLabel(profileId: string | null): string {
  const keys = agentProfiles.value?.find((p) => p.id === profileId)
    ?.interruptKeys ?? ["Escape"];
  return keys
    .map((k) =>
      k === "Escape"
        ? "Esc"
        : k.startsWith("C-")
          ? `Ctrl+${k.slice(2).toUpperCase()}`
          : k,
    )
    .join(" ");
}

/* ---------------- relace agentů ---------------- */

export const agentSessions = computed(() =>
  sessions.value.filter((s) => s.kind === "agent"),
);
export const projectAgents = computed(() =>
  agentSessions.value.filter((s) => s.projectId === activeProjectId.value),
);
export const isAgentRunning = (s: TerminalSessionInfo) =>
  (s.state === "attached" || s.state === "detached") && !s.processExited;

export function openAgent(s: TerminalSessionInfo): void {
  setLayout({ panelVisible: true, bottomTab: "terminal" });
  openSession(s.id);
}

export function detachAgent(s: TerminalSessionInfo): void {
  closeSessionView(s.id);
}

export async function startAgent(
  projectId: string,
  profileId: string,
  name?: string,
): Promise<TerminalSessionInfo | null> {
  try {
    const { session } = await api<{ session: TerminalSessionInfo }>(
      "POST",
      `/api/projects/${projectId}/agents`,
      {
        profileId,
        ...(name ? { name } : {}),
      },
    );
    if (!sessions.value.some((s) => s.id === session.id))
      sessions.value = [...sessions.value, session];
    if (projectId === activeProjectId.value) openAgent(session);
    return session;
  } catch (err) {
    notifyError("Spuštění agenta", err);
    void loadAgentProfiles();
    return null;
  }
}

export async function interruptAgent(s: TerminalSessionInfo): Promise<void> {
  try {
    await api("POST", `/api/agents/${s.id}/interrupt`, {});
    notify("info", `${s.name}: odesláno ${interruptLabel(s.profileId)}.`, 2500);
  } catch (err) {
    notifyError("Přerušení agenta", err);
  }
}

export async function restartAgent(s: TerminalSessionInfo): Promise<void> {
  try {
    await api("POST", `/api/agents/${s.id}/restart`, {});
    openAgent(s);
  } catch (err) {
    notifyError("Opětovné spuštění agenta", err);
  }
}

/* ---------------- změny v projektu (watcher, bez atribuce) ---------------- */

export interface RecentChange {
  path: string;
  kind: string;
  at: number;
}
const MAX_RECENT = 40;
export const recentChanges = signal<Record<string, RecentChange[]>>({});

onFsEvents({
  changes: (pid, changes) => {
    const now = Date.now();
    const files = changes.filter(
      (c) => c.kind === "add" || c.kind === "change" || c.kind === "unlink",
    );
    if (!files.length) return;
    const prev = (recentChanges.value[pid] ?? []).filter(
      (r) => !files.some((c) => c.path === r.path),
    );
    const next = [
      ...files.map((c) => ({ path: c.path, kind: c.kind, at: now })),
      ...prev,
    ].slice(0, MAX_RECENT);
    recentChanges.value = { ...recentChanges.value, [pid]: next };
  },
});

/* ---------------- relativní čas ---------------- */

export const nowTick = signal(Date.now());
setInterval(() => (nowTick.value = Date.now()), 10_000);

export function ago(iso: string | number | null, now: number): string {
  if (iso === null) return "neznámo";
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 10) return "právě teď";
  if (s < 60) return `před ${s} s`;
  if (s < 3600) return `před ${Math.round(s / 60)} min`;
  if (s < 86400) return `před ${Math.round(s / 3600)} h`;
  return new Date(t).toLocaleString("cs");
}
