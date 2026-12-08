import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DockerContainerRef, DockerStopRequest } from '@wsls/shared';
import type { AppContext } from '../app.js';

const Params = z.object({ ref: DockerContainerRef });
const OverviewQuery = z.object({ refresh: z.enum(['0', '1']).optional() });

/** Docker: přehled běžících kontejnerů, detail (`docker inspect`) a zastavení s potvrzením. Nic jiného. */
export function registerDockerRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/docker', async (req) => {
    const q = OverviewQuery.parse(req.query);
    return ctx.docker.overview(q.refresh === '1');
  });

  app.get('/api/docker/containers/:ref', async (req) => {
    const { ref } = Params.parse(req.params);
    return ctx.docker.inspect(ref);
  });

  app.post('/api/docker/containers/:ref/stop', async (req) => {
    const { ref } = Params.parse(req.params);
    DockerStopRequest.parse(req.body);
    return ctx.docker.stop(ref);
  });
}
