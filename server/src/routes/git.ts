import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { GitCommitRequest, GitDiffQuery, GitPathsRequest, GitPushRequest, GitSwitchRequest } from '@wsls/shared';
import type { AppContext } from '../app.js';

const ProjectParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const DiffQuery = GitDiffQuery.extend({ origPath: z.string().min(1).max(4096).optional() });
const Empty = z.object({}).passthrough().optional();

/** Git panel. Žádné destruktivní operace (discard, reset, force push) – jen status, diff, stage, commit a síťové operace. */
export function registerGitRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/projects/:id/git/status', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return ctx.git.status(id);
  });

  app.get('/api/projects/:id/git/diff', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const q = DiffQuery.parse(req.query);
    return ctx.git.diff(id, q.path, q.mode, q.origPath);
  });

  app.get('/api/projects/:id/git/branches', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return ctx.git.branches(id);
  });

  app.post('/api/projects/:id/git/stage', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { paths } = GitPathsRequest.parse(req.body);
    return ctx.git.stage(id, paths);
  });

  app.post('/api/projects/:id/git/unstage', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { paths } = GitPathsRequest.parse(req.body);
    return ctx.git.unstage(id, paths);
  });

  app.post('/api/projects/:id/git/commit', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { message } = GitCommitRequest.parse(req.body);
    return ctx.git.commit(id, message);
  });

  app.post('/api/projects/:id/git/fetch', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    Empty.parse(req.body);
    return ctx.git.fetch(id);
  });

  app.post('/api/projects/:id/git/pull', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    Empty.parse(req.body);
    return ctx.git.pull(id);
  });

  app.post('/api/projects/:id/git/push', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { setUpstream } = GitPushRequest.parse(req.body ?? {});
    return ctx.git.push(id, setUpstream);
  });

  app.post('/api/projects/:id/git/switch', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { branch, create } = GitSwitchRequest.parse(req.body);
    return ctx.git.switchBranch(id, branch, create);
  });
}
