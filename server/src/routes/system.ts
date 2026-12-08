import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { recentLogs } from '../log.js';

export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/health', async (req) => {
    const force = (req.query as Record<string, string>).refresh === '1';
    return ctx.health.get(force);
  });

  /** Log backendu pro panel Výstup (posledních 2000 záznamů v paměti, redigované). */
  app.get('/api/system/logs', async () => ({ entries: recentLogs() }));
}
