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
  /** profil agenta (jen kind 'agent') */
  profileId: string | null;
  /** proces v relaci skončil, relace zůstává s výstupem (run/agent mají remain-on-exit) */
  processExited: boolean;
  processExitCode: number | null;
  processExitSignal: string | null;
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

/** Shoda hledání v obsahu: náhled řádku (u dlouhých zkrácený) a rozsahy shod v náhledu. */
export interface ContentSearchMatch {
  /** číslo řádku (od 1) */
  line: number;
  /** sloupec první shody v celém řádku (od 1, UTF-16) – pro skok v editoru */
  col: number;
  /** délka první shody (UTF-16) – pro výběr v editoru */
  length: number;
  /** náhled řádku bez konce řádku; zkrácený kolem první shody */
  text: string;
  /** náhled začíná uprostřed řádku / končí před jeho koncem */
  cutStart: boolean;
  cutEnd: boolean;
  /** rozsahy shod v `text` [od, do) */
  ranges: [number, number][];
  /** počet shod v celém řádku (náhled jich u dlouhých řádků může ukázat méně) */
  count: number;
}

export interface ContentSearchFile {
  path: string;
  matches: ContentSearchMatch[];
}

export interface ContentSearchResponse {
  files: ContentSearchFile[];
  totalMatches: number;
  /** dosažen limit shod (1000) nebo objem výstupu */
  truncated: boolean;
  /** hledání nedoběhlo do 10 s – výsledky jsou neúplné */
  timedOut: boolean;
  elapsedMs: number;
}

export interface ContentReplaceFileResult {
  path: string;
  status: 'replaced' | 'skipped' | 'error';
  /** počet provedených náhrad (u replaced), jinak nalezených shod */
  count: number;
  reason: string | null;
}

export interface ContentReplaceResponse {
  results: ContentReplaceFileResult[];
  replacedFiles: number;
  replacedMatches: number;
}

/** Deklarace z node_modules a volby z tsconfigu pro IntelliSense Monaca (bez LSP). */
export interface ProjectTypings {
  /** použitý tsconfig (relativně k projektu), null = žádný */
  tsconfig: string | null;
  /** výsledné compilerOptions (včetně extends) ve tvaru tsconfigu; `baseUrl` relativně k projektu */
  compilerOptions: Record<string, unknown> | null;
  /** typescript = přes TypeScript projektu (s extends), raw = jen přečtený soubor (projekt nemá TypeScript) */
  optionsSource: 'typescript' | 'raw' | null;
  /** soubory s virtuální cestou v projektu (node_modules/<balíček>/…) */
  files: { path: string; content: string }[];
  packages: { name: string; version: string | null; files: number; bytes: number }[];
  skipped: { name: string; reason: string }[];
  truncated: boolean;
  totalBytes: number;
  elapsedMs: number;
}

/** Diagnostika z `tsc --noEmit`. */
export interface TscDiagnostic {
  /** cesta relativní k projektu; null = globální chyba (bez souboru) nebo soubor mimo projekt (viz `file`) */
  path: string | null;
  /** cesta tak, jak ji vypsal tsc (i mimo projekt) */
  file: string | null;
  line: number;
  col: number;
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

/** `project` = `tsc --noEmit -p` pro každý tsconfig; `build` = jako `tsc -b` (reference v pořadí závislostí), výstupy jen v paměti */
export type TscMode = 'project' | 'build';

export interface TscRun {
  mode: TscMode;
  /** použité tsconfigy (relativně k projektu) */
  configs: string[];
  startedAt: string;
  finishedAt: string | null;
  state: 'running' | 'ok' | 'errors' | 'failed' | 'cancelled';
  version: string | null;
  diagnostics: TscDiagnostic[];
  truncated: boolean;
  /** u failed: poslední řádky výstupu */
  message: string | null;
}

export interface TscInfo {
  /** verze TypeScriptu dostupná z projektu (node resolution), null = není */
  typescript: string | null;
  /** tsconfig*.json v kořeni projektu */
  configs: string[];
  /** tsconfigy z `configs`, které mají `references` (dá se na ně pustit build režim) */
  buildConfigs: string[];
  /** výchozí volba: tsconfig.json s referencemi → build režim, jinak tsc --noEmit -p */
  defaultMode: TscMode;
  defaultConfigs: string[];
  run: TscRun | null;
}

export interface BackendLogEntry {
  seq: number;
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  source: string;
  message: string;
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

/* ---------------- Run manager a náhled ---------------- */

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface ProjectScripts {
  /** false = projekt nemá package.json (nebo je neplatný) */
  hasPackageJson: boolean;
  /** chyba čtení/parsování package.json (zobrazit uživateli) */
  error: string | null;
  packageManager: PackageManager;
  /** podle čeho byl správce balíčků určen */
  packageManagerSource: 'lockfile' | 'packageManager-field' | 'default';
  scripts: { name: string; command: string }[];
}

export interface RunConfig {
  id: string;
  projectId: string;
  name: string;
  script: string;
  args: string[];
  /** port náhledu – zdroj pravdy pro preview (detekce z logu je jen nabídka) */
  previewPort: number | null;
  previewPath: string;
  readyTimeoutMs: number;
}

export type RunStateName = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface RunInfo {
  id: string;
  configId: string;
  projectId: string;
  /** terminálová relace (kind 'run') s živým logem */
  sessionId: string;
  name: string;
  /** skutečně spuštěný příkaz (pro zobrazení) */
  command: string[];
  state: RunStateName;
  /** služba na previewPort odpověděla na HTTP požadavek */
  ready: boolean;
  /** previewPort neodpověděl do readyTimeoutMs (varování, ne chyba) */
  readyTimedOut: boolean;
  previewPort: number | null;
  previewPath: string;
  /** URL nalezená ve výstupu procesu (např. Vite „Local: http://localhost:5173/“) */
  detectedUrl: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  startedAt: string;
  endedAt: string | null;
  /** jak skončil Stop: 'sigint' | 'sigterm' | 'sigkill' */
  stopMethod: 'sigint' | 'sigterm' | 'sigkill' | null;
}

export type OutputLevel = 'info' | 'warn' | 'error';
export interface OutputEntry {
  seq: number;
  ts: string;
  projectId: string;
  level: OutputLevel;
  source: 'run' | 'git' | 'agent' | 'tsc' | 'replace';
  message: string;
  runId?: string;
}

export interface PreviewCheck {
  /** cíl odpověděl */
  reachable: boolean;
  /** stránku lze vložit do iframe (X-Frame-Options / CSP frame-ancestors) */
  frameable: boolean;
  /** důvod, proč nelze vložit / není dostupná */
  reason: string | null;
  status: number | null;
}

/* ---------------- Git ---------------- */

/** Písmeno stavu souboru v dané sekci (staged: X, unstaged: Y, ? = nesledovaný, U = konflikt). */
export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?';

export interface GitChange {
  /** cesta relativní k projektu */
  path: string;
  /** původní cesta u přejmenování/kopie (relativní k projektu; null = není nebo leží mimo projekt) */
  origPath: string | null;
  status: GitFileStatus;
  /** u konfliktu kód XY z gitu (např. UU, AA, DU) */
  conflict?: string;
  submodule: boolean;
}

export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect';

export interface GitStatus {
  isRepo: true;
  /** null = odpojená HEAD (detached) */
  branch: string | null;
  /** krátký hash HEAD (null u repozitáře bez commitu) */
  head: string | null;
  /** repozitář zatím nemá žádný commit */
  initial: boolean;
  upstream: string | null;
  /** null = upstream neexistuje / git počty neposkytl */
  ahead: number | null;
  behind: number | null;
  operation: GitOperation | null;
  staged: GitChange[];
  unstaged: GitChange[];
  untracked: GitChange[];
  conflicted: GitChange[];
  /** změny repozitáře mimo adresář projektu (projekt je podadresář repozitáře) */
  outside: { staged: number; other: number };
  /** cesta projektu v repozitáři ('' = kořen repozitáře, jinak 'sub/dir/') */
  prefix: string;
  /** seznamy byly zkráceny (příliš mnoho změn) */
  truncated: boolean;
  /** 'normal' = nesledované adresáře jsou jedna položka (příliš mnoho nesledovaných souborů) */
  untrackedMode: 'all' | 'normal';
}

export type GitStatusResponse = GitStatus | { isRepo: false; reason: string | null };

export type GitDiffMode = 'staged' | 'unstaged' | 'untracked' | 'conflict';

export interface GitDiff {
  path: string;
  mode: GitDiffMode;
  originalLabel: string;
  modifiedLabel: string;
  /** null = strana neexistuje (nový / smazaný soubor) */
  original: string | null;
  modified: string | null;
  binary: boolean;
  tooLarge: boolean;
  submodule: boolean;
}

export interface GitBranches {
  current: string | null;
  local: { name: string; upstream: string | null }[];
  remote: string[];
  remotes: string[];
}

export interface GitOpResult {
  /** zkrácený výstup gitu (stdout + stderr, např. výstup hooků) */
  output: string;
  /** u commitu krátký hash */
  commit?: string;
  /** adresář koše IDE, kam se přesunuly nesledované soubory */
  trashDir?: string;
}

export interface GitStash {
  /** pořadí (stash@{index}) – mění se s každým push/pop, proto se ověřuje i `hash` */
  index: number;
  hash: string;
  message: string;
  date: string;
}

/** Náhled „Srovnat s remote“ (git reset --hard @{upstream}) – co se ztratí. */
export interface GitResetPreview {
  branch: string;
  upstream: string;
  head: string;
  upstreamHash: string;
  /** lokální commity, které upstream nemá (po resetu zůstanou jen v reflogu) */
  lost: { hash: string; subject: string }[];
  lostTotal: number;
  /** commity z upstreamu, které se tím přidají */
  behind: number;
  /** změněné sledované soubory (staged i unstaged) v projektu / mimo projekt */
  changed: string[];
  changedTotal: number;
  changedOutside: number;
  untracked: string[];
  untrackedTotal: number;
  operation: GitOperation | null;
  /** projekt je podadresář repozitáře – reset se týká celého repozitáře */
  prefix: string;
}

/* ---------------- Docker ---------------- */

export interface DockerPort {
  /** port na hostiteli (null = jen EXPOSE, nepublikovaný) */
  hostPort: number | null;
  hostIp: string | null;
  containerPort: number;
  protocol: string;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  /** running, paused, restarting… */
  state: string;
  /** text z `docker ps`, např. „Up 3 hours (healthy)“ */
  status: string;
  ports: DockerPort[];
  createdAt: string;
  compose: { project: string; service: string } | null;
}

export interface DockerOverview {
  /** ok = démon běží; missing = není CLI; down = démon neběží; permission = chybí práva k socketu; error = jiná chyba */
  state: 'ok' | 'missing' | 'down' | 'permission' | 'error';
  message: string | null;
  /** verze démona a platforma (např. „Docker Desktop 4.99.0“) */
  serverVersion: string | null;
  platform: string | null;
  context: string | null;
  containers: DockerContainer[];
  checkedAt: string;
}

export interface DockerContainerDetail {
  id: string;
  name: string;
  image: string;
  imageId: string;
  created: string;
  state: {
    status: string;
    running: boolean;
    paused: boolean;
    restarting: boolean;
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    health: string | null;
    restartCount: number;
  };
  /** příkaz (entrypoint + args) – prošlý redakcí tajemství */
  command: string;
  workingDir: string | null;
  user: string | null;
  restartPolicy: string | null;
  /** kontejner se po zastavení smaže (`--rm`) */
  autoRemove: boolean;
  ports: DockerPort[];
  networks: { name: string; ip: string | null }[];
  mounts: { type: string; source: string; destination: string; readOnly: boolean }[];
  /** jen názvy proměnných prostředí – hodnoty mohou obsahovat tajemství */
  envNames: string[];
  compose: { project: string; service: string; workingDir: string | null; configFiles: string[] } | null;
  /** kontejner vytvořený jako Dev Container (VS Code) */
  devcontainer: string | null;
  labels: number;
}

/* ---------------- AI agenti ---------------- */

export interface AgentProfileInfo {
  id: string;
  label: string;
  command: string;
  args: string[];
  /** klávesy pro „přerušit“ (tmux názvy, např. Escape) */
  interruptKeys: string[];
  availability: {
    state: 'available' | 'missing' | 'error' | 'unknown';
    /** první řádek výstupu `--version` */
    version: string | null;
    /** cesta nalezená přes `command -v` v login shellu */
    path: string | null;
    error: string | null;
    checkedAt: string | null;
  };
}
