import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from './prisma.js';
import { AppError } from './errors.js';
import { sha256Hex } from './crypto.js';
import { enqueueIdempotent } from './queues.js';
import { isEmailConfigured, sendTransactionalMail } from './mailer.js';
import { isProd } from './config.js';
import { logger } from './logger.js';

export const notificationEventSchema = z.object({
  eventId: z.string().min(8).max(128).regex(/^[A-Za-z0-9:_-]+$/),
  userId: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(400),
  kind: z.enum(['GENERAL', 'REPORT_READY', 'TASK_REMINDER', 'LEAVE_UPDATE', 'PAYROLL_STATUS', 'ATTENDANCE_UPDATE', 'SYSTEM']),
}).strict();

export type NotificationEvent = z.infer<typeof notificationEventSchema>;

// Defence in depth: notifications are generic previews; never let salary/PII slip into title/body.
const FORBIDDEN_PREVIEW = /(?:₹|\b(?:net[\s_-]?pay|salary[\s_-]?amount|payslip[\s_-]?amount|bank[\s_-]?account|aadhaar|pan[\s_-]?number|account[\s_-]?number|ifsc)\b)/i;

export function assertSafeNotificationText(text: string): void {
  if (FORBIDDEN_PREVIEW.test(text)) {
    throw AppError.badRequest('Notification previews must not contain salary or personal financial data');
  }
  if (/[\r\n\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    throw AppError.badRequest('Notification text contains invalid control characters');
  }
}

export async function enqueueNotification(raw: NotificationEvent): Promise<{ eventId: string; queued: true }> {
  const input = notificationEventSchema.parse(raw);
  assertSafeNotificationText(input.title);
  assertSafeNotificationText(input.body);
  const user = await getPrisma().user.findUnique({ where: { id: input.userId }, select: { id: true } });
  if (!user) throw AppError.badRequest('Notification recipient not found');
  // Deterministic BullMQ jobId + unique DeliveryLog(eventId, channel) make retries safe.
  await enqueueIdempotent('notification-deliver', sha256Hex(`notification:${input.eventId}`), {
    idempotencyKey: input.eventId,
    payload: { ...input },
  });
  return { eventId: input.eventId, queued: true };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Worker-side delivery. Email/provider failures are recorded in DeliveryLog and
 * NEVER thrown: in-app delivery succeeds and business transactions are untouched.
 */
export async function deliverNotification(
  eventId: string,
  raw: NotificationEvent,
): Promise<{ eventId: string; inApp: string; email: string }> {
  const input = notificationEventSchema.parse({ ...raw, eventId });
  assertSafeNotificationText(input.title);
  assertSafeNotificationText(input.body);
  const prisma = getPrisma();

  const preference = await prisma.notificationPreference.findUnique({ where: { userId: input.userId } });
  const inAppEnabled = preference?.inAppEnabled ?? true;
  const emailEnabled = preference?.emailEnabled ?? true;

  const existingLogs = await prisma.deliveryLog.findMany({
    where: { eventId, channel: { in: ['in_app', 'email'] } },
    select: { channel: true, status: true },
  });
  const already = new Map(existingLogs.map((l) => [l.channel, l.status]));

  let inAppStatus = 'SKIPPED';
  if (already.has('in_app')) {
    inAppStatus = 'ALREADY_DELIVERED';
  } else {
    try {
      await prisma.deliveryLog.create({
        data: { eventId, channel: 'in_app', status: inAppEnabled ? 'DELIVERED' : 'SKIPPED' },
      });
      if (inAppEnabled) {
        await prisma.notification.upsert({
          where: { eventId },
          create: { eventId, userId: input.userId, title: input.title, body: input.body, kind: input.kind },
          update: {},
        });
      }
      inAppStatus = inAppEnabled ? 'DELIVERED' : 'SKIPPED';
    } catch (err) {
      if (isUniqueViolation(err)) {
        inAppStatus = 'ALREADY_DELIVERED';
      } else {
        logger.error({ err, eventId, channel: 'in_app' }, 'In-app notification failed');
        inAppStatus = 'FAILED';
      }
    }
  }

  let emailStatus = 'SKIPPED';
  if (already.has('email')) {
    emailStatus = 'ALREADY_ATTEMPTED';
  } else {
    try {
      await prisma.deliveryLog.create({
        data: { eventId, channel: 'email', status: 'PENDING', error: 'pending' },
      });
      if (!emailEnabled) {
        emailStatus = 'SKIPPED';
      } else if (!isEmailConfigured()) {
        emailStatus = 'UNAVAILABLE';
      } else if (!isProd) {
        emailStatus = 'SKIPPED';
      } else {
        const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { email: true } });
        if (!user) throw new Error('Recipient not found');
        await sendTransactionalMail({ to: user.email, subject: input.title, text: input.body });
        emailStatus = 'DELIVERED';
      }
      await prisma.deliveryLog.update({
        where: { eventId_channel: { eventId, channel: 'email' } },
        data: { status: emailStatus, error: emailStatus === 'UNAVAILABLE' ? 'Email provider not configured' : null },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        emailStatus = 'ALREADY_ATTEMPTED';
      } else {
        emailStatus = 'FAILED';
        const safeError = err instanceof AppError ? err.message : 'Email delivery failed';
        await prisma.deliveryLog.update({
          where: { eventId_channel: { eventId, channel: 'email' } },
          data: { status: 'FAILED', error: safeError.slice(0, 200) },
        }).catch(() => undefined);
        logger.warn({ eventId, channel: 'email', status: safeError }, 'Email delivery failed; in-app preserved');
      }
    }
  }

  return { eventId, inApp: inAppStatus, email: emailStatus };
}
