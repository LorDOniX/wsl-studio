import { z } from 'zod';

/* ---------- limity protokolu ---------- */
export const TERMINAL_LIMITS = {
  minCols: 1,
  maxCols: 500,
  minRows: 1,
  maxRows: 200,
  /** max. velikost jedné vstupní zprávy (znaky); větší vložení klient rozdělí */
  maxInputChars: 64 * 1024,
  /** max. velikost příchozího WS rámce v bajtech */
  maxClientFrameBytes: 128 * 1024,
} as const;

export const FLOW_CONTROL = {
  /** klient posílá ACK po zpracování alespoň tolika bajtů */
  ackEveryBytes: 64 * 1024,
  /** server pozastaví PTY nad touto hranicí nepotvrzených bajtů */
  highWaterBytes: 2 * 1024 * 1024,
  /** a obnoví pod touto hranicí */
  lowWaterBytes: 512 * 1024,
} as const;

const cols = z.number().int().min(TERMINAL_LIMITS.minCols).max(TERMINAL_LIMITS.maxCols);
const rows = z.number().int().min(TERMINAL_LIMITS.minRows).max(TERMINAL_LIMITS.maxRows);

/* ---------- WS /ws/terminal/:id – klient → server ---------- */
export const TerminalClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input'), data: z.string().max(TERMINAL_LIMITS.maxInputChars) }),
  z.object({ type: z.literal('resize'), cols, rows }),
  z.object({
    type: z.literal('ack'),
    bytes: z
      .number()
      .int()
      .min(0)
      .max(1024 * 1024 * 1024),
  }),
  z.object({ type: z.literal('takeover') }),
  z.object({ type: z.literal('detach') }),
]);
export type TerminalClientMessage = z.infer<typeof TerminalClientMessage>;

/* ---------- WS /ws/terminal/:id – server → klient (textové rámce; výstup PTY jde binárně) ---------- */
export type TerminalRole = 'writer' | 'observer';
export type TerminalServerMessage =
  { type: 'status'; state: 'attached'; role: TerminalRole } | { type: 'exit'; code: number | null } | { type: 'error'; code: string; message: string };

/* ---------- WS /ws/events ---------- */
export const EventsClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), projectId: z.string().min(1).max(64) }),
  z.object({ type: z.literal('unsubscribe'), projectId: z.string().min(1).max(64) }),
]);
export type EventsClientMessage = z.infer<typeof EventsClientMessage>;

/* ---------- REST payloady ---------- */
export const BootstrapRequest = z.object({ token: z.string().min(16).max(256) });

export const WsTicketRequest = z.object({
  target: z.union([z.literal('events'), z.string().regex(/^terminal:[a-z0-9]{6,32}$/)]),
});

export const AddProjectRequest = z.object({
  rootIndex: z.number().int().min(0).max(100),
  path: z.string().max(4096),
  name: z.string().trim().min(1).max(100).optional(),
});

export const PatchProjectRequest = z.object({
  name: z.string().trim().min(1).max(100),
});

export const CreateTerminalRequest = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  /** relativní cesta adresáře v projektu (výchozí kořen) */
  cwd: z.string().max(4096).optional(),
  cols: cols.optional(),
  rows: rows.optional(),
  /** text vepsaný do příkazového řádku (uživatel ho sám potvrdí Enterem) */
  prefill: z.lazy(() => TerminalPrefill).optional(),
});

export const PatchTerminalRequest = z.object({
  name: z.string().trim().min(1).max(60),
});

export const ConfirmRequest = z.object({ confirm: z.literal(true) });

export const TerminalAttachQuery = z.object({
  ticket: z.string().min(16).max(128),
  cols: z.coerce.number().pipe(cols).optional(),
  rows: z.coerce.number().pipe(rows).optional(),
});

/* ---------- soubory ---------- */
const relPath = z.string().max(4096);

export const WriteFileRequest = z.object({
  path: relPath.min(1),
  content: z.string(),
  /** revize, ze které buffer vychází; null = soubor nesmí existovat (vytvoření) */
  expectedRevision: z.string().min(1).max(64).nullable(),
  bom: z.boolean().optional(),
});

export const CreateEntryRequest = z.object({
  path: relPath.min(1),
  kind: z.enum(['file', 'dir']),
});

export const RenameEntryRequest = z.object({
  from: relPath.min(1),
  to: relPath.min(1),
});

export const DeleteEntryRequest = z.object({
  path: relPath.min(1),
  confirm: z.literal(true),
});

/* ---------------- Run manager ---------------- */

const SCRIPT_RE = /^[^\0\n\r]{1,200}$/;
/** Argumenty skriptu – bez řídicích znaků; předávají se přímo (bez shellu) za `--`. */
const RunArg = z
  .string()
  .min(1)
  .max(500)
  .regex(/^[^\0\n\r]+$/);
const Port = z.number().int().min(1024).max(65535);
const PreviewPath = z
  .string()
  .max(500)
  .regex(/^\/[^\s#]*$/, 'Cesta musí začínat „/“ a nesmí obsahovat mezery ani „#“.');

export const RUN_DEFAULTS = { readyTimeoutMs: 60_000, previewPath: '/' } as const;

export const CreateRunConfigRequest = z.object({
  name: z.string().trim().min(1).max(100),
  script: z.string().regex(SCRIPT_RE),
  args: z.array(RunArg).max(30).default([]),
  previewPort: Port.nullable().default(null),
  previewPath: PreviewPath.default('/'),
  readyTimeoutMs: z.number().int().min(1000).max(600_000).default(RUN_DEFAULTS.readyTimeoutMs),
});
export type CreateRunConfigRequest = z.infer<typeof CreateRunConfigRequest>;

export const PatchRunConfigRequest = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  script: z.string().regex(SCRIPT_RE).optional(),
  args: z.array(RunArg).max(30).optional(),
  previewPort: Port.nullable().optional(),
  previewPath: PreviewPath.optional(),
  readyTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
});

/** Spuštění: buď existující konfigurace, nebo skript (konfigurace se vytvoří). */
export const StartRunRequest = z
  .object({
    configId: z.string().min(1).max(64).optional(),
    script: z.string().regex(SCRIPT_RE).optional(),
    /** spustit, i když je previewPort obsazený jiným procesem */
    ignorePortInUse: z.boolean().default(false),
    /** běží-li už instance této konfigurace, nejdřív ji zastavit */
    restart: z.boolean().default(false),
  })
  .refine((v) => !!v.configId !== !!v.script, 'Zadej configId nebo script.');

export const PreviewCheckQuery = z.object({
  port: z.coerce.number().int().min(1024).max(65535),
  path: PreviewPath.default('/'),
});

/* ---------------- Bridge náhledu (postMessage) ---------------- */

/** Zprávy aplikace v náhledu → IDE. IDE je přijímá jen z přesného originu náhledu a z jeho okna. */
export const BridgeMessage = z.discriminatedUnion('type', [
  z.object({
    source: z.literal('wsl-studio-bridge'),
    v: z.literal(1),
    type: z.literal('hello'),
    capabilities: z.array(z.enum(['stats', 'camera'])).max(10),
    app: z.string().max(100).optional(),
  }),
  z.object({
    source: z.literal('wsl-studio-bridge'),
    v: z.literal(1),
    type: z.literal('stats'),
    /** chybí, pokud aplikace snímky nehlásí (bridge.frame()) – pak se FPS nezobrazuje */
    fps: z.number().finite().min(0).max(1000).optional(),
    frameMs: z.number().finite().min(0).max(10_000).optional(),
    triangles: z.number().int().min(0).max(1e10).optional(),
    drawCalls: z.number().int().min(0).max(1e7).optional(),
    geometries: z.number().int().min(0).max(1e7).optional(),
    textures: z.number().int().min(0).max(1e7).optional(),
  }),
]);
export type BridgeMessage = z.infer<typeof BridgeMessage>;
export type CameraAction = 'reset' | 'fit' | 'top' | 'front';

/* ---------- Git ---------- */

/** Text, který se jen vepíše do nového terminálu (bez Enter) – např. `git push` k ručnímu přihlášení. */
export const TerminalPrefill = z
  .string()
  .min(1)
  .max(300)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), 'Text nesmí obsahovat řídicí znaky.')
  .refine((s) => !s.startsWith('-'), 'Text nesmí začínat pomlčkou.');

const gitPath = z.string().min(1).max(4096);
export const GIT_MAX_PATHS = 10_000;

export const GitPathsRequest = z.object({
  paths: z.array(gitPath).min(1).max(GIT_MAX_PATHS),
});
export type GitPathsRequest = z.infer<typeof GitPathsRequest>;

export const GitDiffQuery = z.object({
  path: gitPath,
  mode: z.enum(['staged', 'unstaged', 'untracked', 'conflict']),
});

export const GIT_MAX_MESSAGE = 64 * 1024;
export const GitCommitRequest = z.object({
  message: z
    .string()
    .max(GIT_MAX_MESSAGE)
    .refine((m) => m.trim().length > 0, 'Zpráva commitu nesmí být prázdná.')
    .refine((m) => !m.includes('\0'), 'Zpráva nesmí obsahovat znak NUL.'),
});

export const GitPushRequest = z.object({
  /** nastavit upstream (`push -u <remote> <větev>`) – jen po potvrzení uživatelem */
  setUpstream: z.boolean().default(false),
});

/** Název větve: základní kontrola na klientu i serveru, úplnou dělá `git check-ref-format --branch`. */
export const GitBranchName = z
  .string()
  .min(1)
  .max(250)
  .refine((s) => !s.startsWith('-'), 'Název větve nesmí začínat pomlčkou.')
  .refine((s) => !/[\u0000- \u007f~^:?*[\\]/.test(s), 'Název větve obsahuje nepovolený znak.');

/** Zahodit změny: sledované soubory se vrátí podle indexu, nesledované jdou do koše IDE. */
export const GitDiscardRequest = z.object({
  paths: z.array(z.string().min(1).max(4096)).min(1).max(10_000),
  confirm: z.literal(true),
});

export const GitStashPushRequest = z.object({
  message: z
    .string()
    .max(500)
    .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), 'Zpráva nesmí obsahovat řídicí znaky.')
    .optional(),
  includeUntracked: z.boolean().default(false),
});

export const GitStashRef = z.object({
  index: z.number().int().min(0).max(9999),
  hash: z.string().regex(/^[0-9a-f]{40,64}$/),
});

export const GitStashApplyRequest = GitStashRef.extend({ pop: z.boolean().default(false) });
export const GitStashDropRequest = GitStashRef.extend({ confirm: z.literal(true) });

export const GitResetUpstreamRequest = z.object({
  confirm: z.literal(true),
  /** stav z náhledu – pokud se mezitím změnil, reset se odmítne */
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  upstreamHash: z.string().regex(/^[0-9a-f]{40,64}$/),
  /** necommitnuté změny sledovaných souborů nejdřív uložit do stash */
  backup: z.boolean().default(true),
  /** nesledované soubory projektu přesunout do koše IDE */
  removeUntracked: z.boolean().default(false),
});

export const GitSwitchRequest = z.object({
  branch: GitBranchName,
  create: z.boolean().default(false),
});

/* ---------- AI agenti ---------- */

export const AgentProfileId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

export const StartAgentRequest = z.object({
  profileId: AgentProfileId,
  name: z.string().trim().min(1).max(60).optional(),
});
export type StartAgentRequest = z.infer<typeof StartAgentRequest>;

/** Klávesy povolené pro „přerušit“ (tmux send-keys, ne doslovný text). */
export const AgentInterruptKey = z.string().regex(/^(Escape|Enter|Tab|C-[a-z]|F([1-9]|1[0-2]))$/);

/* ---------- hledání v obsahu a tsc ---------- */

const noControl = (s: string) => !/[\u0000-\u001f\u007f]/.test(s);
const flag = z
  .enum(['0', '1', 'true', 'false'])
  .optional()
  .transform((v) => v === '1' || v === 'true');

/** Seznam globů oddělených čárkou (include/exclude), jako v rg / .gitignore. */
const GlobList = z
  .string()
  .max(1000)
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string().max(200).refine(noControl, 'Glob obsahuje řídicí znak.')).max(20));

export const ContentSearchQuery = z.object({
  q: z.string().min(1).max(500).refine(noControl, 'Hledaný text nesmí obsahovat konce řádků ani řídicí znaky.'),
  regex: flag,
  case: flag,
  word: flag,
  include: GlobList,
  exclude: GlobList,
});
export type ContentSearchQuery = z.infer<typeof ContentSearchQuery>;

/** Nahrazení v souborech z výsledku hledání (POST, JSON). */
export const ContentReplaceRequest = z.object({
  q: z.string().min(1).max(500).refine(noControl, 'Hledaný text nesmí obsahovat konce řádků ani řídicí znaky.'),
  regex: z.boolean().default(false),
  case: z.boolean().default(false),
  word: z.boolean().default(false),
  replacement: z
    .string()
    .max(2000)
    .refine((s) => !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(s), 'Náhrada nesmí obsahovat konce řádků ani řídicí znaky.'),
  /** soubory z výsledku hledání; `expected` = počet shod podle rg, `capped` = rg skončil na limitu shod v souboru */
  files: z
    .array(z.object({ path: z.string().min(1).max(4096), expected: z.number().int().min(1).max(100_000), capped: z.boolean().default(false) }))
    .min(1)
    .max(1000),
  confirm: z.literal(true),
});
export type ContentReplaceRequest = z.infer<typeof ContentReplaceRequest>;

/** Relativní cesta k tsconfigu v projektu (bez `..`, jen .json). */
export const TscConfigPath = z
  .string()
  .max(300)
  .regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[\w.@+\-/ ]+\.json$/, 'Neplatná cesta k tsconfigu.');

export const TscStartRequest = z.object({
  configs: z.array(TscConfigPath).min(1).max(20).optional(),
  mode: z.enum(['project', 'build']).optional(),
});

/** ID nebo název kontejneru (jako je přijímá docker; nesmí začínat pomlčkou). */
export const DockerContainerRef = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, 'Neplatné ID kontejneru.');
export const DockerStopRequest = z.object({ confirm: z.literal(true) });
