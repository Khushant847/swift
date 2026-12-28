import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_NAMES, enqueueIdempotent } from '../shared/queues.js';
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
        concurrency: name === 'attendance-deadline-scan' || name === 'payroll-process' ? 1 : 2,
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

// Periodic attendance deadline scanner: notifies employees about approaching
// (<=12h) and just-expired 48h submission windows. Deterministic job IDs make
// retries safe; notification eventIds are also deterministic at the DB layer.
const ATTENDANCE_SCAN_INTERVAL_MS = 15 * 60 * 1000;
async function enqueueAttendanceDeadlineScan(): Promise<void> {
  const bucket = Math.floor(Date.now() / ATTENDANCE_SCAN_INTERVAL_MS);
  const jobId = `attendance-scan-${bucket}`;
  try {
    await enqueueIdempotent('attendance-deadline-scan', jobId, {
      idempotencyKey: jobId,
      payload: { now: new Date().toISOString() },
    });
  } catch (err) {
    logger.warn({ err }, 'Attendance deadline scan could not be scheduled');
  }
}
void enqueueAttendanceDeadlineScan();
const attendanceScanTimer = setInterval(() => void enqueueAttendanceDeadlineScan(), ATTENDANCE_SCAN_INTERVAL_MS);

async function shutdown(signal: string) {
  logger.info({ signal }, 'Workers shutting down');
  clearInterval(heartbeat);
  clearInterval(attendanceScanTimer);
  await Promise.all(workers.map((w) => w.close()));
  await getPrisma().$disconnect();
  await connection.quit();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
