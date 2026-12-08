import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  GitCommitRequest,
  GitDiffQuery,
  GitDiscardRequest,
  GitPathsRequest,
  GitPushRequest,
  GitResetUpstreamRequest,
  GitStashApplyRequest,
  GitStashDropRequest,
  GitStashPushRequest,
  GitSwitchRequest,
} from '@wsls/shared';
import type { AppContext } from '../app.js';

const ProjectParams = z.object({ id: z.string().regex(/^[a-z0-9]{6,32}$/) });
const DiffQuery = GitDiffQuery.extend({ origPath: z.string().min(1).max(4096).optional() });
const Empty = z.object({}).passthrough().optional();

/**
 * Git panel: status, diff, stage, commit, síťové operace a větve. Destruktivní operace (zahodit změny, stash drop,
 * reset --hard na upstream) vyžadují `confirm: true`; nesledované soubory jdou do koše IDE. Force push není.
 */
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

  app.post('/api/projects/:id/git/discard', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { paths } = GitDiscardRequest.parse(req.body);
    return ctx.git.discard(id, paths);
  });

  app.get('/api/projects/:id/git/stashes', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return { stashes: await ctx.git.stashes(id) };
  });

  app.post('/api/projects/:id/git/stash', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const b = GitStashPushRequest.parse(req.body ?? {});
    return ctx.git.stashPush(id, b.message, b.includeUntracked);
  });

  app.post('/api/projects/:id/git/stash/apply', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const b = GitStashApplyRequest.parse(req.body);
    return ctx.git.stashApply(id, b.index, b.hash, b.pop);
  });

  app.post('/api/projects/:id/git/stash/drop', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const b = GitStashDropRequest.parse(req.body);
    return ctx.git.stashDrop(id, b.index, b.hash);
  });

  app.get('/api/projects/:id/git/reset-preview', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return ctx.git.resetPreview(id);
  });

  app.post('/api/projects/:id/git/reset-upstream', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const b = GitResetUpstreamRequest.parse(req.body);
    return ctx.git.resetToUpstream(id, b);
  });

  app.post('/api/projects/:id/git/switch', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    const { branch, create } = GitSwitchRequest.parse(req.body);
    return ctx.git.switchBranch(id, branch, create);
  });
}
