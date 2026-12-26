import { Prisma, type LeaveStatus } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../prisma.js';
import { AppError } from '../errors.js';
import { recordAudit } from '../audit.js';
import { assertLeaveTransition, countWorkingLeaveDays, eachIstDate, rangesOverlap } from '../leave.js';
import { hasRole, type Actor } from '../rbac.js';
import { assertDateKey, istDateAsUtcDate } from '../time.js';

export interface AuditMeta {
  actorUserId: string;
  actorRole: string;
  ipAddress?: string | null;
  requestId?: string | null;
}

export const leaveTypeSchema = z.object({
  name: z.string().trim().min(2).max(80),
  isPaid: z.boolean(),
  annualQuota: z.number().int().min(0).max(365),
  carryForwardMax: z.number().int().min(0).max(365).default(0),
}).strict();

export const balanceSchema = z.object({
  employeeId: z.string().min(1),
  leaveTypeId: z.string().min(1),
  year: z.number().int().min(2020).max(2100),
  opening: z.number().int().min(0).max(365),
}).strict();

export const leaveRequestSchema = z.object({
  employeeId: z.string().min(1),
  leaveTypeId: z.string().min(1),
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(5).max(500),
}).strict();

export const decisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(500).optional(),
}).strict();

export function leaveScopeWhere(actor: Actor): Record<string, unknown> {
  if (hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN'])) return {};
  const mgr = actor.grants.find((g) => g.role === 'MANAGER');
  if (mgr?.scopeDepartmentId) return { employee: { departmentId: mgr.scopeDepartmentId } };
  return { employeeId: actor.employeeId ?? '__none__' };
}

export async function createLeaveType(input: z.infer<typeof leaveTypeSchema> & AuditMeta) {
  const prisma = getPrisma();
  const row = await prisma.leaveType.create({
    data: {
      name: input.name, isPaid: input.isPaid,
      annualQuota: input.annualQuota, carryForwardMax: input.carryForwardMax,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'leave_type_created', entityType: 'leave_type', entityId: row.id,
    after: row, ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

/** HR grants/adjusts a yearly opening balance; never silently bypasses approval. */
export async function setLeaveBalance(input: z.infer<typeof balanceSchema> & AuditMeta) {
  const prisma = getPrisma();
  const employee = await prisma.employee.findFirst({
    where: { id: input.employeeId, deletedAt: null }, select: { id: true },
  });
  if (!employee) throw AppError.badRequest('Employee not found');
  const leaveType = await prisma.leaveType.findUnique({ where: { id: input.leaveTypeId }, select: { id: true } });
  if (!leaveType) throw AppError.badRequest('Leave type not found');

  const before = await prisma.leaveBalance.findUnique({
    where: { employeeId_leaveTypeId_year: { employeeId: employee.id, leaveTypeId: leaveType.id, year: input.year } },
  });
  if (before && before.used > input.opening) {
    throw AppError.conflict('Opening balance cannot be lower than already-used days');
  }
  const row = await prisma.leaveBalance.upsert({
    where: { employeeId_leaveTypeId_year: { employeeId: employee.id, leaveTypeId: leaveType.id, year: input.year } },
    create: { employeeId: employee.id, leaveTypeId: leaveType.id, year: input.year, opening: input.opening },
    update: { opening: input.opening },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'leave_balance_set', entityType: 'leave_balance', entityId: row.id,
    before, after: { opening: row.opening, used: row.used },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

async function workingDaysContext(fromKey: string, toKey: string) {
  const prisma = getPrisma();
  assertDateKey(fromKey);
  assertDateKey(toKey);
  if (fromKey > toKey) throw AppError.badRequest('fromDate must not be after toDate');
  const from = istDateAsUtcDate(fromKey);
  const to = istDateAsUtcDate(toKey);
  const [holidays, shift] = await Promise.all([
    prisma.holiday.findMany({ where: { date: { gte: from, lte: to } }, select: { date: true } }),
    prisma.shift.findFirst({ where: { isActive: true, effectiveFrom: { lte: from } }, orderBy: { effectiveFrom: 'desc' }, select: { weeklyOffDays: true } }),
  ]);
  const days = countWorkingLeaveDays({
    fromKey, toKey,
    weeklyOffDays: shift?.weeklyOffDays ?? [0],
    holidayDates: holidays.map((h) => h.date.toISOString().slice(0, 10)),
  });
  if (days <= 0) throw AppError.badRequest('Leave range contains no working days');
  return { from, to, days, holidayDates: new Set(holidays.map((h) => h.date.toISOString().slice(0, 10))), weeklyOffDays: shift?.weeklyOffDays ?? [0] };
}

export async function requestLeave(input: z.infer<typeof leaveRequestSchema> & AuditMeta) {
  const prisma = getPrisma();
  const employee = await prisma.employee.findFirst({
    where: { id: input.employeeId, deletedAt: null }, select: { id: true, departmentId: true, joiningDate: true },
  });
  if (!employee) throw AppError.notFound('Employee not found');
  const leaveType = await prisma.leaveType.findUnique({ where: { id: input.leaveTypeId } });
  if (!leaveType) throw AppError.badRequest('Leave type not found');

  const ctx = await workingDaysContext(input.fromDate, input.toDate);
  const overlapping = await prisma.leaveRequest.findFirst({
    where: {
      employeeId: employee.id,
      status: { in: ['PENDING', 'MANAGER_APPROVED', 'HR_APPROVED'] },
      fromDate: { lte: ctx.to },
      toDate: { gte: ctx.from },
    },
    select: { id: true },
  });
  if (overlapping) throw AppError.conflict('Overlapping leave request already exists');

  if (leaveType.isPaid) {
    const year = Number(input.fromDate.slice(0, 4));
    const balance = await prisma.leaveBalance.findUnique({
      where: { employeeId_leaveTypeId_year: { employeeId: employee.id, leaveTypeId: leaveType.id, year } },
    });
    if (!balance || balance.opening - balance.used < ctx.days) {
      throw AppError.conflict('Insufficient leave balance');
    }
  }

  const row = await prisma.leaveRequest.create({
    data: {
      employeeId: employee.id, leaveTypeId: leaveType.id,
      fromDate: ctx.from, toDate: ctx.to,
      days: new Prisma.Decimal(ctx.days.toFixed(1)),
      reason: input.reason,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'leave_requested', entityType: 'leave_request', entityId: row.id,
    after: { employeeId: employee.id, fromDate: input.fromDate, toDate: input.toDate, days: ctx.days },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

async function assertLeaveActorAccess(actor: Actor, leave: { employee: { departmentId: string } }) {
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  const mgr = actor.grants.find((g) => g.role === 'MANAGER');
  if (isHr) return;
  if (mgr?.scopeDepartmentId && mgr.scopeDepartmentId === leave.employee.departmentId) return;
  throw AppError.forbidden('Not authorized to decide leave for this employee');
}

export async function managerDecide(
  requestId: string,
  decision: 'APPROVED' | 'REJECTED',
  actor: Actor,
  meta: AuditMeta,
) {
  const prisma = getPrisma();
  const row = await prisma.leaveRequest.findUnique({ where: { id: requestId }, include: { employee: true } });
  if (!row) throw AppError.notFound('Leave request not found');
  await assertLeaveActorAccess(actor, row);
  const next: LeaveStatus = decision === 'APPROVED' ? 'MANAGER_APPROVED' : 'REJECTED';
  assertLeaveTransition(row.status, next, hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']) ? 'HR' : 'MANAGER');

  const updated = await prisma.leaveRequest.updateMany({
    where: { id: requestId, status: row.status },
    data: { status: next, managerApprovedBy: decision === 'APPROVED' ? meta.actorUserId : null },
  });
  if (updated.count !== 1) throw AppError.conflict('Leave request changed concurrently');
  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: 'leave_manager_decision', entityType: 'leave_request', entityId: requestId,
    before: { status: row.status }, after: { status: next },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  return prisma.leaveRequest.findUniqueOrThrow({ where: { id: requestId } });
}

/** Final approval atomically decrements balance and creates LEAVE attendance days. */
export async function hrDecide(
  requestId: string,
  decision: 'APPROVED' | 'REJECTED',
  actor: Actor,
  meta: AuditMeta,
) {
  const prisma = getPrisma();
  const row = await prisma.leaveRequest.findUnique({
    where: { id: requestId }, include: { employee: true, leaveType: true },
  });
  if (!row) throw AppError.notFound('Leave request not found');
  const next: LeaveStatus = decision === 'APPROVED' ? 'HR_APPROVED' : 'REJECTED';
  assertLeaveTransition(row.status, next, 'HR');

  const fromKey = row.fromDate.toISOString().slice(0, 10);
  const toKey = row.toDate.toISOString().slice(0, 10);
  const ctx = await workingDaysContext(fromKey, toKey);
  const daysDecimal = new Prisma.Decimal(ctx.days.toFixed(1));

  await prisma.$transaction(async (tx) => {
    const updated = await tx.leaveRequest.updateMany({
      where: { id: requestId, status: row.status },
      data: { status: next, hrApprovedBy: decision === 'APPROVED' ? meta.actorUserId : null },
    });
    if (updated.count !== 1) throw AppError.conflict('Leave request changed concurrently');

    if (decision !== 'APPROVED') return;

    if (row.leaveType.isPaid) {
      const year = Number(fromKey.slice(0, 4));
      const balance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: { employeeId: row.employeeId, leaveTypeId: row.leaveTypeId, year },
        },
      });
      if (!balance) throw AppError.conflict('Leave balance record missing');
      const affected = await tx.$executeRaw`
        UPDATE "LeaveBalance"
        SET "used" = "used" + ${daysDecimal}
        WHERE "id" = ${balance.id} AND ("opening" - "used") >= ${daysDecimal}
      `;
      if (affected !== 1) throw AppError.conflict('Insufficient leave balance');
    }

    for (const dateKey of eachIstDate(fromKey, toKey)) {
      if (ctx.weeklyOffDays.includes(new Date(`${dateKey}T00:00:00.000Z`).getUTCDay())) continue;
      if (ctx.holidayDates.has(dateKey)) continue;
      const workDate = istDateAsUtcDate(dateKey);
      await tx.attendanceDay.upsert({
        where: { employeeId_workDate: { employeeId: row.employeeId, workDate } },
        create: {
          employeeId: row.employeeId, workDate, status: 'LEAVE',
          source: 'leave', workedMinutes: 0, finalizedAt: new Date(),
        },
        update: {
          status: 'LEAVE', source: 'leave', workedMinutes: 0, finalizedAt: new Date(),
          isCorrected: false,
        },
      });
    }
  });

  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: 'leave_hr_decision', entityType: 'leave_request', entityId: requestId,
    before: { status: row.status }, after: { status: next, days: ctx.days },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  return prisma.leaveRequest.findUniqueOrThrow({ where: { id: requestId } });
}

/** Cancellation refunds paid leave balance and removes leave-generated attendance rows. */
export async function cancelLeave(requestId: string, actor: Actor, meta: AuditMeta) {
  const prisma = getPrisma();
  const row = await prisma.leaveRequest.findUnique({
    where: { id: requestId }, include: { leaveType: true },
  });
  if (!row) throw AppError.notFound('Leave request not found');
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  if (!isHr && row.employeeId !== actor.employeeId) throw AppError.forbidden('Not your leave request');
  assertLeaveTransition(row.status, 'CANCELLED', isHr ? 'HR' : 'REQUESTER');

  const fromKey = row.fromDate.toISOString().slice(0, 10);
  const days = Number(row.days.toString());
  await prisma.$transaction(async (tx) => {
    const updated = await tx.leaveRequest.updateMany({
      where: { id: requestId, status: row.status },
      data: { status: 'CANCELLED' },
    });
    if (updated.count !== 1) throw AppError.conflict('Leave request changed concurrently');
    if (row.status === 'HR_APPROVED' && row.leaveType.isPaid) {
      const balance = await tx.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_year: {
            employeeId: row.employeeId, leaveTypeId: row.leaveTypeId, year: Number(fromKey.slice(0, 4)),
          },
        },
      });
      if (balance) {
        await tx.$executeRaw`
          UPDATE "LeaveBalance"
          SET "used" = GREATEST(0, "used" - ${new Prisma.Decimal(days.toFixed(1))})
          WHERE "id" = ${balance.id}
        `;
      }
    }
    // Do not delete AttendanceDay rows: corrections may reference them. Clear the
    // leave status instead so worker re-finalization can recompute from raw punches.
    await tx.attendanceDay.updateMany({
      where: {
        employeeId: row.employeeId,
        source: 'leave',
        isCorrected: false,
        // AttendanceDay.workDate is @db.Date (date-only): compare with UTC-midnight
        // date values whose UTC calendar component equals the IST business date.
        workDate: {
          gte: istDateAsUtcDate(fromKey),
          lte: istDateAsUtcDate(row.toDate.toISOString().slice(0, 10)),
        },
      },
      data: { status: 'ABSENT', source: 'manual', finalizedAt: new Date() },
    });
  });

  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: 'leave_cancelled', entityType: 'leave_request', entityId: requestId,
    before: { status: row.status }, after: { status: 'CANCELLED' },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  return prisma.leaveRequest.findUniqueOrThrow({ where: { id: requestId } });
}
