import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';

export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/health', async (req) => {
    const force = (req.query as Record<string, string>).refresh === '1';
    return ctx.health.get(force);
  });
}
