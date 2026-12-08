import { useEffect, useState } from "preact/hooks";
import {
  Bot,
  CircleStop,
  ExternalLink,
  Octagon,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
  Unplug,
} from "lucide-preact";
import type { AgentProfileInfo, TerminalSessionInfo } from "@wsls/shared";
import {
  activeProject,
  activeProjectId,
  openSessionIds,
  projects,
  terminateTerminal,
} from "../../app/store";
import { Modal, confirmDialog } from "../../components/Dialog";
import { openFile } from "../editor/editor-store";
import { sessionStateLabel } from "../terminal/TerminalPanel";
import { openGitView, projectRepo } from "../git/git-store";
import {
  agentProfiles,
  ago,
  detachAgent,
  interruptAgent,
  interruptLabel,
  isAgentRunning,
  loadAgentProfiles,
  nowTick,
  openAgent,
  profileLabel,
  profilesError,
  profilesLoading,
  projectAgents,
  recentChanges,
  restartAgent,
  startAgent,
} from "./agents-store";

/** Postranní panel „AI agenti“: profily z konfigurace, relace agentů a změny v projektu (bez atribuce). */
export function AgentsView() {
  const project = activeProject.value;
  const [dialog, setDialog] = useState<{ profileId?: string } | null>(null);
  useEffect(() => {
    if (!agentProfiles.value) void loadAgentProfiles();
  }, []);
  if (!project)
    return <div class="placeholder small">Nejdřív vyber projekt.</div>;
  const profiles = agentProfiles.value;
  const agents = projectAgents.value;
  const running = agents.filter(isAgentRunning);

  return (
    <div class="agents-view">
      <div class="pane-header">
        <span>AI agenti</span>
        <div class="pane-actions">
          <button
            class="icon-btn"
            title="Znovu ověřit dostupnost CLI"
            onClick={() => void loadAgentProfiles(true)}
          >
            <RefreshCw size={14} class={profilesLoading.value ? "spin" : ""} />
          </button>
          <button
            class="icon-btn"
            title="Nový agent…"
            onClick={() => setDialog({})}
          >
            <Plus size={15} />
          </button>
        </div>
      </div>
      <div class="agents-scroll">
        <div class="section-title">Relace v projektu</div>
        {running.length > 1 && (
          <div class="git-banner warn small agents-note">
            <TriangleAlert size={13} /> {running.length} agenti sdílejí pracovní
            strom projektu – mohou si navzájem přepisovat změny.
          </div>
        )}
        {agents.length === 0 && (
          <div class="muted small agents-note">
            Žádný agent. Spusť ho níže nebo tlačítkem +.
          </div>
        )}
        {agents.map((s) => (
          <AgentItem key={s.id} s={s} />
        ))}

        <div class="section-title">Profily (config.json)</div>
        {profilesError.value && (
          <div class="field-error small agents-note">{profilesError.value}</div>
        )}
        {!profiles && !profilesError.value && (
          <div class="muted small agents-note">Ověřuji dostupnost CLI…</div>
        )}
        {profiles?.length === 0 && (
          <div class="muted small agents-note">
            V konfiguraci nejsou žádné profily (agentProfiles).
          </div>
        )}
        {profiles?.map((p) => (
          <ProfileItem
            key={p.id}
            p={p}
            onStart={() => setDialog({ profileId: p.id })}
          />
        ))}

        <ProjectChanges />
      </div>
      {dialog && (
        <NewAgentDialog
          initialProfile={dialog.profileId}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function ProfileItem({
  p,
  onStart,
}: {
  p: AgentProfileInfo;
  onStart: () => void;
}) {
  const a = p.availability;
  const cmd = [p.command, ...p.args].join(" ");
  return (
    <div class="run-item" data-profile={p.id}>
      <div class="run-main">
        <div class="run-name">
          {p.label}{" "}
          {a.state === "available" && (
            <span class="ok-text small">✓ {a.version ?? "dostupný"}</span>
          )}
          {a.state === "missing" && (
            <span class="muted small">✕ nenainstalováno</span>
          )}
          {a.state === "error" && <span class="error-text small">! chyba</span>}
        </div>
        <div class="run-sub mono" title={a.error ?? a.path ?? cmd}>
          {a.state === "error"
            ? a.error
            : a.state === "missing"
              ? `příkaz „${p.command}“ není v login shellu`
              : (a.path ?? cmd)}
        </div>
      </div>
      <div class="run-actions">
        <button
          class="icon-btn"
          title={
            a.state === "available"
              ? `Spustit ${p.label}…`
              : `${p.label} není dostupný`
          }
          disabled={a.state !== "available"}
          onClick={onStart}
        >
          <Play size={14} />
        </button>
      </div>
    </div>
  );
}

function AgentItem({ s }: { s: TerminalSessionInfo }) {
  const st = sessionStateLabel(s);
  const live = s.state === "attached" || s.state === "detached";
  const running = isAgentRunning(s);
  const open = openSessionIds.value.includes(s.id);
  const project = projects.value.find((p) => p.id === s.projectId);
  const now = nowTick.value;
  return (
    <div class="run-item agent-item" data-agent={s.id}>
      <span class={`state-dot ${st.cls}`} aria-hidden="true">
        {st.symbol}
      </span>
      <div
        class="run-main"
        onClick={() => live && openAgent(s)}
        style={{ cursor: live ? "pointer" : "default" }}
      >
        <div class="run-name">
          <Bot size={13} /> {s.name}{" "}
          <span class="muted small">· {profileLabel(s.profileId)}</span>
        </div>
        <div class="run-sub" title={project?.root}>
          {st.text} · aktivita {ago(s.lastActivityAt, now)}
          {s.clients > 0 && ` · oken: ${s.clients}`}
        </div>
        <div class="run-sub mono">{project?.root ?? s.projectId}</div>
        <div class="agent-actions" onClick={(e) => e.stopPropagation()}>
          {live && (
            <button
              class="btn btn-small"
              title="Otevřít terminál agenta"
              onClick={() => openAgent(s)}
            >
              <ExternalLink size={12} /> Otevřít
            </button>
          )}
          {running && (
            <button
              class="btn btn-small"
              title={`Přerušit – odeslat ${interruptLabel(s.profileId)} (CLI běží dál)`}
              onClick={() => void interruptAgent(s)}
            >
              <Octagon size={12} /> Přerušit
            </button>
          )}
          {open && live && (
            <button
              class="btn btn-small"
              title="Odpojit toto okno (agent běží dál)"
              onClick={() => detachAgent(s)}
            >
              <Unplug size={12} /> Odpojit
            </button>
          )}
          {live && s.processExited && (
            <button
              class="btn btn-small"
              title="Spustit znovu ve stejné relaci"
              onClick={() => void restartAgent(s)}
            >
              <RotateCcw size={12} /> Znovu
            </button>
          )}
          <button
            class="btn btn-small danger"
            title={live ? "Ukončit agenta…" : "Odebrat ze seznamu"}
            onClick={async () => {
              const ok =
                !live ||
                (await confirmDialog({
                  title: "Ukončit agenta?",
                  message: (
                    <>
                      Relace <b>{s.name}</b> se ukončí včetně CLI a všech
                      procesů, které spustilo. Rozpracovaná odpověď se ztratí.
                      Změny už zapsané na disk zůstanou.
                    </>
                  ),
                  confirmLabel: "Ukončit",
                  danger: true,
                }));
              if (ok) await terminateTerminal(s.id);
            }}
          >
            <CircleStop size={12} /> {live ? "Ukončit" : "Odebrat"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Skutečné změny v projektu: Git status a nedávné události watcheru. Bez přiřazení konkrétnímu agentovi. */
function ProjectChanges() {
  const pid = activeProjectId.value;
  const repo = projectRepo.value;
  const recent = pid ? (recentChanges.value[pid] ?? []) : [];
  const now = nowTick.value;
  const gitCount = repo
    ? new Set(
        [
          ...repo.staged,
          ...repo.unstaged,
          ...repo.untracked,
          ...repo.conflicted,
        ].map((c) => c.path),
      ).size
    : 0;
  return (
    <>
      <div class="section-title">Změny v projektu</div>
      <div class="muted small agents-note">
        Změny se agentům nepřiřazují – IDE nemá spolehlivý údaj, kdo soubor
        změnil.
      </div>
      {repo && (
        <button class="link-btn small agents-note" onClick={openGitView}>
          Git:{" "}
          {gitCount === 0
            ? "žádné necommitnuté změny"
            : `${gitCount} změněných souborů`}{" "}
          → panel Git
        </button>
      )}
      {recent.length === 0 ? (
        <div class="muted small agents-note">
          Od otevření okna se v projektu nic nezměnilo.
        </div>
      ) : (
        recent.slice(0, 15).map((r) => (
          <div
            key={r.path}
            class="git-row"
            title={`${r.path} – ${r.kind === "unlink" ? "smazáno" : r.kind === "add" ? "vytvořeno" : "změněno"} ${ago(r.at, now)}`}
            onClick={() =>
              r.kind !== "unlink" && pid && void openFile(pid, r.path)
            }
          >
            <span class={`git-name${r.kind === "unlink" ? " deleted" : ""}`}>
              {r.path}
            </span>
            <span class="muted small git-dir" style={{ textAlign: "right" }}>
              {ago(r.at, now)}
            </span>
          </div>
        ))
      )}
    </>
  );
}

function NewAgentDialog({
  initialProfile,
  onClose,
}: {
  initialProfile?: string;
  onClose: () => void;
}) {
  const profiles = agentProfiles.value ?? [];
  const available = profiles.filter(
    (p) => p.availability.state === "available",
  );
  const [profileId, setProfileId] = useState(
    initialProfile ?? available[0]?.id ?? "",
  );
  const [projectId, setProjectId] = useState(activeProjectId.value ?? "");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const profile = profiles.find((p) => p.id === profileId);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!profileId || !projectId) return;
    setBusy(true);
    const s = await startAgent(projectId, profileId, name.trim() || undefined);
    setBusy(false);
    if (s) onClose();
  };
  return (
    <Modal title="Nový agent" onClose={onClose}>
      <form onSubmit={submit} class="config-form">
        <div class="modal-body">
          <label class="form-field">
            <span>Profil</span>
            <select
              class="input"
              value={profileId}
              onChange={(e) =>
                setProfileId((e.target as HTMLSelectElement).value)
              }
            >
              {profiles.map((p) => (
                <option
                  key={p.id}
                  value={p.id}
                  disabled={p.availability.state !== "available"}
                >
                  {p.label}
                  {p.availability.state === "available"
                    ? ` (${p.availability.version ?? "dostupný"})`
                    : " – nedostupný"}
                </option>
              ))}
            </select>
          </label>
          <label class="form-field">
            <span>Projekt (pracovní adresář)</span>
            <select
              class="input"
              value={projectId}
              onChange={(e) =>
                setProjectId((e.target as HTMLSelectElement).value)
              }
            >
              {projects.value
                .filter((p) => p.available)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} – {p.root}
                  </option>
                ))}
            </select>
          </label>
          <label class="form-field">
            <span>Název relace</span>
            <input
              class="input"
              value={name}
              maxLength={60}
              placeholder={profile?.label ?? ""}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
            />
          </label>
          {profile && (
            <small class="muted">
              Spustí se{" "}
              <span class="mono">
                {[profile.command, ...profile.args].join(" ")}
              </span>{" "}
              v login shellu, v kořeni projektu, s tvým přihlášením a nastavením
              CLI. Potvrzování akcí a sandbox řeší samo CLI – IDE je nijak
              neobchází.
            </small>
          )}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={onClose}>
            Zrušit
          </button>
          <button
            type="submit"
            class="btn btn-primary"
            disabled={busy || !profileId || !projectId}
          >
            {busy ? "Spouštím…" : "Spustit"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
