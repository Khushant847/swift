import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../prisma.js';
import { AppError } from '../errors.js';
import { recordAudit } from '../audit.js';
import { assertPayrollTransition, hasRole, highestRole, type Actor } from '../rbac.js';
import { enqueueIdempotent } from '../queues.js';
import { assertDateKey, istDateAsUtcDate } from '../time.js';
import {
  assertPayrollPeriod, computePayrollItem, money, parseCompensationConfig,
  statutoryConfigSchema, workingDaysInPeriod, type Money, type StatutoryConfig,
} from '../payroll.js';

export interface AuditMeta {
  actorUserId: string;
  actorRole: string;
  ipAddress?: string | null;
  requestId?: string | null;
}

export const salaryStructureSchema = z.object({
  employeeId: z.string().min(1),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  basic: z.number().finite().min(0).max(1_000_000_000),
  hra: z.number().finite().min(0).max(1_000_000_000),
  allowances: z.number().finite().min(0).max(1_000_000_000),
  incentiveRateJson: z.object({
    perCompletedTask: z.number().min(0).max(100000).default(0),
    overtimeMultiplier: z.number().min(1).max(3).default(1),
  }).strict().optional(),
}).strict().refine((v) => !v.effectiveTo || v.effectiveFrom <= v.effectiveTo, {
  message: 'effectiveFrom must not be after effectiveTo',
});

export const statutoryRuleSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,32}$/),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  configJson: statutoryConfigSchema,
}).strict().refine((v) => !v.effectiveTo || v.effectiveFrom <= v.effectiveTo, {
  message: 'effectiveFrom must not be after effectiveTo',
});

export const salaryAdvanceSchema = z.object({
  employeeId: z.string().min(1),
  amount: z.number().finite().positive().max(1_000_000_000),
  reason: z.string().trim().min(5).max(500),
}).strict();

export const periodSchema = z.object({ periodMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).strict();
export const reversalSchema = z.object({ reason: z.string().trim().min(10).max(500) }).strict();

const employeeSelect = { id: true, status: true, deletedAt: true, joiningDate: true } as const;

async function assertActiveEmployee(employeeId: string) {
  const emp = await getPrisma().employee.findFirst({
    where: { id: employeeId, deletedAt: null },
    select: employeeSelect,
  });
  if (!emp || emp.status !== 'ACTIVE') throw AppError.badRequest('Active employee not found');
  return emp;
}

export async function createSalaryStructure(input: z.infer<typeof salaryStructureSchema> & AuditMeta) {
  const prisma = getPrisma();
  await assertActiveEmployee(input.employeeId);
  assertDateKey(input.effectiveFrom);
  if (input.effectiveTo) assertDateKey(input.effectiveTo);
  const from = istDateAsUtcDate(input.effectiveFrom);
  const to = input.effectiveTo ? istDateAsUtcDate(input.effectiveTo) : null;
  const comp = parseCompensationConfig(input.incentiveRateJson);

  const existing = await prisma.salaryStructure.findMany({
    where: { employeeId: input.employeeId },
    select: { id: true, effectiveFrom: true, effectiveTo: true },
  });
  const overlaps = existing.some((s) => {
    const startsBeforeEnd = s.effectiveFrom <= (to ?? new Date('9999-12-31T00:00:00.000Z'));
    const endsAfterStart = s.effectiveTo === null || s.effectiveTo >= from;
    return startsBeforeEnd && endsAfterStart;
  });
  if (overlaps) throw AppError.conflict('Salary structure overlaps an existing effective range');

  const row = await prisma.salaryStructure.create({
    data: {
      employeeId: input.employeeId,
      effectiveFrom: from,
      effectiveTo: to,
      basic: money(input.basic),
      hra: money(input.hra),
      allowances: money(input.allowances),
      incentiveRateJson: comp,
      approvedBy: input.actorUserId,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'salary_structure_created', entityType: 'salary_structure', entityId: row.id,
    after: { employeeId: row.employeeId, effectiveFrom: input.effectiveFrom, effectiveTo: input.effectiveTo },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

export async function createStatutoryRule(input: z.infer<typeof statutoryRuleSchema> & AuditMeta) {
  const prisma = getPrisma();
  assertDateKey(input.effectiveFrom);
  if (input.effectiveTo) assertDateKey(input.effectiveTo);
  const from = istDateAsUtcDate(input.effectiveFrom);
  const to = input.effectiveTo ? istDateAsUtcDate(input.effectiveTo) : null;

  const existing = await prisma.statutoryRule.findMany({
    where: { code: input.code },
    select: { id: true, version: true, effectiveFrom: true, effectiveTo: true },
    orderBy: { version: 'desc' },
  });
  const overlaps = existing.some((s) =>
    s.effectiveFrom <= (to ?? new Date('9999-12-31T00:00:00.000Z')) &&
    (s.effectiveTo === null || s.effectiveTo >= from),
  );
  if (overlaps) throw AppError.conflict('Statutory rule overlaps an existing version for this code');
  const version = (existing[0]?.version ?? 0) + 1;

  const row = await prisma.statutoryRule.create({
    data: {
      code: input.code, version, effectiveFrom: from, effectiveTo: to,
      configJson: statutoryConfigSchema.parse(input.configJson),
      approvedBy: input.actorUserId,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'statutory_rule_created', entityType: 'statutory_rule', entityId: row.id,
    after: { code: row.code, version: row.version, effectiveFrom: input.effectiveFrom },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

export async function createSalaryAdvance(input: z.infer<typeof salaryAdvanceSchema> & AuditMeta) {
  const prisma = getPrisma();
  await assertActiveEmployee(input.employeeId);
  const row = await prisma.salaryAdvance.create({
    data: {
      employeeId: input.employeeId,
      amount: money(input.amount),
      reason: input.reason,
      approvedBy: input.actorUserId,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'salary_advance_created', entityType: 'salary_advance', entityId: row.id,
    after: { employeeId: row.employeeId }, // amount intentionally omitted from audit
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

export async function enqueuePayrollProcess(runId: string) {
  await enqueueIdempotent('payroll-process', `payroll-${runId}`, {
    idempotencyKey: `payroll-${runId}`,
    payload: { runId },
  });
}

/** HTTP trigger only creates a DRAFT run and enqueues work; never computes in the request. */
export async function createPayrollRun(periodMonth: string, meta: AuditMeta) {
  const prisma = getPrisma();
  const period = assertPayrollPeriod(periodMonth);
  const row = await prisma.payrollRun.create({
    data: { periodMonth: period.periodMonth, status: 'DRAFT', generatedBy: meta.actorUserId },
  });
  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: 'payroll_run_created', entityType: 'payroll_run', entityId: row.id,
    after: { periodMonth: row.periodMonth, status: row.status },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  await enqueuePayrollProcess(row.id);
  return row;
}

/** Worker-side Decimal computation; idempotent and transactional. */
export async function processPayrollRun(runId: string): Promise<number> {
  const prisma = getPrisma();
  const run = await prisma.payrollRun.findUnique({ where: { id: runId } });
  if (!run) throw AppError.notFound('Payroll run not found');
  if (run.status !== 'DRAFT') return 0; // approved/locked/reversed runs are immutable

  const period = assertPayrollPeriod(run.periodMonth);
  const start = istDateAsUtcDate(period.startKey);
  const end = istDateAsUtcDate(period.endKey);

  const [ruleRows, shift, holidays, employees] = await Promise.all([
    prisma.statutoryRule.findMany({
      where: {
        effectiveFrom: { lte: end },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }],
      },
    }),
    prisma.shift.findFirst({
      where: { isActive: true, effectiveFrom: { lte: start } },
      orderBy: { effectiveFrom: 'desc' },
      select: { weeklyOffDays: true },
    }),
    prisma.holiday.findMany({
      where: { date: { gte: start, lte: end } },
      select: { date: true },
    }),
    prisma.employee.findMany({
      where: { status: 'ACTIVE', deletedAt: null },
      select: employeeSelect,
    }),
  ]);

  // Fail closed: no silently skipping statutory deductions.
  const rulesByCode = new Map<string, { code: string; version: number; effectiveFrom: Date; configJson: unknown }[]>();
  for (const r of ruleRows) {
    const list = rulesByCode.get(r.code) ?? [];
    list.push({ code: r.code, version: r.version, effectiveFrom: r.effectiveFrom, configJson: r.configJson });
    rulesByCode.set(r.code, list);
  }
  if (!rulesByCode.size) {
    throw AppError.conflict('No approved statutory rules for this period; payroll processing blocked');
  }
  const statutoryRules = [...rulesByCode.values()].map((list) =>
    list.sort((a, b) =>
      b.effectiveFrom.getTime() - a.effectiveFrom.getTime() || b.version - a.version,
    )[0]!,
  );
  if (!employees.length) throw AppError.conflict('No active employees for payroll period');

  const workingDays = workingDaysInPeriod({
    startKey: period.startKey,
    endKey: period.endKey,
    weeklyOffDays: shift?.weeklyOffDays ?? [0],
    holidayKeys: holidays.map((h) => h.date.toISOString().slice(0, 10)),
  });
  if (!workingDays.length) throw AppError.conflict('No working days in payroll period');
  const employeeIds = employees.map((e) => e.id);

  const [structures, attendance, approvedLeaves, advances, taskCounts] = await Promise.all([
    prisma.salaryStructure.findMany({ where: { employeeId: { in: employeeIds } } }),
    prisma.attendanceDay.findMany({
      where: { employeeId: { in: employeeIds }, workDate: { gte: start, lte: end } },
      select: { employeeId: true, workDate: true, status: true, overtimeMinutes: true },
    }),
    prisma.leaveRequest.findMany({
      where: {
        employeeId: { in: employeeIds }, status: 'HR_APPROVED',
        fromDate: { lte: end }, toDate: { gte: start },
      },
      select: { employeeId: true, fromDate: true, toDate: true, leaveType: { select: { isPaid: true } } },
    }),
    prisma.salaryAdvance.findMany({
      where: { employeeId: { in: employeeIds }, recoveredInRunId: null, createdAt: { lt: period.endExclusiveUtc } },
    }),
    prisma.task.groupBy({
      by: ['assignedToEmployeeId'],
      where: {
        assignedToEmployeeId: { in: employeeIds },
        status: 'COMPLETED',
        completedAt: { gte: period.startUtc, lt: period.endExclusiveUtc },
      },
      _count: { _all: true },
    }),
  ]);

  // Payroll consumes only approved/official attendance rows. Pending-correction
  // placeholders (or legacy missing-punch rows) must be resolved by HR/Owner
  // through the attendance approval workflow before payroll can be processed.
  if (attendance.some((day) => day.status === 'PENDING_CORRECTION' || day.status === 'MISSING_PUNCH')) {
    throw AppError.conflict('Attendance has pending corrections for this payroll period; resolve them before processing');
  }

  const attendanceByEmp = new Map<string, Map<string, { status: string; overtimeMinutes: number }>>();
  for (const day of attendance) {
    const key = day.workDate.toISOString().slice(0, 10);
    let m = attendanceByEmp.get(day.employeeId);
    if (!m) { m = new Map(); attendanceByEmp.set(day.employeeId, m); }
    m.set(key, { status: day.status, overtimeMinutes: day.overtimeMinutes });
  }
  const tasksByEmp = new Map(taskCounts.map((t) => [t.assignedToEmployeeId, t._count._all]));
  const advancesByEmp = new Map<string, { id: string; amount: Money }[]>();
  for (const adv of advances) {
    const list = advancesByEmp.get(adv.employeeId) ?? [];
    list.push({ id: adv.id, amount: adv.amount });
    advancesByEmp.set(adv.employeeId, list);
  }

  const itemRows: {
    payrollRunId: string; employeeId: string; salarySnapshotJson: object; breakdownJson: object;
    basic: Money; hra: Money; allowances: Money; incentives: Money; overtime: Money;
    deductions: Money; advances: Money; unpaidLeave: Money; statutory: Money; netPay: Money;
  }[] = [];
  const includedAdvanceIds: string[] = [];

  for (const emp of employees) {
    const structure = structures
      .filter((s) => s.employeeId === emp.id && s.effectiveFrom <= start &&
        (s.effectiveTo === null || s.effectiveTo >= start))
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0];
    if (!structure) throw AppError.conflict('Salary structure missing for an active employee');

    const days = attendanceByEmp.get(emp.id) ?? new Map();
    let paidDays = 0;
    let overtimeMinutes = 0;
    let unfinalized = 0;
    for (const dayKey of workingDays) {
      const entry = days.get(dayKey);
      if (!entry) { unfinalized += 1; continue; }
      overtimeMinutes += entry.overtimeMinutes;
      if (entry.status === 'PRESENT' || entry.status === 'LATE' || entry.status === 'EARLY_DEPARTURE') paidDays += 1;
      else if (entry.status === 'HALF_DAY') paidDays += 0.5;
      else if (entry.status === 'LEAVE') {
        const workDate = istDateAsUtcDate(dayKey);
        const paidLeave = approvedLeaves.some((l) =>
          l.employeeId === emp.id && l.leaveType.isPaid &&
          l.fromDate <= workDate && l.toDate >= workDate,
        );
        if (paidLeave) paidDays += 1;
      }
    }
    if (unfinalized > 0) {
      throw AppError.conflict('Attendance not finalized for all working days in this period');
    }

    const empAdvances = advancesByEmp.get(emp.id) ?? [];
    const advanceTotal = empAdvances.reduce((sum, a) => sum.plus(a.amount), new Prisma.Decimal(0));
    const computed = computePayrollItem({
      structure: {
        basic: structure.basic, hra: structure.hra, allowances: structure.allowances,
        incentiveRateJson: structure.incentiveRateJson,
      },
      paidDays,
      totalWorkingDays: workingDays.length,
      overtimeMinutes,
      completedTasks: tasksByEmp.get(emp.id) ?? 0,
      advances: advanceTotal,
      statutoryRules,
    });
    includedAdvanceIds.push(...empAdvances.map((a) => a.id));
    itemRows.push({
      payrollRunId: runId,
      employeeId: emp.id,
      salarySnapshotJson: {
        structureId: structure.id,
        effectiveFrom: structure.effectiveFrom.toISOString().slice(0, 10),
        basic: structure.basic.toString(),
        hra: structure.hra.toString(),
        allowances: structure.allowances.toString(),
        incentiveRateJson: structure.incentiveRateJson,
        statutoryRules: statutoryRules.map((r) => ({ code: r.code, version: r.version })),
      },
      breakdownJson: computed.breakdown,
      basic: computed.basic,
      hra: computed.hra,
      allowances: computed.allowances,
      incentives: computed.incentives,
      overtime: computed.overtime,
      deductions: computed.deductions,
      advances: computed.advances,
      unpaidLeave: computed.unpaidLeave,
      statutory: computed.statutory,
      netPay: computed.netPay,
    });
  }

  const createdCount = await prisma.$transaction(async (tx) => {
    const current = await tx.payrollRun.findUniqueOrThrow({ where: { id: runId } });
    if (current.status !== 'DRAFT') return 0;
    const existing = await tx.payrollItem.count({ where: { payrollRunId: runId } });
    if (existing > 0) return existing; // idempotent replay: keep stable IDs and advance recovery
    await tx.payrollItem.createMany({ data: itemRows });
    if (includedAdvanceIds.length) {
      const recovered = await tx.salaryAdvance.updateMany({
        where: { id: { in: includedAdvanceIds }, recoveredInRunId: null },
        data: { recoveredInRunId: runId },
      });
      if (recovered.count !== includedAdvanceIds.length) {
        throw AppError.conflict('Advance recovery changed concurrently');
      }
    }
    const totalAmount = itemRows.reduce((sum, r) => sum.plus(r.netPay), new Prisma.Decimal(0));
    await tx.payrollRun.update({
      where: { id: runId },
      data: { totalAmount: money(totalAmount) },
    });
    return itemRows.length;
  }, { timeout: 120_000 });

  if (createdCount) {
    await recordAudit(prisma, {
      actorRole: 'WORKER',
      action: 'payroll_processed', entityType: 'payroll_run', entityId: runId,
      after: { periodMonth: run.periodMonth, items: createdCount },
    });
  }
  return createdCount;
}

export type PayrollAction = 'verify' | 'hr-approve' | 'owner-approve' | 'lock' | 'reverse';

const ACTION_NEXT = {
  verify: 'HR_VERIFIED',
  'hr-approve': 'HR_APPROVED',
  'owner-approve': 'OWNER_APPROVED',
  lock: 'LOCKED',
  reverse: 'REVERSED',
} as const;

export async function transitionPayrollRun(
  runId: string,
  action: PayrollAction,
  actor: Actor,
  meta: AuditMeta,
  reason?: string,
) {
  const prisma = getPrisma();
  const run = await prisma.payrollRun.findUnique({ where: { id: runId } });
  if (!run) throw AppError.notFound('Payroll run not found');
  const next = ACTION_NEXT[action];
  assertPayrollTransition(run.status, next, actor);

  const itemCount = await prisma.payrollItem.count({ where: { payrollRunId: runId } });
  if (action !== 'reverse' && itemCount === 0) {
    throw AppError.conflict('Payroll run has no processed items');
  }
  const data: Prisma.PayrollRunUpdateInput = { status: next };
  if (action === 'verify') data.verifiedBy = meta.actorUserId;
  if (action === 'hr-approve') data.hrApprovedBy = meta.actorUserId;
  if (action === 'owner-approve') data.ownerApprovedBy = meta.actorUserId;
  if (action === 'lock') data.lockedAt = new Date();
  if (action === 'reverse') {
    if (!reason || reason.trim().length < 10) throw AppError.badRequest('Reversal reason is required (min 10 chars)');
    data.reversalReason = reason.trim();
    data.reversedAt = new Date();
  }

  const updated = await prisma.payrollRun.updateMany({
    where: { id: runId, status: run.status },
    data: data as Prisma.PayrollRunUncheckedUpdateInput,
  });
  if (updated.count !== 1) throw AppError.conflict('Payroll run changed concurrently');

  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: `payroll_${action.replace('-', '_')}`, entityType: 'payroll_run', entityId: runId,
    before: { status: run.status }, after: { status: next, items: itemCount },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  return prisma.payrollRun.findUniqueOrThrow({ where: { id: runId } });
}

export async function getPayslip(itemId: string, actor: Actor): Promise<Record<string, unknown>> {
  const prisma = getPrisma();
  const item = await prisma.payrollItem.findUnique({
    where: { id: itemId },
    include: {
      payrollRun: { select: { periodMonth: true, status: true } },
      employee: { select: { employeeCode: true, fullName: true, departmentId: true } },
    },
  });
  if (!item) throw AppError.notFound('Payslip not found');
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  if (!isHr) {
    if (hasRole(actor, ['MANAGER'])) throw AppError.forbidden('Managers cannot access salary data');
    if (actor.employeeId !== item.employeeId) throw AppError.notFound('Payslip not found');
  }

  await recordAudit(prisma, {
    actorUserId: actor.userId, actorRole: highestRole(actor) ?? 'EMPLOYEE',
    action: 'payslip_viewed', entityType: 'payroll_item', entityId: itemId,
    after: { periodMonth: item.payrollRun.periodMonth, status: item.payrollRun.status },
  });
  return {
    id: item.id,
    periodMonth: item.payrollRun.periodMonth,
    payrollStatus: item.payrollRun.status,
    employee: item.employee,
    basic: item.basic.toString(),
    hra: item.hra.toString(),
    allowances: item.allowances.toString(),
    incentives: item.incentives.toString(),
    overtime: item.overtime.toString(),
    deductions: item.deductions.toString(),
    advances: item.advances.toString(),
    unpaidLeave: item.unpaidLeave.toString(),
    statutory: item.statutory.toString(),
    netPay: item.netPay.toString(),
    breakdown: item.breakdownJson,
    salarySnapshot: item.salarySnapshotJson,
  };
}
