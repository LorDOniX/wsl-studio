import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { TERMINAL_LIMITS, TerminalAttachQuery } from '@wsls/shared';
import type { OriginPolicy } from '../security/origin-policy.js';
import { parseCookies, type AuthService } from '../security/auth.js';
import { log } from '../log.js';

export interface UpgradeDeps {
  policy: OriginPolicy;
  auth: AuthService;
  cookieName: string;
  onTerminal(sessionId: string, ws: WebSocket, cols?: number, rows?: number): void;
  onEvents(ws: WebSocket): void;
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * Autorizace WebSocket handshaku PŘED upgradem:
 * Host allowlist → přesný Origin → Sec-Fetch-Site → session cookie → jednorázový ticket pro daný cíl.
 * Prohlížeč na WS neaplikuje CORS a cookie by poslal i z preview originu – proto ticket.
 */
export function attachUpgradeHandler(server: Server, deps: UpgradeDeps): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: TERMINAL_LIMITS.maxClientFrameBytes,
    perMessageDeflate: false,
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const host = req.headers.host;
    if (!deps.policy.isHostAllowed(host)) return reject(socket, 403, 'Forbidden');
    const origin = req.headers.origin;
    if (!deps.policy.isOriginAllowed(origin)) {
      log.warn('security', `WS odmítnut: nepovolený Origin ${String(origin)}`);
      return reject(socket, 403, 'Forbidden');
    }
    const site = req.headers['sec-fetch-site'];
    if (!deps.policy.isFetchSiteAllowed(typeof site === 'string' ? site : undefined)) {
      return reject(socket, 403, 'Forbidden');
    }
    const sessionHash = deps.auth.validateSession(parseCookies(req.headers.cookie)[deps.cookieName]);
    if (!sessionHash) return reject(socket, 401, 'Unauthorized');

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return reject(socket, 400, 'Bad Request');
    }
    const ticket = url.searchParams.get('ticket') ?? undefined;

    if (url.pathname === '/ws/events') {
      if (!deps.auth.consumeTicket(ticket, 'events', sessionHash)) return reject(socket, 401, 'Unauthorized');
      wss.handleUpgrade(req, socket, head, (ws) => deps.onEvents(ws));
      return;
    }

    const m = /^\/ws\/terminal\/([a-z0-9]{6,32})$/.exec(url.pathname);
    if (m) {
      const sessionId = m[1]!;
      const q = TerminalAttachQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!q.success) return reject(socket, 400, 'Bad Request');
      if (!deps.auth.consumeTicket(q.data.ticket, `terminal:${sessionId}`, sessionHash)) {
        return reject(socket, 401, 'Unauthorized');
      }
      wss.handleUpgrade(req, socket, head, (ws) => deps.onTerminal(sessionId, ws, q.data.cols, q.data.rows));
      return;
    }
    reject(socket, 404, 'Not Found');
  });
  return wss;
}
