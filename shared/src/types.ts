/** Projekt tak, jak ho vidí klient. `root` je jen zobrazovací údaj – server ho od klienta nikdy nepřijímá. */
export interface ProjectInfo {
  id: string;
  name: string;
  root: string;
  createdAt: string;
  lastOpenedAt: string | null;
  available: boolean;
}

export interface RootInfo {
  index: number;
  path: string;
  exists: boolean;
}

export interface BrowseEntry {
  name: string;
  path: string; // relativní k rootu
  hasPackageJson: boolean;
  isGitRepo: boolean;
  registeredProjectId: string | null;
}

export type SessionKind = 'shell' | 'run' | 'agent';
export type SessionState = 'attached' | 'detached' | 'exited' | 'unavailable';

export interface TerminalSessionInfo {
  id: string;
  projectId: string;
  name: string;
  kind: SessionKind;
  tmuxName: string;
  createdAt: string;
  lastActivityAt: string | null;
  state: SessionState;
  exitCode: number | null;
  clients: number;
}

export interface ToolStatus {
  available: boolean;
  version: string | null;
  error?: string;
}

export interface HealthInfo {
  ok: boolean;
  serverVersion: string;
  node: string;
  wslDistro: string | null;
  osName: string | null;
  tools: {
    tmux: ToolStatus;
    git: ToolStatus;
    rg: ToolStatus;
    nodePty: ToolStatus;
  };
  limits: {
    maxSessionsPerProject: number;
    maxSessionsTotal: number;
  };
}

export interface SessionStatusInfo {
  authenticated: boolean;
}
