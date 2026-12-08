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
  z.object({ type: z.literal('ack'), bytes: z.number().int().min(0).max(1024 * 1024 * 1024) }),
  z.object({ type: z.literal('takeover') }),
  z.object({ type: z.literal('detach') }),
]);
export type TerminalClientMessage = z.infer<typeof TerminalClientMessage>;

/* ---------- WS /ws/terminal/:id – server → klient (textové rámce; výstup PTY jde binárně) ---------- */
export type TerminalRole = 'writer' | 'observer';
export type TerminalServerMessage =
  | { type: 'status'; state: 'attached'; role: TerminalRole }
  | { type: 'exit'; code: number | null }
  | { type: 'error'; code: string; message: string };

/* ---------- WS /ws/events ---------- */
export const EventsClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), projectId: z.string().min(1).max(64) }),
  z.object({ type: z.literal('unsubscribe'), projectId: z.string().min(1).max(64) }),
]);
export type EventsClientMessage = z.infer<typeof EventsClientMessage>;

/* ---------- REST payloady ---------- */
export const BootstrapRequest = z.object({ token: z.string().min(16).max(256) });

export const WsTicketRequest = z.object({
  target: z.union([
    z.literal('events'),
    z.string().regex(/^terminal:[a-z0-9]{6,32}$/),
  ]),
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
