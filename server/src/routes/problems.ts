import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TscStartRequest } from '@wsls/shared';
import type { AppContext } from '../app.js';

const ProjectParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });

/** Problémy: kontrola typů `tsc --noEmit` (jen na pokyn uživatele). */
export function registerProblemRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/projects/:id/problems/tsc', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return ctx.tsc.info(id);
  });

  app.post('/api/projects/:id/problems/tsc', async (req, reply) => {
    const { id } = ProjectParams.parse(req.params);
    const body = TscStartRequest.parse(req.body ?? {});
    return reply.status(202).send({ run: await ctx.tsc.start(id, body.configs, body.mode) });
  });

  app.post('/api/projects/:id/problems/tsc/cancel', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return { run: ctx.tsc.cancel(id) };
  });
}
