import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { recordAudit } from '../../shared/audit.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';

export const adminRouter = Router();
adminRouter.use(requireAuth);
adminRouter.use(requireMfaForPrivileged);

const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().regex(/^\d+$/).optional(),
  entityType: z.string().max(60).optional(),
}).strict();

adminRouter.get('/audit-logs', requirePermission('audit:read'), validateQuery(auditQuery), asyncHandler(async (req, res) => {
  const { limit, cursor, entityType } = (req as typeof req & { validatedQuery: z.infer<typeof auditQuery> }).validatedQuery!;
  const rows = await getPrisma().auditLog.findMany({
    take: limit,
    ...(cursor ? { skip: 1, cursor: { id: BigInt(cursor) } } : {}),
    ...(entityType ? { where: { entityType } } : {}),
    orderBy: { id: 'desc' },
  });
  return res.json({
    success: true,
    data: rows.map((r) => ({
      ...r,
      id: r.id.toString(),
      beforeJson: undefined,
      afterJson: undefined,
    })),
    nextCursor: rows.length === limit ? rows[rows.length - 1]!.id.toString() : null,
  });
}));

adminRouter.get('/grants', requirePermission('roles:manage'), asyncHandler(async (_req, res) => {
  const rows = await getPrisma().roleGrant.findMany({
    where: { revokedAt: null },
    orderBy: { grantedAt: 'desc' },
    take: 100,
    select: {
      id: true, userId: true, role: true, scopeDepartmentId: true, grantedAt: true,
      user: { select: { email: true, fullName: true, isActive: true } },
    },
  });
  return res.json({ success: true, data: rows });
}));

const grantSchema = z.object({
  userId: z.string().min(1),
  role: z.enum(['SUPER_ADMIN', 'HR_ADMIN', 'MANAGER', 'EMPLOYEE']),
  scopeDepartmentId: z.string().min(1).nullable().optional(),
}).strict();

adminRouter.post(
  '/grants',
  requirePermission('roles:manage'),
  requireIdempotency,
  checkIdempotency,
  validateBody(grantSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof grantSchema>;
    const prisma = getPrisma();
    const target = await prisma.user.findUnique({ where: { id: body.userId }, select: { id: true, isActive: true } });
    if (!target?.isActive) throw AppError.notFound('User not found');
    if (body.role === 'MANAGER' && !body.scopeDepartmentId) {
      throw AppError.badRequest('Manager grants require a department scope');
    }
    const grant = await prisma.roleGrant.create({
      data: {
        userId: body.userId,
        role: body.role,
        scopeDepartmentId: body.role === 'MANAGER' ? body.scopeDepartmentId! : null,
        grantedBy: req.actor!.userId,
      },
    });
    const result = { id: grant.id, userId: grant.userId, role: grant.role, scopeDepartmentId: grant.scopeDepartmentId };
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'SUPER_ADMIN', action: 'role_grant_created',
      entityType: 'role_grant', entityId: grant.id, after: result, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: result });
  }),
);

const revokeSchema = z.object({ grantId: z.string().min(1) }).strict();
adminRouter.post(
  '/grants/revoke',
  requirePermission('roles:manage'),
  requireIdempotency,
  checkIdempotency,
  validateBody(revokeSchema),
  asyncHandler(async (req, res) => {
    const { grantId } = req.body as z.infer<typeof revokeSchema>;
    const prisma = getPrisma();
    const updated = await prisma.roleGrant.updateMany({
      where: { id: grantId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (!updated.count) throw AppError.notFound('Active grant not found');
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'SUPER_ADMIN', action: 'role_grant_revoked',
      entityType: 'role_grant', entityId: grantId, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency({ grantId, revoked: true }, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: { grantId, revoked: true } });
  }),
);
