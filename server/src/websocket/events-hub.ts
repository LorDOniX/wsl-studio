import type { WebSocket } from 'ws';
import { EventsClientMessage, type ServerEvent, type ServerEventPayload } from '@wsls/shared';

const MAX_WS_BUFFERED = 4 * 1024 * 1024;

interface EventsClient {
  ws: WebSocket;
  projects: Set<string>;
  /** sekvence je per klient – projektové události jiných projektů tak nedělají díry */
  seq: number;
}

/**
 * /ws/events – jednosměrné události serveru. Každá zpráva má rostoucí `seq`;
 * při díře nebo reconnectu klient provede plný refetch (server historii nedrží).
 */
export interface EventsHubHooks {
  /** Klient se přihlásil k odběru projektu (např. spustit watcher). `reply` posílá jen tomuto klientovi, dokud odběr trvá. */
  onSubscribe?(projectId: string, reply: (payload: ServerEventPayload) => void): void;
  onUnsubscribe?(projectId: string): void;
}

export class EventsHub {
  private clients = new Set<EventsClient>();

  constructor(private readonly hooks: EventsHubHooks = {}) {}

  add(ws: WebSocket): void {
    const c: EventsClient = { ws, projects: new Set(), seq: 0 };
    this.clients.add(c);
    this.sendTo(c, { type: 'hello' });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(4400, 'binary not accepted');
      try {
        const res = EventsClientMessage.safeParse(JSON.parse(data.toString()));
        if (!res.success) return;
        const pid = res.data.projectId;
        if (res.data.type === 'subscribe') {
          if (c.projects.size < 20 && !c.projects.has(pid)) {
            c.projects.add(pid);
            this.hooks.onSubscribe?.(pid, (payload) => {
              if (this.clients.has(c) && c.projects.has(pid)) this.sendTo(c, payload);
            });
          }
        } else if (c.projects.delete(pid)) this.hooks.onUnsubscribe?.(pid);
      } catch {
        /* neplatný JSON ignorovat */
      }
    });
    const drop = () => {
      if (!this.clients.delete(c)) return;
      for (const pid of c.projects) this.hooks.onUnsubscribe?.(pid);
      c.projects.clear();
    };
    ws.on('close', drop);
    ws.on('error', drop);
  }

  /** Odešle událost všem klientům (relace a stav backendu vidí všichni – kvůli značení cizích projektů). */
  broadcast(payload: ServerEventPayload): void {
    for (const c of this.clients) this.sendTo(c, payload);
  }

  /** Odešle událost jen klientům, kteří odebírají daný projekt. */
  broadcastProject(projectId: string, payload: ServerEventPayload): void {
    for (const c of this.clients) if (c.projects.has(projectId)) this.sendTo(c, payload);
  }

  closeAll(): void {
    for (const c of this.clients) c.ws.close(1001, 'server shutdown');
    this.clients.clear();
  }

  get size(): number {
    return this.clients.size;
  }

  private sendTo(c: EventsClient, payload: ServerEventPayload): void {
    if (c.ws.readyState !== c.ws.OPEN) return;
    if (c.ws.bufferedAmount > MAX_WS_BUFFERED) {
      // Pomalý klient: odpojit, po reconnectu si udělá plný refetch.
      c.ws.close(4408, 'slow client');
      return;
    }
    const event = { ...payload, seq: ++c.seq } as ServerEvent;
    c.ws.send(JSON.stringify(event));
  }
}
