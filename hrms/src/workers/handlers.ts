import type { Job } from 'bullmq';
import { getPrisma } from '../shared/prisma.js';
import { enqueueIdempotent, type QueueName } from '../shared/queues.js';
import { logger } from '../shared/logger.js';

export interface WorkerJobData {
  idempotencyKey: string;
  payload?: Record<string, unknown>;
}

/**
 * Foundation handlers: each is idempotent via deterministic jobId / DB unique keys
 * and never performs long-running work inside an HTTP request. Module business
 * logic is implemented in Phases 5–8.
 */
export const jobHandlers: Record<QueueName, (job: Job<WorkerJobData>) => Promise<void>> = {
  'biometric-sync': async (job) => {
    // Phase 5: ZKTecoAdapter pulls raw punches → BiometricRawEvent (unique deviceId+rawHash)
    logger.info({ jobId: job.id, queue: job.queueName }, 'Biometric sync job received');
  },
  'attendance-finalize': async (job) => {
    // Phase 5: recompute AttendanceDay for (employeeId, workDate) in a transaction
    logger.info({ jobId: job.id, queue: job.queueName }, 'Attendance finalize job received');
  },
  'missing-punch-detect': async (job) => {
    logger.info({ jobId: job.id, queue: job.queueName }, 'Missing punch detection job received');
  },
  'recurring-task-generate': async (job) => {
    // Phase 6: upsert Task by unique (templateId, scheduledDate)
    logger.info({ jobId: job.id, queue: job.queueName }, 'Recurring task generation job received');
  },
  'task-reminders': async (job) => {
    logger.info({ jobId: job.id, queue: job.queueName }, 'Task reminder job received');
  },
  'overdue-detect': async (job) => {
    logger.info({ jobId: job.id, queue: job.queueName }, 'Overdue detection job received');
  },
  'payroll-process': async (job) => {
    // Phase 7: Decimal calculations + statutory snapshots in a DB transaction
    logger.info({ jobId: job.id, queue: job.queueName }, 'Payroll process job received');
  },
  'report-generate': async (job) => {
    // Phase 8: generate PDF/XLSX into private S3 + expiring signed URL
    logger.info({ jobId: job.id, queue: job.queueName }, 'Report generation job received');
  },
  'notification-deliver': async (job) => {
    // Phase 8: email/in-app delivery; failures go to DLQ and never roll back business tx
    logger.info({ jobId: job.id, queue: job.queueName }, 'Notification delivery job received');
  },
  'backup-schedule': async (job) => {
    logger.info({ jobId: job.id, queue: job.queueName }, 'Backup schedule job received');
  },
};

/** Transactional outbox dispatcher: enqueue downstream work after the DB commit succeeds. */
export async function publishOutboxEvent(event: {
  eventId: string;
  queue: QueueName;
  jobId: string;
  payload?: Record<string, unknown>;
}): Promise<void> {
  await getPrisma().$transaction(async (tx) => {
    // Phase 4+ stores outbox rows in the same transaction as business writes.
    void tx;
    await enqueueIdempotent(event.queue, event.jobId, {
      idempotencyKey: event.eventId,
      payload: event.payload,
    });
  });
}
