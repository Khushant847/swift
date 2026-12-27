import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_NAMES } from '../shared/queues.js';
import { env } from '../shared/config.js';
import { jobHandlers } from './handlers.js';
import { logger } from '../shared/logger.js';
import { getPrisma } from '../shared/prisma.js';

// BullMQ Workers use blocking commands and require maxRetriesPerRequest: null.
const connection = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
  lazyConnect: false,
});
connection.on('error', (err) => {
  logger.error({ err }, 'Worker Redis error');
});
const workers = QUEUE_NAMES.map(
  (name) =>
    new Worker<import('./handlers.js').WorkerJobData>(
      name,
      async (job) => jobHandlers[name](job),
      {
        connection,
        concurrency: name === 'biometric-sync' || name === 'payroll-process' ? 1 : 2,
      },
    ),
);

const heartbeat = setInterval(() => {
  void connection.set('hrms:workers:heartbeat', new Date().toISOString(), 'EX', 30);
}, 10_000);

for (const worker of workers) {
  worker.on('failed', (job, err) => {
    logger.error({ queue: worker.name, jobId: job?.id, attemptsMade: job?.attemptsMade, err }, 'Worker job failed');
  });
  // Without an 'error' listener, transient Redis/connection errors become uncaught exceptions.
  worker.on('error', (err) => {
    logger.error({ queue: worker.name, err }, 'Worker error');
  });
}

logger.info({ queues: QUEUE_NAMES.length }, 'Swift Workforce workers started');

async function shutdown(signal: string) {
  logger.info({ signal }, 'Workers shutting down');
  clearInterval(heartbeat);
  await Promise.all(workers.map((w) => w.close()));
  await getPrisma().$disconnect();
  await connection.quit();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
