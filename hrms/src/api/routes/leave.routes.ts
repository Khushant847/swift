import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { canAccessEmployee, hasRole, highestRole } from '../../shared/rbac.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import {
  balanceSchema, cancelLeave, createLeaveType, decisionSchema, hrDecide,
  leaveRequestSchema, leaveScopeWhere, leaveTypeSchema, managerDecide,
  requestLeave, setLeaveBalance,
} from '../../shared/leave/service.js';

export const leaveRouter = Router();
leaveRouter.use(requireAuth);

const meta = (req: import('express').Request) => ({
  actorUserId: req.actor!.userId,
  actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
  ipAddress: req.ip,
  requestId: req.id,
});

leaveRouter.get('/leave-types', asyncHandler(async (_req, res) => {
  const rows = await getPrisma().leaveType.findMany({ orderBy: { name: 'asc' } });
  return res.json({ success: true, data: rows });
}));

leaveRouter.post(
  '/leave-types',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(leaveTypeSchema),
  asyncHandler(async (req, res) => {
    const row = await createLeaveType({ ...(req.body as z.infer<typeof leaveTypeSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

leaveRouter.get(
  '/leave/balances',
  validateQuery(z.object({ employeeId: z.string().min(1).optional() }).strict()),
  asyncHandler(async (req, res) => {
    const q = (req as typeof req & { validatedQuery: { employeeId?: string } }).validatedQuery!;
    const isHr = hasRole(req.actor!, ['SUPER_ADMIN', 'HR_ADMIN']);
    if (q.employeeId && !isHr) throw AppError.forbidden('Only HR/Owner may view others’ leave balances');
    const employeeId = q.employeeId ?? req.actor!.employeeId ?? '__none__';
    const rows = await getPrisma().leaveBalance.findMany({
      where: { employeeId },
      include: { leaveType: { select: { id: true, name: true, isPaid: true } } },
      orderBy: { year: 'desc' },
    });
    return res.json({ success: true, data: rows });
  }),
);

leaveRouter.post(
  '/leave/balances',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(balanceSchema),
  asyncHandler(async (req, res) => {
    const row = await setLeaveBalance({ ...(req.body as z.infer<typeof balanceSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

leaveRouter.get('/leave/requests', asyncHandler(async (req, res) => {
  const rows = await getPrisma().leaveRequest.findMany({
    where: leaveScopeWhere(req.actor!),
    include: { leaveType: { select: { name: true, isPaid: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return res.json({ success: true, data: rows });
}));

leaveRouter.post(
  '/leave/requests',
  requireIdempotency,
  checkIdempotency,
  validateBody(leaveRequestSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof leaveRequestSchema>;
    const isHr = hasRole(req.actor!, ['SUPER_ADMIN', 'HR_ADMIN']);
    const employee = await getPrisma().employee.findFirst({
      where: { id: body.employeeId, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound('Employee not found');
    // Employees apply only for themselves; HR/Owner may file on behalf of any employee.
    if (!isHr) canAccessEmployee(req.actor!, employee);
    if (!isHr && req.actor!.employeeId !== employee.id) {
      throw AppError.forbidden('Employees may only apply for their own leave');
    }
    const row = await requestLeave({ ...body, ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

leaveRouter.post(
  '/leave/requests/:id/manager-decision',
  requireIdempotency,
  checkIdempotency,
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const requestId = req.params.id;
    if (!requestId) throw AppError.notFound();
    const row = await managerDecide(
      requestId, (req.body as z.infer<typeof decisionSchema>).decision, req.actor!, meta(req),
    );
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(200).json({ success: true, data: row });
  }),
);

leaveRouter.post(
  '/leave/requests/:id/hr-decision',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(decisionSchema),
  asyncHandler(async (req, res) => {
    const requestId = req.params.id;
    if (!requestId) throw AppError.notFound();
    const row = await hrDecide(
      requestId, (req.body as z.infer<typeof decisionSchema>).decision, req.actor!, meta(req),
    );
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(200).json({ success: true, data: row });
  }),
);

leaveRouter.post(
  '/leave/requests/:id/cancel',
  requireIdempotency,
  checkIdempotency,
  asyncHandler(async (req, res) => {
    const requestId = req.params.id;
    if (!requestId) throw AppError.notFound();
    const row = await cancelLeave(requestId, req.actor!, meta(req));
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(200).json({ success: true, data: row });
  }),
);
