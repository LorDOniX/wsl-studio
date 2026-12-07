import { signal } from '@preact/signals';
import type { ServerEvent } from '@wsls/shared';
import { ApiRequestError, wsTicket, wsUrl } from './api';
import { BACKOFF, backoffDelay } from './backoff';

export type EventsState = 'connecting' | 'connected' | 'reconnecting' | 'failed';

/**
 * Klient /ws/events. Při (re)connectu nebo díře v `seq` volá onResync –
 * aplikace pak znovu načte stav z REST API (server historii událostí nedrží).
 */
export class EventsClient {
  readonly state = signal<EventsState>('connecting');
  readonly attempt = signal(0);
  private ws: WebSocket | null = null;
  private lastSeq = 0;
  private timer: number | null = null;
  private disposed = false;
  private subscriptions = new Set<string>();

  constructor(
    private readonly onEvent: (e: ServerEvent) => void,
    private readonly onResync: () => void,
    private readonly onAuthLost: () => void,
  ) {}

  start(): void {
    void this.connect();
  }

  retry(): void {
    this.attempt.value = 0;
    if (this.timer) clearTimeout(this.timer);
    void this.connect();
  }

  subscribe(projectId: string): void {
    this.subscriptions.add(projectId);
    this.send({ type: 'subscribe', projectId });
  }

  unsubscribe(projectId: string): void {
    this.subscriptions.delete(projectId);
    this.send({ type: 'unsubscribe', projectId });
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close(1000);
  }

  private send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async connect(): Promise<void> {
    if (this.disposed) return;
    this.state.value = this.attempt.value === 0 ? 'connecting' : 'reconnecting';
    let ticket: string;
    try {
      ticket = await wsTicket('events');
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 401) {
        this.state.value = 'failed';
        this.onAuthLost();
        return;
      }
      this.scheduleReconnect();
      return;
    }
    const ws = new WebSocket(wsUrl(`/ws/events?ticket=${encodeURIComponent(ticket)}`));
    this.ws = ws;
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let e: ServerEvent;
      try {
        e = JSON.parse(ev.data) as ServerEvent;
      } catch {
        return;
      }
      if (e.type === 'hello') {
        this.lastSeq = e.seq;
        this.state.value = 'connected';
        this.attempt.value = 0;
        for (const p of this.subscriptions) this.send({ type: 'subscribe', projectId: p });
        this.onResync();
        return;
      }
      const gap = e.seq !== this.lastSeq + 1;
      this.lastSeq = e.seq;
      if (gap) this.onResync();
      else this.onEvent(e);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.disposed) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    if (this.attempt.value >= BACKOFF.maxAttempts) {
      this.state.value = 'failed';
      return;
    }
    this.state.value = 'reconnecting';
    const delay = backoffDelay(this.attempt.value);
    this.attempt.value++;
    this.timer = window.setTimeout(() => void this.connect(), delay);
  }
}
