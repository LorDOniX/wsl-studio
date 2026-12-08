import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AddProjectRequest, PatchProjectRequest } from '@wsls/shared';
import type { AppContext } from '../app.js';

const IdParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const RootParams = z.object({ index: z.coerce.number().int().min(0).max(100) });
const BrowseQuery = z.object({ path: z.string().max(4096).default('') });
const DeleteQuery = z.object({ terminateSessions: z.enum(['0', '1']).default('0') });

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/roots', async () => ({ roots: await ctx.projects.listRoots(), configPath: ctx.config.configPath }));

  app.get('/api/roots/:index/browse', async (req) => {
    const { index } = RootParams.parse(req.params);
    const { path } = BrowseQuery.parse(req.query);
    return ctx.projects.browse(index, path);
  });

  app.get('/api/projects', async () => ({ projects: await ctx.projects.list() }));

  app.post('/api/projects', async (req, reply) => {
    const body = AddProjectRequest.parse(req.body);
    const project = await ctx.projects.add(body.rootIndex, body.path, body.name);
    ctx.events.broadcast({ type: 'projects-changed' });
    return reply.status(201).send({ project });
  });

  app.patch('/api/projects/:id', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { name } = PatchProjectRequest.parse(req.body);
    const project = await ctx.projects.rename(id, name);
    ctx.events.broadcast({ type: 'projects-changed' });
    return { project };
  });

  app.post('/api/projects/:id/open', async (req) => {
    const { id } = IdParams.parse(req.params);
    await ctx.projects.touch(id);
    return { ok: true };
  });

  /** Odebere registraci projektu – soubory na disku zůstávají. */
  app.delete('/api/projects/:id', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { terminateSessions } = DeleteQuery.parse(req.query);
    ctx.projects.get(id);
    if (terminateSessions === '1') await ctx.terminals.terminateProject(id);
    await ctx.projects.remove(id);
    ctx.runs.forgetProject(id);
    ctx.events.broadcast({ type: 'projects-changed' });
    return { ok: true };
  });
}
