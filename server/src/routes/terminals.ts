import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ConfirmRequest, CreateTerminalRequest, PatchTerminalRequest } from '@wsls/shared';
import type { AppContext } from '../app.js';

const ProjectParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const SessionParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const CaptureQuery = z.object({ lines: z.coerce.number().int().min(1).max(10000).default(2000) });

export function registerTerminalRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/terminals', async () => ({ sessions: await ctx.terminals.list() }));

  app.get('/api/projects/:id/terminals', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    ctx.projects.get(id);
    return { sessions: await ctx.terminals.list(id) };
  });

  app.post('/api/projects/:id/terminals', async (req, reply) => {
    const { id } = ProjectParams.parse(req.params);
    const body = CreateTerminalRequest.parse(req.body ?? {});
    const session = await ctx.terminals.createShell(id, body);
    return reply.status(201).send({ session });
  });

  app.patch('/api/terminals/:id', async (req) => {
    const { id } = SessionParams.parse(req.params);
    const { name } = PatchTerminalRequest.parse(req.body);
    return { session: await ctx.terminals.rename(id, name) };
  });

  /** Ukončení relace (kill-session). Vyžaduje explicitní potvrzení v těle požadavku. */
  app.delete('/api/terminals/:id', async (req) => {
    const { id } = SessionParams.parse(req.params);
    ConfirmRequest.parse(req.body);
    await ctx.terminals.terminate(id);
    return { ok: true };
  });

  /** Omezená historie relace z tmux (capture-pane). */
  app.get('/api/terminals/:id/history', async (req) => {
    const { id } = SessionParams.parse(req.params);
    const { lines } = CaptureQuery.parse(req.query);
    return { data: await ctx.terminals.capture(id, lines) };
  });
}
