import type { FastifyInstance } from 'fastify';
import { BootstrapRequest, WsTicketRequest } from '@wsls/shared';
import type { AppContext } from '../app.js';
import { ApiError } from '../errors.js';
import { SESSION_COOKIE_MAX_AGE_SEC, sessionCookie } from '../security/auth.js';
import { log } from '../log.js';

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/session', async (req) => ({ authenticated: !!req.sessionHash }));

  app.post('/api/auth/bootstrap', async (req, reply) => {
    const { token } = BootstrapRequest.parse(req.body);
    const res = await ctx.auth.consumeBootstrap(token);
    if (!res.ok) {
      if (res.reason === 'rate') throw new ApiError(429, 'RATE_LIMITED', 'Příliš mnoho pokusů, zkus to za minutu.');
      log.warn('auth', 'Neplatný nebo expirovaný přihlašovací token.');
      throw new ApiError(401, 'INVALID_TOKEN', 'Přihlašovací odkaz je neplatný nebo expirovaný. Vygeneruj nový: npm run token');
    }
    log.info('auth', 'Nová přihlášená relace prohlížeče.');
    reply.header('set-cookie', sessionCookie(ctx.cookie, res.sessionId, SESSION_COOKIE_MAX_AGE_SEC));
    return { authenticated: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.sessionHash) await ctx.auth.revokeSession(req.sessionHash);
    reply.header('set-cookie', sessionCookie(ctx.cookie, '', 0));
    return { authenticated: false };
  });

  app.post('/api/ws-ticket', async (req) => {
    const { target } = WsTicketRequest.parse(req.body);
    return { ticket: ctx.auth.createTicket(req.sessionHash!, target) };
  });
}
