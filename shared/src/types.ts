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

/* ---------- soubory ---------- */

export type EntryType = 'file' | 'dir' | 'symlink' | 'other';

export interface TreeEntry {
  name: string;
  /** relativní cesta od kořene projektu (POSIX) */
  path: string;
  type: EntryType;
  /** u symlinku typ cíle, pokud leží uvnitř projektu; jinak null */
  targetType: 'file' | 'dir' | null;
  size: number;
  mtimeMs: number;
  /** šedě zobrazená položka (exclude vzory) – nesleduje se a nehledá se v ní */
  excluded: boolean;
}

export interface TreeListing {
  path: string;
  entries: TreeEntry[];
  truncated: boolean;
}

export type FileEol = 'LF' | 'CRLF';

export type FileContent =
  | { kind: 'text'; path: string; content: string; revision: string; size: number; mtimeMs: number; eol: FileEol; bom: boolean }
  | { kind: 'image'; path: string; revision: string; size: number; mtimeMs: number; mime: string }
  | { kind: 'binary'; path: string; revision: string; size: number; mtimeMs: number }
  | { kind: 'too-large'; path: string; size: number; mtimeMs: number; limit: number };

export interface WriteResult {
  path: string;
  revision: string;
  size: number;
  mtimeMs: number;
}

export interface EntryInfo {
  path: string;
  type: EntryType;
  /** u adresáře počet položek (rekurzivně, s limitem) */
  count: number | null;
  countTruncated: boolean;
}

export interface FileSearchResult {
  path: string;
  /** indexy znaků v `path`, které odpovídají dotazu (pro zvýraznění) */
  matches: number[];
}

export interface ProjectMeta {
  typescript: string | null;
  vite: string | null;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | null;
  watcher: { mode: 'native' | 'polling' | 'off'; warning: string | null };
}

export type FsChangeKind = 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';
export interface FsChange {
  path: string;
  kind: FsChangeKind;
}
