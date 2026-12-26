import { Queue } from 'bullmq';
import { getRedis } from './redis.js';

export const QUEUE_NAMES = [
  'biometric-sync',
  'attendance-finalize',
  'missing-punch-detect',
  'recurring-task-generate',
  'task-reminders',
  'overdue-detect',
  'payroll-process',
  'report-generate',
  'notification-deliver',
  'backup-schedule',
] as const;

export type QueueName = (typeof QUEUE_NAMES)[number];

export const DEFAULT_JOB_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 2000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
  removeOnFail: false, // retained in failed/DLQ set for inspection and manual replay
};

const queues = new Map<QueueName, Queue>();

export function getQueue(name: QueueName): Queue {
  let queue = queues.get(name);
  if (!queue) {
    queue = new Queue(name, {
      connection: getRedis(),
      defaultJobOptions: DEFAULT_JOB_OPTS,
    });
    queues.set(name, queue);
  }
  return queue;
}

export async function enqueueIdempotent(
  name: QueueName,
  jobId: string,
  data: Record<string, unknown>,
): Promise<void> {
  await getQueue(name).add(name, data, { jobId, ...DEFAULT_JOB_OPTS });
}
