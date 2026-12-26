import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { recordAudit } from '../../shared/audit.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';

export const organizationRouter = Router();
organizationRouter.use(requireAuth);

const nameSchema = z.object({ name: z.string().trim().min(2).max(120) }).strict();

organizationRouter.get('/departments', asyncHandler(async (_req, res) => {
  const rows = await getPrisma().department.findMany({
    orderBy: { name: 'asc' },
    select: { id: true, name: true, headUserId: true },
  });
  return res.json({ success: true, data: rows });
}));

organizationRouter.post(
  '/departments',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(nameSchema),
  asyncHandler(async (req, res) => {
    const { name } = req.body as z.infer<typeof nameSchema>;
    const dept = await getPrisma().department.create({ data: { name }, select: { id: true, name: true } });
    await recordAudit(getPrisma(), {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'department_created',
      entityType: 'department', entityId: dept.id, after: dept, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(dept, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: dept });
  }),
);

const designationSchema = z.object({
  title: z.string().trim().min(2).max(120),
  departmentId: z.string().min(1).nullable().optional(),
}).strict();

organizationRouter.get('/designations', asyncHandler(async (_req, res) => {
  const rows = await getPrisma().designation.findMany({
    orderBy: { title: 'asc' },
    select: { id: true, title: true, departmentId: true },
  });
  return res.json({ success: true, data: rows });
}));

organizationRouter.post(
  '/designations',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(designationSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof designationSchema>;
    const prisma = getPrisma();
    if (body.departmentId) {
      const dept = await prisma.department.findUnique({ where: { id: body.departmentId }, select: { id: true } });
      if (!dept) throw AppError.badRequest('Department not found');
    }
    const row = await prisma.designation.create({
      data: { title: body.title, departmentId: body.departmentId ?? null },
      select: { id: true, title: true, departmentId: true },
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'designation_created',
      entityType: 'designation', entityId: row.id, after: row, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);
