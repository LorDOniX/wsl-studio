import type { TerminalSessionInfo, HealthInfo, FsChange, RunInfo, RunConfig, OutputEntry, TscRun, BackendLogEntry } from './types.js';

/** Události posílané serverem přes /ws/events. Každá má rostoucí `seq`. */
export type ServerEvent =
  | { type: 'hello'; seq: number }
  | { type: 'session'; seq: number; session: TerminalSessionInfo }
  | { type: 'session-removed'; seq: number; sessionId: string; projectId: string }
  | { type: 'projects-changed'; seq: number }
  | { type: 'health'; seq: number; health: HealthInfo }
  | { type: 'fs'; seq: number; projectId: string; changes: FsChange[] }
  | { type: 'fs-resync'; seq: number; projectId: string }
  | { type: 'watch-status'; seq: number; projectId: string; mode: 'native' | 'polling' | 'off'; warning: string | null }
  /** Odběr projektu je aktivní (watcher dokončil počáteční průchod) – klient si dorovná stav, změny z mezidobí by jinak chyběly. */
  | { type: 'subscribed'; seq: number; projectId: string; watching: boolean }
  | { type: 'run'; seq: number; run: RunInfo }
  | { type: 'run-removed'; seq: number; runId: string; projectId: string }
  | { type: 'run-configs'; seq: number; projectId: string; configs: RunConfig[] }
  | { type: 'output'; seq: number; entry: OutputEntry }
  /** Změna v repozitáři (index, HEAD, refs) – jen signál, klient si stáhne status. */
  | { type: 'git-changed'; seq: number; projectId: string }
  /** Stav kontroly `tsc --noEmit` projektu (běží / výsledek). */
  | { type: 'tsc'; seq: number; projectId: string; run: TscRun }
  /** Záznam logu backendu (panel Výstup → Backend); jen varování a chyby, ostatní přes GET /api/system/logs. */
  | { type: 'backend-log'; seq: number; entry: BackendLogEntry };

export type ServerEventPayload = ServerEvent extends infer E ? (E extends { seq: number } ? Omit<E, 'seq'> : never) : never;
