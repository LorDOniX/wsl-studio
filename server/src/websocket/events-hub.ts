import type { WebSocket } from 'ws';
import { EventsClientMessage, type ServerEvent, type ServerEventPayload } from '@wsls/shared';

const MAX_WS_BUFFERED = 4 * 1024 * 1024;

interface EventsClient {
  ws: WebSocket;
  projects: Set<string>;
}

/**
 * /ws/events – jednosměrné události serveru. Každá zpráva má rostoucí `seq`;
 * při díře nebo reconnectu klient provede plný refetch (server historii nedrží).
 */
export class EventsHub {
  private clients = new Set<EventsClient>();
  private seq = 0;

  add(ws: WebSocket): void {
    const c: EventsClient = { ws, projects: new Set() };
    this.clients.add(c);
    this.sendTo(c, { type: 'hello', seq: ++this.seq });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(4400, 'binary not accepted');
      try {
        const res = EventsClientMessage.safeParse(JSON.parse(data.toString()));
        if (!res.success) return;
        if (res.data.type === 'subscribe') {
          if (c.projects.size < 20) c.projects.add(res.data.projectId);
        } else c.projects.delete(res.data.projectId);
      } catch {
        /* neplatný JSON ignorovat */
      }
    });
    const drop = () => this.clients.delete(c);
    ws.on('close', drop);
    ws.on('error', drop);
  }

  /** Odešle událost všem klientům (relace a stav backendu vidí všichni – kvůli značení cizích projektů). */
  broadcast(payload: ServerEventPayload): void {
    const event = { ...payload, seq: ++this.seq } as ServerEvent;
    for (const c of this.clients) this.sendTo(c, event);
  }

  closeAll(): void {
    for (const c of this.clients) c.ws.close(1001, 'server shutdown');
    this.clients.clear();
  }

  get size(): number {
    return this.clients.size;
  }

  private sendTo(c: EventsClient, event: ServerEvent): void {
    if (c.ws.readyState !== c.ws.OPEN) return;
    if (c.ws.bufferedAmount > MAX_WS_BUFFERED) {
      // Pomalý klient: odpojit, po reconnectu si udělá plný refetch.
      c.ws.close(4408, 'slow client');
      this.clients.delete(c);
      return;
    }
    c.ws.send(JSON.stringify(event));
  }
}
