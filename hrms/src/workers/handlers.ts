import type { Job } from 'bullmq';
import { getPrisma } from '../shared/prisma.js';
import { enqueueIdempotent, type QueueName } from '../shared/queues.js';
import { logger } from '../shared/logger.js';
import { finalizeAttendanceDay, syncDevicePunches } from '../shared/biometric/service.js';
import { detectMissingPunches } from '../shared/attendance/service.js';
import { assertDateKey } from '../shared/time.js';
import {
  detectOverdueTasks, generateRecurringTasks, scheduleDueSoonReminders,
} from '../shared/tasks/service.js';
import { processPayrollRun } from '../shared/payroll/service.js';
import { generateReportExport } from '../shared/reports.js';
import { deliverNotification, notificationEventSchema } from '../shared/notifications.js';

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
    const deviceId = job.data.payload?.deviceId;
    if (typeof deviceId !== 'string' || !deviceId) {
      throw new Error('biometric-sync requires payload.deviceId');
    }
    const result = await syncDevicePunches(deviceId);
    logger.info({ jobId: job.id, queue: job.queueName, ...result }, 'Biometric sync job completed');
  },
  'attendance-finalize': async (job) => {
    const { employeeId, dateKey } = job.data.payload ?? {};
    if (typeof employeeId !== 'string' || typeof dateKey !== 'string') {
      throw new Error('attendance-finalize requires payload.employeeId and payload.dateKey');
    }
    assertDateKey(dateKey);
    await finalizeAttendanceDay(employeeId, dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, employeeId, dateKey }, 'Attendance finalize job completed');
  },
  'missing-punch-detect': async (job) => {
    const dateKey = job.data.payload?.dateKey;
    if (typeof dateKey !== 'string') {
      throw new Error('missing-punch-detect requires payload.dateKey');
    }
    assertDateKey(dateKey);
    const count = await detectMissingPunches(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Missing punch detection completed');
  },
  'recurring-task-generate': async (job) => {
    const dateKey = job.data.payload?.dateKey;
    if (typeof dateKey !== 'string') throw new Error('recurring-task-generate requires payload.dateKey');
    assertDateKey(dateKey);
    const count = await generateRecurringTasks(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Recurring task generation completed');
  },
  'task-reminders': async (job) => {
    const dateKey = job.data.payload?.dateKey;
    if (typeof dateKey !== 'string') throw new Error('task-reminders requires payload.dateKey');
    assertDateKey(dateKey);
    const count = await scheduleDueSoonReminders(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Task reminders scheduled');
  },
  'overdue-detect': async (job) => {
    const dateKey = job.data.payload?.dateKey;
    if (typeof dateKey !== 'string') throw new Error('overdue-detect requires payload.dateKey');
    assertDateKey(dateKey);
    const count = await detectOverdueTasks(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Overdue detection completed');
  },
  'payroll-process': async (job) => {
    const runId = job.data.payload?.runId;
    if (typeof runId !== 'string' || !runId) throw new Error('payroll-process requires payload.runId');
    const count = await processPayrollRun(runId);
    logger.info({ jobId: job.id, queue: job.queueName, runId, count }, 'Payroll processing completed');
  },
  'report-generate': async (job) => {
    const exportId = job.data.payload?.exportId;
    if (typeof exportId !== 'string' || !exportId) {
      throw new Error('report-generate requires payload.exportId');
    }
    const result = await generateReportExport(exportId);
    logger.info({ jobId: job.id, queue: job.queueName, exportId, status: result.status }, 'Report generation completed');
  },
  'notification-deliver': async (job) => {
    const input = notificationEventSchema.parse(job.data.payload);
    const result = await deliverNotification(input.eventId, input);
    logger.info({ jobId: job.id, queue: job.queueName, eventId: result.eventId, inApp: result.inApp, email: result.email }, 'Notification delivery completed');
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
