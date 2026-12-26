import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { assertEmployeeAccess, employeeScopeWhere } from '../../shared/rbac.js';
import { recordAudit } from '../../shared/audit.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';

export const employeesRouter = Router();
employeesRouter.use(requireAuth);

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().min(1).optional() }).strict();

employeesRouter.get('/', validateQuery(listQuery), asyncHandler(async (req, res) => {
  const { limit, cursor } = (req as typeof req & { validatedQuery: z.infer<typeof listQuery> }).validatedQuery!;
  const scope = employeeScopeWhere(req.actor!);
  const rows = await getPrisma().employee.findMany({
    where: { deletedAt: null, ...scope },
    take: limit,
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    orderBy: { id: 'asc' },
    select: {
      id: true, employeeCode: true, fullName: true, email: true, departmentId: true,
      designationId: true, status: true, joiningDate: true,
    },
  });
  return res.json({ success: true, data: rows, nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null });
}));

employeesRouter.get('/:id', asyncHandler(async (req, res) => {
  const employee = await getPrisma().employee.findFirst({
    where: { id: req.params.id, deletedAt: null },
    select: {
      id: true, employeeCode: true, fullName: true, email: true, phone: true,
      departmentId: true, designationId: true, reportingManagerId: true,
      joiningDate: true, exitDate: true, status: true, createdAt: true,
    },
  });
  if (!employee) throw AppError.notFound();
  assertEmployeeAccess(req.actor!, employee);
  return res.json({ success: true, data: employee });
}));

const createSchema = z.object({
  employeeCode: z.string().min(2).max(40),
  fullName: z.string().min(2).max(160),
  email: z.string().email().max(200),
  departmentId: z.string().min(1),
  joiningDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).strict();

employeesRouter.post(
  '/',
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(createSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const prisma = getPrisma();
    const dept = await prisma.department.findUnique({ where: { id: body.departmentId }, select: { id: true } });
    if (!dept) throw AppError.badRequest('Department not found');
    const employee = await prisma.employee.create({
      data: {
        employeeCode: body.employeeCode,
        fullName: body.fullName,
        email: body.email.toLowerCase().trim(),
        departmentId: body.departmentId,
        joiningDate: new Date(`${body.joiningDate}T00:00:00.000Z`),
      },
      select: { id: true, employeeCode: true, fullName: true, email: true, departmentId: true, status: true },
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_created',
      entityType: 'employee', entityId: employee.id, after: employee, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(employee, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: employee });
  }),
);

const statusSchema = z.object({ status: z.enum(['ONBOARDING', 'ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'OFFBOARDED']) }).strict();
employeesRouter.patch(
  '/:id/status',
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const { status } = req.body as z.infer<typeof statusSchema>;
    const prisma = getPrisma();
    const existing = await prisma.employee.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) throw AppError.notFound();
    const updated = await prisma.$transaction([
      prisma.employee.update({ where: { id: existing.id }, data: { status } }),
      prisma.employeeHistory.create({
        data: { employeeId: existing.id, field: 'status', oldValue: existing.status, newValue: status, changedBy: req.actor!.userId },
      }),
    ]);
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_status_changed',
      entityType: 'employee', entityId: existing.id, before: { status: existing.status }, after: { status },
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency({ id: existing.id, status }, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: { id: existing.id, status } });
  }),
);
