import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { hasRole, highestRole } from '../../shared/rbac.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import {
  createPayrollRun, createSalaryAdvance, createSalaryStructure, createStatutoryRule,
  enqueuePayrollProcess, getPayslip, periodSchema, reversalSchema, salaryAdvanceSchema,
  salaryStructureSchema, statutoryRuleSchema, transitionPayrollRun, type PayrollAction,
} from '../../shared/payroll/service.js';

export const payrollRouter = Router();
payrollRouter.use(requireAuth);

const meta = (req: import('express').Request) => ({
  actorUserId: req.actor!.userId,
  actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
  ipAddress: req.ip,
  requestId: req.id,
});

const employeeIdQuery = z.object({ employeeId: z.string().min(1).optional() }).strict();

payrollRouter.get(
  '/salary-structures',
  requirePermission('payroll:prepare'),
  validateQuery(employeeIdQuery),
  asyncHandler(async (req, res) => {
    const { employeeId } = (req as typeof req & { validatedQuery: z.infer<typeof employeeIdQuery> }).validatedQuery!;
    const rows = await getPrisma().salaryStructure.findMany({
      where: employeeId ? { employeeId } : {},
      orderBy: [{ effectiveFrom: 'desc' }, { id: 'asc' }],
      take: 100,
    });
    return res.json({ success: true, data: rows });
  }),
);

payrollRouter.post(
  '/salary-structures',
  requireMfaForPrivileged,
  requirePermission('payroll:prepare'),
  requireIdempotency,
  checkIdempotency,
  validateBody(salaryStructureSchema),
  asyncHandler(async (req, res) => {
    const row = await createSalaryStructure({ ...(req.body as z.infer<typeof salaryStructureSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

payrollRouter.get('/statutory-rules', requirePermission('payroll:prepare'), asyncHandler(async (_req, res) => {
  // HR may inspect versioned rules; only Owner may create them.
  const rows = await getPrisma().statutoryRule.findMany({
    orderBy: [{ code: 'asc' }, { version: 'desc' }],
    take: 100,
  });
  return res.json({ success: true, data: rows });
}));

payrollRouter.post(
  '/statutory-rules',
  requireMfaForPrivileged,
  requirePermission('settings:manage'),
  requireIdempotency,
  checkIdempotency,
  validateBody(statutoryRuleSchema),
  asyncHandler(async (req, res) => {
    const row = await createStatutoryRule({ ...(req.body as z.infer<typeof statutoryRuleSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

payrollRouter.get(
  '/salary-advances',
  requirePermission('payroll:prepare'),
  validateQuery(employeeIdQuery),
  asyncHandler(async (req, res) => {
    const { employeeId } = (req as typeof req & { validatedQuery: z.infer<typeof employeeIdQuery> }).validatedQuery!;
    const rows = await getPrisma().salaryAdvance.findMany({
      where: employeeId ? { employeeId } : {},
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return res.json({ success: true, data: rows });
  }),
);

payrollRouter.post(
  '/salary-advances',
  requireMfaForPrivileged,
  requirePermission('payroll:prepare'),
  requireIdempotency,
  checkIdempotency,
  validateBody(salaryAdvanceSchema),
  asyncHandler(async (req, res) => {
    const row = await createSalaryAdvance({ ...(req.body as z.infer<typeof salaryAdvanceSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

payrollRouter.get('/payroll/runs', requirePermission('payroll:prepare'), asyncHandler(async (_req, res) => {
  const rows = await getPrisma().payrollRun.findMany({
    orderBy: { periodMonth: 'desc' },
    take: 100,
    select: {
      id: true, periodMonth: true, status: true, totalAmount: true,
      generatedBy: true, verifiedBy: true, hrApprovedBy: true, ownerApprovedBy: true,
      lockedAt: true, reversedAt: true, reversalReason: true, createdAt: true,
    },
  });
  return res.json({ success: true, data: rows });
}));

payrollRouter.post(
  '/payroll/runs',
  requireMfaForPrivileged,
  requirePermission('payroll:prepare'),
  requireIdempotency,
  checkIdempotency,
  validateBody(periodSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof periodSchema>;
    const row = await createPayrollRun(body.periodMonth, meta(req));
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(202).json({ success: true, data: { id: row.id, periodMonth: row.periodMonth, status: row.status, queued: true } });
  }),
);

payrollRouter.post(
  '/payroll/runs/:id/process',
  requireMfaForPrivileged,
  requirePermission('payroll:prepare'),
  requireIdempotency,
  checkIdempotency,
  asyncHandler(async (req, res) => {
    const runId = req.params.id;
    if (!runId) throw AppError.notFound();
    const run = await getPrisma().payrollRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (!run) throw AppError.notFound('Payroll run not found');
    if (run.status !== 'DRAFT') throw AppError.conflict('Only DRAFT payroll runs can be reprocessed');
    await enqueuePayrollProcess(runId);
    return res.status(202).json({ success: true, data: { id: runId, queued: true } });
  }),
);

for (const action of ['verify', 'hr-approve', 'owner-approve', 'lock', 'reverse'] as const) {
  payrollRouter.post(
    `/payroll/runs/:id/${action}`,
    requireMfaForPrivileged,
    requirePermission(action === 'verify' || action === 'hr-approve' ? 'payroll:prepare' : 'payroll:owner_approve'),
    requireIdempotency,
    checkIdempotency,
    asyncHandler(async (req, res) => {
      const runId = req.params.id;
      if (!runId) throw AppError.notFound();
      const reason = action === 'reverse'
        ? (reversalSchema.parse(req.body ?? {}).reason)
        : undefined;
      const row = await transitionPayrollRun(runId, action as PayrollAction, req.actor!, meta(req), reason);
      recordIdempotency(row, req.path, req.header('idempotency-key')!);
      return res.status(200).json({ success: true, data: row });
    }),
  );
}

payrollRouter.get('/payroll/runs/:id/items', requirePermission('payroll:prepare'), asyncHandler(async (req, res) => {
  const runId = req.params.id;
  if (!runId) throw AppError.notFound();
  const rows = await getPrisma().payrollItem.findMany({
    where: { payrollRunId: runId },
    include: { employee: { select: { employeeCode: true, fullName: true, departmentId: true } } },
    orderBy: { employeeId: 'asc' },
    take: 100,
  });
  return res.json({ success: true, data: rows });
}));

payrollRouter.get('/payslips', validateQuery(employeeIdQuery), asyncHandler(async (req, res) => {
  const actor = req.actor!;
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  if (!isHr && hasRole(actor, ['MANAGER'])) throw AppError.forbidden('Managers cannot access salary data');
  const q = (req as typeof req & { validatedQuery?: z.infer<typeof employeeIdQuery> }).validatedQuery;
  if (!isHr && q?.employeeId && q.employeeId !== actor.employeeId) throw AppError.forbidden('Own payslips only');
  const employeeId = isHr ? q?.employeeId : actor.employeeId ?? '__none__';
  const rows = await getPrisma().payrollItem.findMany({
    where: employeeId ? { employeeId } : {},
    select: {
      id: true, employeeId: true, netPay: true, breakdownJson: true,
      employee: { select: { employeeCode: true, fullName: true } },
      payrollRun: { select: { periodMonth: true, status: true } },
    },
    orderBy: { payrollRun: { periodMonth: 'desc' } },
    take: 100,
  });
  return res.json({ success: true, data: rows });
}));

payrollRouter.get('/payslips/:itemId', asyncHandler(async (req, res) => {
  const itemId = req.params.itemId;
  if (!itemId) throw AppError.notFound();
  const payslip = await getPayslip(itemId, req.actor!);
  return res.json({ success: true, data: payslip });
}));
