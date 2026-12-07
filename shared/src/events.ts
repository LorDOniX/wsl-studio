import type { TerminalSessionInfo, HealthInfo } from './types.js';

/** Události posílané serverem přes /ws/events. Každá má rostoucí `seq`. */
export type ServerEvent =
  | { type: 'hello'; seq: number }
  | { type: 'session'; seq: number; session: TerminalSessionInfo }
  | { type: 'session-removed'; seq: number; sessionId: string; projectId: string }
  | { type: 'projects-changed'; seq: number }
  | { type: 'health'; seq: number; health: HealthInfo };

export type ServerEventPayload = ServerEvent extends infer E ? (E extends { seq: number } ? Omit<E, 'seq'> : never) : never;
