import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { highestRole } from '../../shared/rbac.js';
import { requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { recordAudit } from '../../shared/audit.js';

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

const preferenceSchema = z.object({
  emailEnabled: z.boolean(),
  inAppEnabled: z.boolean(),
}).strict();

notificationsRouter.get('/', asyncHandler(async (req, res) => {
  const userId = req.actor!.userId;
  const prisma = getPrisma();
  const [items, preferences] = await Promise.all([
    prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, title: true, body: true, kind: true, readAt: true, createdAt: true },
    }),
    prisma.notificationPreference.findUnique({ where: { userId } }),
  ]);
  return res.json({
    success: true,
    data: {
      items,
      preferences: preferences ?? { emailEnabled: true, inAppEnabled: true },
    },
  });
}));

notificationsRouter.post('/:id/read', asyncHandler(async (req, res) => {
  const userId = req.actor!.userId;
  const id = req.params.id;
  if (!id) throw AppError.notFound();
  const existing = await getPrisma().notification.findFirst({
    where: { id, userId }, select: { id: true, readAt: true },
  });
  if (!existing) throw AppError.notFound('Notification not found');
  const row = existing.readAt
    ? existing
    : await getPrisma().notification.update({ where: { id }, data: { readAt: new Date() }, select: { id: true, readAt: true } });
  return res.json({ success: true, data: row });
}));

notificationsRouter.put('/preferences', validateBody(preferenceSchema), asyncHandler(async (req, res) => {
  const userId = req.actor!.userId;
  const body = req.body as z.infer<typeof preferenceSchema>;
  const row = await getPrisma().notificationPreference.upsert({
    where: { userId },
    create: { userId, ...body },
    update: body,
  });
  await recordAudit(getPrisma(), {
    actorUserId: userId,
    actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
    ipAddress: req.ip,
    requestId: req.id,
    action: 'notification_preferences_updated',
    entityType: 'NotificationPreference',
    entityId: userId,
    after: body,
  });
  return res.json({ success: true, data: row });
}));
