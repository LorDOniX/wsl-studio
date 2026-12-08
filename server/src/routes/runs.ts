import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ConfirmRequest,
  CreateRunConfigRequest,
  PatchRunConfigRequest,
  PreviewCheckQuery,
  StartRunRequest,
  type PreviewCheck,
} from '@wsls/shared';
import type { AppContext } from '../app.js';
import { ApiError } from '../errors.js';
import { frameVerdict, httpProbe } from '../services/net-probe.js';
import { readProjectScripts } from '../services/scripts.js';

const Id = z.string().regex(/^[a-z0-9]{6,32}$/);
const ProjectParams = z.object({ id: Id });
const ConfigParams = z.object({ id: Id, configId: Id });
const RunParams = z.object({ id: Id });

export function registerRunRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/projects/:id/scripts', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    return readProjectScripts(await ctx.projects.resolveRoot(id));
  });

  /* ---------- konfigurace ---------- */

  app.get('/api/projects/:id/run-configs', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    ctx.projects.get(id);
    return { configs: ctx.runs.listConfigs(id) };
  });

  app.post('/api/projects/:id/run-configs', async (req, reply) => {
    const { id } = ProjectParams.parse(req.params);
    const body = CreateRunConfigRequest.parse(req.body);
    return reply.status(201).send({ config: await ctx.runs.createConfig(id, body) });
  });

  app.patch('/api/projects/:id/run-configs/:configId', async (req) => {
    const { id, configId } = ConfigParams.parse(req.params);
    const body = PatchRunConfigRequest.parse(req.body);
    return { config: ctx.runs.updateConfig(id, configId, body) };
  });

  app.delete('/api/projects/:id/run-configs/:configId', async (req) => {
    const { id, configId } = ConfigParams.parse(req.params);
    ConfirmRequest.parse(req.body);
    ctx.runs.deleteConfig(id, configId);
    return { ok: true };
  });

  /* ---------- úlohy ---------- */

  app.get('/api/runs', async () => ({ runs: ctx.runs.list() }));

  app.get('/api/projects/:id/runs', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    ctx.projects.get(id);
    return { runs: ctx.runs.list(id) };
  });

  app.post('/api/projects/:id/runs', async (req, reply) => {
    const { id } = ProjectParams.parse(req.params);
    const body = StartRunRequest.parse(req.body);
    return reply.status(201).send({ run: await ctx.runs.start(id, body) });
  });

  app.post('/api/runs/:id/stop', async (req) => {
    const { id } = RunParams.parse(req.params);
    return { run: await ctx.runs.stop(id) };
  });

  /** Zavření skončené úlohy (ukončí i relaci s logem). */
  app.delete('/api/runs/:id', async (req) => {
    const { id } = RunParams.parse(req.params);
    ConfirmRequest.parse(req.body);
    await ctx.runs.remove(id);
    return { ok: true };
  });

  app.get('/api/projects/:id/output', async (req) => {
    const { id } = ProjectParams.parse(req.params);
    ctx.projects.get(id);
    return { entries: ctx.runs.outputOf(id) };
  });

  /**
   * Lze náhled vložit do iframe? Jen loopback a jen porty náhledu tohoto projektu (žádné SSRF).
   * Hlavičky cílové stránky se pouze čtou, nic se neobchází.
   */
  app.get('/api/projects/:id/preview-check', async (req): Promise<PreviewCheck> => {
    const { id } = ProjectParams.parse(req.params);
    const q = PreviewCheckQuery.parse(req.query);
    ctx.projects.get(id);
    if (!ctx.runs.previewPortsOf(id).has(q.port)) {
      throw new ApiError(403, 'PORT_NOT_ALLOWED', `Port ${q.port} není portem náhledu tohoto projektu.`);
    }
    const res = await httpProbe(q.port, q.path, 2000);
    if (!res) return { reachable: false, frameable: false, reason: `Na portu ${q.port} nic neodpovídá.`, status: null };
    const ideOrigins = ctx.config.publicPorts.flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`]);
    const v = frameVerdict(res.headers, ideOrigins, `http://localhost:${q.port}`);
    return { reachable: true, frameable: v.frameable, reason: v.reason, status: res.status };
  });
}
