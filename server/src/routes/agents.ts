import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { StartAgentRequest, TERMINAL_LIMITS } from '@wsls/shared';
import type { AppContext } from '../app.js';

const Id = z.string().regex(/^[a-z0-9]{6,32}$/);
const ProjectParams = z.object({ id: Id });
const SessionParams = z.object({ id: Id });
const ProfilesQuery = z.object({ refresh: z.enum(['0', '1']).optional() });
const StartBody = StartAgentRequest.extend({
  cols: z.number().int().min(TERMINAL_LIMITS.minCols).max(TERMINAL_LIMITS.maxCols).optional(),
  rows: z.number().int().min(TERMINAL_LIMITS.minRows).max(TERMINAL_LIMITS.maxRows).optional(),
});

/** AI agenti: jen profily z config.json, žádný obecný příkaz z API. */
export function registerAgentRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/agents/profiles', async (req) => {
    const q = ProfilesQuery.parse(req.query);
    return { profiles: await ctx.agents.listProfiles(q.refresh === '1') };
  });

  app.post('/api/projects/:id/agents', async (req, reply) => {
    const { id } = ProjectParams.parse(req.params);
    const body = StartBody.parse(req.body);
    const session = await ctx.agents.start(id, body.profileId, body.name, { cols: body.cols, rows: body.rows });
    return reply.status(201).send({ session });
  });

  app.post('/api/agents/:id/interrupt', async (req) => {
    const { id } = SessionParams.parse(req.params);
    return ctx.agents.interrupt(id);
  });

  app.post('/api/agents/:id/restart', async (req) => {
    const { id } = SessionParams.parse(req.params);
    return { session: await ctx.agents.restart(id) };
  });
}
