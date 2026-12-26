import { Router } from 'express';
import { env, isProd } from '../../shared/config.js';
import { getPrisma } from '../../shared/prisma.js';
import { getRedis } from '../../shared/redis.js';
import { QUEUE_NAMES, getQueue } from '../../shared/queues.js';
import { renderMetrics } from '../../shared/metrics.js';
import { AppError, asyncHandler } from '../../shared/errors.js';

export const healthRouter = Router();

healthRouter.get('/live', (_req, res) => {
  res.json({ status: 'ok', service: 'swift-workforce-api', uptimeSeconds: Math.round(process.uptime()) });
});

healthRouter.get(
  '/ready',
  asyncHandler(async (_req, res) => {
    const prisma = getPrisma();
    await prisma.$queryRaw`SELECT 1`;
    const redisPong = await getRedis().ping();
    if (redisPong !== 'PONG') throw AppError.serviceUnavailable('Redis unavailable');
    res.json({ status: 'ok', db: 'up', redis: 'up' });
  }),
);

healthRouter.get(
  '/workers',
  asyncHandler(async (_req, res) => {
    const redis = getRedis();
    const queues = await Promise.all(
      QUEUE_NAMES.map(async (name) => ({
        name,
        waiting: await getQueue(name).getWaitingCount(),
        active: await getQueue(name).getActiveCount(),
        failed: await getQueue(name).getFailedCount(),
      })),
    );
    const heartbeat = await redis.get('hrms:workers:heartbeat');
    res.json({ status: heartbeat ? 'ok' : 'degraded', workerHeartbeat: heartbeat, queues });
  }),
);

healthRouter.get('/metrics', (req, res) => {
  if (isProd) {
    const provided = req.header('x-internal-metrics-token');
    if (!provided || provided !== env.INTERNAL_METRICS_TOKEN) {
      throw AppError.notFound();
    }
  }
  res.type('text/plain; version=0.0.4').send(renderMetrics());
});
