import type { Job } from 'bullmq';
import { getPrisma } from '../shared/prisma.js';
import { enqueueIdempotent, type QueueName } from '../shared/queues.js';
import { logger } from '../shared/logger.js';
import { scanAttendanceDeadlines } from '../shared/attendance/service.js';
import { assertDateKey } from '../shared/time.js';
import {
  detectOverdueTasks, generateRecurringTasks, scheduleDueSoonReminders,
} from '../shared/tasks/service.js';
import { processPayrollRun } from '../shared/payroll/service.js';
import { generateReportExport } from '../shared/reports.js';
import { deliverNotification, notificationEventSchema } from '../shared/notifications.js';

export interface WorkerJobData {
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
}

/**
 * Jobs enqueued through `publishOutboxEvent` / the schedulers wrap their input in
 * `{ idempotencyKey, payload }`. Older enqueue call sites stored flat fields at the
 * top level, and jobs already in Redis keep that shape, so accept both.
 */
export function resolveJobPayload(job: Pick<Job<WorkerJobData>, 'data'>): Record<string, unknown> {
  const data = (job.data ?? {}) as Record<string, unknown>;
  const payload = data.payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) return payload as Record<string, unknown>;
  return data;
}

/**
 * Foundation handlers: each is idempotent via deterministic jobId / DB unique keys
 * and never performs long-running work inside an HTTP request. Module business
 * logic is implemented in Phases 5–8.
 */
export const jobHandlers: Record<QueueName, (job: Job<WorkerJobData>) => Promise<void>> = {
  'attendance-deadline-scan': async (job) => {
    const rawNow = resolveJobPayload(job).now;
    let now: Date | undefined;
    if (typeof rawNow === 'string') {
      now = new Date(rawNow);
      if (Number.isNaN(now.getTime())) throw new Error('attendance-deadline-scan payload.now must be an ISO timestamp');
    }
    const result = await scanAttendanceDeadlines(now ?? new Date());
    logger.info({ jobId: job.id, queue: job.queueName, ...result }, 'Attendance deadline scan completed');
  },
  'recurring-task-generate': async (job) => {
    const dateKey = resolveJobPayload(job).dateKey;
    if (typeof dateKey !== 'string') throw new Error('recurring-task-generate requires payload.dateKey');
    assertDateKey(dateKey);
    const count = await generateRecurringTasks(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Recurring task generation completed');
  },
  'task-reminders': async (job) => {
    const dateKey = resolveJobPayload(job).dateKey;
    if (typeof dateKey !== 'string') throw new Error('task-reminders requires payload.dateKey');
    assertDateKey(dateKey);
    const count = await scheduleDueSoonReminders(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Task reminders scheduled');
  },
  'overdue-detect': async (job) => {
    const dateKey = resolveJobPayload(job).dateKey;
    if (typeof dateKey !== 'string') throw new Error('overdue-detect requires payload.dateKey');
    assertDateKey(dateKey);
    const count = await detectOverdueTasks(dateKey);
    logger.info({ jobId: job.id, queue: job.queueName, dateKey, count }, 'Overdue detection completed');
  },
  'payroll-process': async (job) => {
    const runId = resolveJobPayload(job).runId;
    if (typeof runId !== 'string' || !runId) throw new Error('payroll-process requires payload.runId');
    const count = await processPayrollRun(runId);
    logger.info({ jobId: job.id, queue: job.queueName, runId, count }, 'Payroll processing completed');
  },
  'report-generate': async (job) => {
    const exportId = resolveJobPayload(job).exportId;
    if (typeof exportId !== 'string' || !exportId) {
      throw new Error('report-generate requires payload.exportId');
    }
    const result = await generateReportExport(exportId);
    logger.info({ jobId: job.id, queue: job.queueName, exportId, status: result.status }, 'Report generation completed');
  },
  'notification-deliver': async (job) => {
    const input = notificationEventSchema.parse(resolveJobPayload(job));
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
