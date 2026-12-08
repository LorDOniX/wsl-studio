import { spawn } from "node:child_process";
import type { AgentProfileInfo, TerminalSessionInfo } from "@wsls/shared";
import type { ConfigFile } from "../config.js";
import { ApiError } from "../errors.js";
import { log } from "../log.js";
import type { OutputLog } from "./output-log.js";
import type { ProjectService } from "./project-service.js";
import type { TerminalManager } from "./terminal-manager.js";
import { sanitizedEnv } from "./tmux.js";
import { loginShellCommand, posixShell } from "./scripts.js";

export type AgentProfile = ConfigFile["agentProfiles"][number];
type Availability = AgentProfileInfo["availability"];

const CHECK_TIMEOUT_MS = 10_000;
const CACHE_MS = 60_000;
const PATH_MARK = "__WSLS_AGENT_PATH__=";
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

/**
 * AI agenti = skutečná CLI (Claude Code, Codex…) v dedikovaných tmux relacích (kind 'agent').
 * IDE neemuluje jejich chat, nečte jejich výstup ani přihlašovací údaje a neodvozuje stavy
 * typu „přemýšlí“ – jen skutečné stavy relace a procesu. Profily jsou výhradně z config.json.
 */
export class AgentManager {
  private avail = new Map<string, Availability>();
  private checking = new Map<string, Promise<Availability>>();
  /** sessionId → poslední známý stav procesu (kvůli událostem do Výstupu) */
  private known = new Map<
    string,
    { projectId: string; name: string; exited: boolean }
  >();

  constructor(
    private readonly terminals: TerminalManager,
    private readonly projects: ProjectService,
    private readonly output: OutputLog,
    private readonly opts: { shell: string; profiles: AgentProfile[] },
  ) {}

  /** Volat po `terminals.init()` – stav existujících relací se převezme bez hlášení do Výstupu. */
  async init(): Promise<void> {
    for (const s of await this.terminals.list())
      if (s.kind === "agent") this.remember(s);
    this.terminals.on("session", (s: TerminalSessionInfo) => this.onSession(s));
    this.terminals.on(
      "removed",
      ({ sessionId, projectId }: { sessionId: string; projectId: string }) => {
        const k = this.known.get(sessionId);
        if (!k) return;
        this.known.delete(sessionId);
        this.output.add(
          projectId,
          "info",
          "agent",
          `Relace agenta „${k.name}“ byla ukončena.`,
        );
      },
    );
  }

  private remember(s: TerminalSessionInfo): void {
    this.known.set(s.id, {
      projectId: s.projectId,
      name: s.name,
      exited: s.processExited || s.state === "exited",
    });
  }

  private onSession(s: TerminalSessionInfo): void {
    if (s.kind !== "agent") return;
    const prev = this.known.get(s.id);
    const exited = s.processExited || s.state === "exited";
    this.remember(s);
    if (!prev || prev.exited === exited) return;
    if (exited) {
      const how = s.processExitSignal
        ? `signál ${s.processExitSignal}`
        : s.processExitCode !== null
          ? `kód ${s.processExitCode}`
          : "relace zmizela";
      const ok = s.processExitCode === 0 && !s.processExitSignal;
      this.output.add(
        s.projectId,
        ok ? "info" : "warn",
        "agent",
        `Agent „${s.name}“ skončil (${how}). Výstup zůstal v jeho terminálu.`,
      );
    }
  }

  /* ---------------- profily a dostupnost ---------------- */

  profile(id: string): AgentProfile {
    const p = this.opts.profiles.find((x) => x.id === id);
    if (!p)
      throw new ApiError(
        404,
        "AGENT_PROFILE_NOT_FOUND",
        `Profil agenta „${id}“ není v konfiguraci.`,
      );
    return p;
  }

  async listProfiles(refresh = false): Promise<AgentProfileInfo[]> {
    return Promise.all(
      this.opts.profiles.map(async (p) => ({
        id: p.id,
        label: p.label,
        command: p.command,
        args: p.args,
        interruptKeys: p.interruptKeys,
        availability: await this.availability(p, refresh ? 0 : CACHE_MS),
      })),
    );
  }

  /** Dostupnost CLI v login shellu uživatele (stejné prostředí, v jakém agent poběží). */
  async availability(
    p: AgentProfile,
    maxAgeMs = CACHE_MS,
  ): Promise<Availability> {
    const cached = this.avail.get(p.id);
    if (
      cached?.checkedAt &&
      Date.now() - Date.parse(cached.checkedAt) < maxAgeMs
    )
      return cached;
    let running = this.checking.get(p.id);
    if (!running) {
      running = this.check(p).finally(() => this.checking.delete(p.id));
      this.checking.set(p.id, running);
    }
    const res = await running;
    this.avail.set(p.id, res);
    return res;
  }

  private check(p: AgentProfile): Promise<Availability> {
    // `command -v` v login shellu (nvm, ~/.local/bin…), pak `<cli> --version`. Data jen jako argumenty.
    const script = `p=$(command -v -- "$0") || exit 127; printf '%s%s\\n' '${PATH_MARK}' "$p"; exec "$0" "$@"`;
    const argv = [
      posixShell(this.opts.shell),
      "-lic",
      script,
      p.command,
      ...p.versionArgs,
    ];
    return new Promise((resolve) => {
      const checkedAt = () => new Date().toISOString();
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: process.env.HOME || "/",
        env: sanitizedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let out = "";
      let err = "";
      child.stdout!.on(
        "data",
        (d: Buffer) => (out = (out + d.toString("utf8")).slice(-16_000)),
      );
      child.stderr!.on(
        "data",
        (d: Buffer) => (err = (err + d.toString("utf8")).slice(-16_000)),
      );
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          /* už neběží */
        }
      }, CHECK_TIMEOUT_MS);
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({
          state: "error",
          version: null,
          path: null,
          error: `Shell nelze spustit: ${e.message}`,
          checkedAt: checkedAt(),
        });
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const lines = out.replace(ANSI_RE, "").split("\n");
        const markAt = lines.findIndex((l) => l.startsWith(PATH_MARK));
        const path =
          markAt >= 0
            ? lines[markAt]!.slice(PATH_MARK.length).trim() || null
            : null;
        if (signal === "SIGKILL") {
          return resolve({
            state: "error",
            version: null,
            path,
            error: "Kontrola verze nedoběhla do 10 s.",
            checkedAt: checkedAt(),
          });
        }
        if (code === 127 && markAt < 0) {
          return resolve({
            state: "missing",
            version: null,
            path: null,
            error: null,
            checkedAt: checkedAt(),
          });
        }
        const version =
          lines
            .slice(markAt + 1)
            .map((l) => l.trim())
            .find(Boolean)
            ?.slice(0, 120) ?? null;
        if (code !== 0) {
          const last = err
            .replace(ANSI_RE, "")
            .split("\n")
            .map((l) => l.trim())
            .filter(
              (l) =>
                l &&
                !/no job control|cannot set terminal process group/.test(l),
            )
            .at(-1);
          return resolve({
            state: "error",
            version,
            path,
            error: last?.slice(0, 300) ?? `kód ${code}`,
            checkedAt: checkedAt(),
          });
        }
        resolve({
          state: "available",
          version,
          path,
          error: null,
          checkedAt: checkedAt(),
        });
      });
    });
  }

  /* ---------------- relace ---------------- */

  async start(
    projectId: string,
    profileId: string,
    name?: string,
    size?: { cols?: number; rows?: number },
  ): Promise<TerminalSessionInfo> {
    const p = this.profile(profileId);
    const root = await this.projects.resolveRoot(projectId);
    // Nedostupný profil se před odmítnutím ověří znovu (mezitím mohl být nainstalován).
    let a = await this.availability(p);
    if (a.state !== "available") a = await this.availability(p, 0);
    if (a.state === "missing") {
      throw new ApiError(
        409,
        "AGENT_UNAVAILABLE",
        `${p.label} není nainstalován – příkaz „${p.command}“ nebyl v login shellu nalezen.`,
      );
    }
    if (a.state === "error")
      throw new ApiError(
        409,
        "AGENT_UNAVAILABLE",
        `${p.label} nejde spustit: ${a.error ?? "neznámá chyba"}`,
      );
    const existing = (await this.terminals.list(projectId)).filter(
      (s) => s.kind === "agent" && s.profileId === p.id,
    ).length;
    const sessionName =
      name ?? (existing ? `${p.label} ${existing + 1}` : p.label);
    const info = await this.terminals.createAgentSession(projectId, {
      name: sessionName,
      cwd: root,
      command: loginShellCommand(this.opts.shell, p.command, p.args),
      profileId: p.id,
      ...size,
    });
    this.remember(info);
    this.output.add(
      projectId,
      "info",
      "agent",
      `Spuštěn agent ${p.label} („${sessionName}“) v ${root}.`,
    );
    log.info("agent", `Agent ${p.id} spuštěn v relaci ${info.tmuxName}`);
    return info;
  }

  private agentSession(sessionId: string): TerminalSessionInfo {
    const s = this.terminals.get(sessionId);
    if (s.kind !== "agent")
      throw new ApiError(400, "NOT_AN_AGENT", "Relace nepatří agentovi.");
    if (s.state === "exited")
      throw new ApiError(
        410,
        "SESSION_EXITED",
        "Relace agenta již neexistuje.",
      );
    return s;
  }

  /** Znovu spustí CLI v relaci, jejíž proces skončil (stejný profil, kořen projektu). */
  async restart(sessionId: string): Promise<TerminalSessionInfo> {
    const s = this.agentSession(sessionId);
    if (!s.processExited)
      throw new ApiError(409, "PROCESS_RUNNING", "Agent pořád běží.");
    const p = this.profile(s.profileId ?? "");
    const root = await this.projects.resolveRoot(s.projectId);
    await this.terminals.respawnSession(
      sessionId,
      "agent",
      root,
      loginShellCommand(this.opts.shell, p.command, p.args),
    );
    const info = this.terminals.get(sessionId);
    this.remember(info);
    this.output.add(
      s.projectId,
      "info",
      "agent",
      `Agent „${s.name}“ znovu spuštěn.`,
    );
    return info;
  }

  /**
   * „Přerušit“ = klávesy z profilu (Claude Code i Codex: Esc přeruší rozpracovanou odpověď, CLI běží dál).
   * Nejde o pauzu procesu – ta se neimplementuje (SIGSTOP by zmrazil TUI bez záruk).
   */
  async interrupt(sessionId: string): Promise<{ keys: string[] }> {
    const s = this.agentSession(sessionId);
    if (s.processExited)
      throw new ApiError(
        409,
        "PROCESS_EXITED",
        "Agent už skončil – nic k přerušení.",
      );
    const keys = s.profileId
      ? this.profile(s.profileId).interruptKeys
      : ["Escape"];
    await this.terminals.sendKeys(sessionId, keys);
    return { keys };
  }
}
