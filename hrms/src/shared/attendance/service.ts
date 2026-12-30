import {
  Prisma,
  type AttendanceRequestStatus,
  type AttendanceRequestType,
  type AttendanceStatus,
  type HrmsRole,
} from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../prisma.js';
import { AppError } from '../errors.js';
import { recordAudit } from '../audit.js';
import { hasRole, highestRole, type Actor } from '../rbac.js';
import { enqueueNotification } from '../notifications.js';
import { logger } from '../logger.js';
import {
  assertDateKey,
  istDateAsUtcDate,
  istDateEndUtcExclusive,
  istDateKey,
  istDateStartUtc,
  istTimeHm,
  istWeekday,
  parseHm,
} from '../time.js';
import { eachIstDate } from '../leave.js';
import {
  computeAttendanceFromTimes,
  isWithinSubmissionWindow,
  submissionDeadlineUtc,
  submissionWindowInfo,
  type ShiftLike,
  type SubmissionWindow,
} from '../attendance.js';

export const attendanceRequestTypeSchema = z.enum([
  'COMPLETE_ATTENDANCE',
  'MISSED_CHECK_IN',
  'MISSED_CHECK_OUT',
  'ATTENDANCE_CORRECTION',
]);
export const attendanceRequestStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED']);

const dateKeySchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((value) => {
  try {
    assertDateKey(value);
    return true;
  } catch {
    return false;
  }
}, 'Enter a valid calendar date');

const timeHmSchema = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:mm (IST)');

export const submitAttendanceRequestSchema = z.object({
  requestType: attendanceRequestTypeSchema,
  attendanceDate: dateKeySchema,
  checkInTime: timeHmSchema,
  checkOutTime: timeHmSchema,
  reason: z.string().trim().min(5, 'Reason is required (minimum 5 characters)').max(500),
  attachmentDocumentId: z.string().min(1).max(64).optional(),
}).strict();

export const attendanceDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  reason: z.string().trim().max(500).optional(),
  approvedCheckInTime: timeHmSchema.optional(),
  approvedCheckOutTime: timeHmSchema.optional(),
  payrollOverride: z.boolean().optional(),
  payrollOverrideReason: z.string().trim().max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.decision === 'REJECTED' && (!value.reason || value.reason.length < 3)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'Rejection reason is required' });
  }
  if (value.decision !== 'APPROVED' && (value.approvedCheckInTime || value.approvedCheckOutTime)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['approvedCheckInTime'], message: 'Approved times apply only to approvals' });
  }
  if (
    value.approvedCheckInTime && value.approvedCheckOutTime
    && value.approvedCheckInTime === value.approvedCheckOutTime
  ) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['approvedCheckOutTime'], message: 'Approved check-out time must differ from approved check-in time' });
  }
  if (value.decision !== 'APPROVED' && value.payrollOverride) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['payrollOverride'], message: 'Payroll override applies only to approvals' });
  }
  if (value.payrollOverride && (!value.payrollOverrideReason || value.payrollOverrideReason.length < 10)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['payrollOverrideReason'], message: 'Payroll override reason is required (min 10 chars)' });
  }
});

export const attendanceListQuerySchema = z.object({
  employee: z.string().trim().max(120).optional(),
  employeeId: z.string().min(1).max(64).optional(),
  departmentId: z.string().min(1).max(64).optional(),
  date: dateKeySchema.optional(),
  from: dateKeySchema.optional(),
  to: dateKeySchema.optional(),
  submittedFrom: dateKeySchema.optional(),
  submittedTo: dateKeySchema.optional(),
  type: attendanceRequestTypeSchema.optional(),
  status: attendanceRequestStatusSchema.optional(),
  approver: z.string().trim().max(120).optional(),
  approverId: z.string().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export type AttendanceListQuery = z.infer<typeof attendanceListQuerySchema>;

export interface AttendanceMeta {
  actor: Actor;
  ipAddress?: string | null;
  requestId?: string | null;
  /** Server-injected clock for deterministic tests only; never accepted from clients. */
  now?: Date;
}

type ShiftRow = ShiftLike & { id: string; effectiveFrom: Date; isActive: boolean };
type RequestLike = {
  id: string;
  employeeId: string;
  requestType: AttendanceRequestType;
  attendanceDate: Date;
  requestedCheckInUtc: Date;
  requestedCheckOutUtc: Date;
  reason: string;
  attachmentDocumentId: string | null;
  status: AttendanceRequestStatus;
  computedStatus: AttendanceStatus;
  computedWorkedMinutes: number;
  computedOvertimeMinutes: number;
  approvedCheckInUtc: Date | null;
  approvedCheckOutUtc: Date | null;
  approvedStatus: AttendanceStatus | null;
  approvedWorkedMinutes: number | null;
  approvedOvertimeMinutes: number | null;
  isPartiallyApproved: boolean;
  windowDeadlineUtc: Date;
  submittedBy: string;
  submittedAt: Date;
  decidedBy: string | null;
  decidedByRole: HrmsRole | null;
  decidedAt: Date | null;
  decisionReason: string | null;
  payrollOverride: boolean;
  payrollOverrideReason: string | null;
  createdAt: Date;
};

const dayAuditSelect = {
  id: true,
  workDate: true,
  status: true,
  workedMinutes: true,
  overtimeMinutes: true,
  firstInUtc: true,
  lastOutUtc: true,
  source: true,
  isCorrected: true,
  finalizedAt: true,
} as const;

type DayAuditRow = Prisma.AttendanceDayGetPayload<{ select: typeof dayAuditSelect }>;

const requestSelect = {
  id: true,
  employeeId: true,
  requestType: true,
  attendanceDate: true,
  requestedCheckInUtc: true,
  requestedCheckOutUtc: true,
  reason: true,
  attachmentDocumentId: true,
  status: true,
  computedStatus: true,
  computedWorkedMinutes: true,
  computedOvertimeMinutes: true,
  approvedCheckInUtc: true,
  approvedCheckOutUtc: true,
  approvedStatus: true,
  approvedWorkedMinutes: true,
  approvedOvertimeMinutes: true,
  isPartiallyApproved: true,
  windowDeadlineUtc: true,
  submittedBy: true,
  submittedAt: true,
  decidedBy: true,
  decidedByRole: true,
  decidedAt: true,
  decisionReason: true,
  payrollOverride: true,
  payrollOverrideReason: true,
  createdAt: true,
} as const;

function dateKeyOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDaysKey(dateKey: string, delta: number): string {
  const d = new Date(`${dateKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function dayAuditValue(day: DayAuditRow): Record<string, unknown> {
  return {
    id: day.id,
    attendanceDate: dateKeyOf(day.workDate),
    status: day.status,
    workedMinutes: day.workedMinutes,
    overtimeMinutes: day.overtimeMinutes,
    firstInUtc: day.firstInUtc?.toISOString() ?? null,
    lastOutUtc: day.lastOutUtc?.toISOString() ?? null,
    source: day.source,
    isCorrected: day.isCorrected,
    finalizedAt: day.finalizedAt?.toISOString() ?? null,
  };
}

function jsonOrNull(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  if (value === null || value === undefined) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

function sanitizeRequest(row: RequestLike) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    requestType: row.requestType,
    attendanceDate: dateKeyOf(row.attendanceDate),
    requestedCheckInUtc: row.requestedCheckInUtc.toISOString(),
    requestedCheckOutUtc: row.requestedCheckOutUtc.toISOString(),
    reason: row.reason,
    attachmentDocumentId: row.attachmentDocumentId,
    status: row.status,
    computedStatus: row.computedStatus,
    computedWorkedMinutes: row.computedWorkedMinutes,
    computedOvertimeMinutes: row.computedOvertimeMinutes,
    approvedCheckInUtc: (row.approvedCheckInUtc ?? (row.status === 'APPROVED' ? row.requestedCheckInUtc : null))?.toISOString() ?? null,
    approvedCheckOutUtc: (row.approvedCheckOutUtc ?? (row.status === 'APPROVED' ? row.requestedCheckOutUtc : null))?.toISOString() ?? null,
    approvedStatus: row.approvedStatus ?? (row.status === 'APPROVED' ? row.computedStatus : null),
    approvedWorkedMinutes: row.approvedWorkedMinutes ?? (row.status === 'APPROVED' ? row.computedWorkedMinutes : null),
    approvedOvertimeMinutes: row.approvedOvertimeMinutes ?? (row.status === 'APPROVED' ? row.computedOvertimeMinutes : null),
    isPartiallyApproved: row.isPartiallyApproved,
    windowDeadlineUtc: row.windowDeadlineUtc.toISOString(),
    submittedBy: row.submittedBy,
    submittedAt: row.submittedAt.toISOString(),
    decidedBy: row.decidedBy,
    decidedByRole: row.decidedByRole,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionReason: row.decisionReason,
    payrollOverride: row.payrollOverride,
    payrollOverrideReason: row.payrollOverrideReason,
    createdAt: row.createdAt.toISOString(),
  };
}

function sanitizeDay(day: {
  workDate: Date; status: AttendanceStatus; workedMinutes: number; overtimeMinutes: number;
  source: string; isCorrected: boolean; firstInUtc: Date | null; lastOutUtc: Date | null;
}) {
  return {
    attendanceDate: dateKeyOf(day.workDate),
    status: day.status,
    workedMinutes: day.workedMinutes,
    overtimeMinutes: day.overtimeMinutes,
    source: day.source,
    isCorrected: day.isCorrected,
    firstInUtc: day.firstInUtc?.toISOString() ?? null,
    lastOutUtc: day.lastOutUtc?.toISOString() ?? null,
  };
}

function sanitizeWindow(w: SubmissionWindow) {
  return {
    attendanceDate: w.attendanceDate,
    deadlineUtc: w.deadlineUtc.toISOString(),
    remainingSeconds: w.remainingSeconds,
    approaching: w.approaching,
  };
}

/** Resolve requested IST check-in/check-out wall-clock times to UTC instants for the business date. */
export function resolveRequestedTimesUtc(dateKey: string, checkInTime: string, checkOutTime: string) {
  assertDateKey(dateKey);
  if (checkInTime === checkOutTime) throw AppError.badRequest('Check-out time must differ from check-in time');
  const dayStart = istDateStartUtc(dateKey);
  const checkInUtc = new Date(dayStart.getTime() + parseHm(checkInTime) * 60_000);
  let checkOutUtc = new Date(dayStart.getTime() + parseHm(checkOutTime) * 60_000);
  if (checkOutUtc.getTime() <= checkInUtc.getTime()) {
    checkOutUtc = new Date(checkOutUtc.getTime() + 24 * 3600_000);
  }
  if (checkOutUtc.getTime() - checkInUtc.getTime() > 24 * 3600_000) {
    throw AppError.badRequest('Requested work duration cannot exceed 24 hours');
  }
  return { checkInUtc, checkOutUtc };
}

export function pickShiftForDate<T extends ShiftRow>(
  shifts: T[],
  employeeShiftId: string | null,
  dateKey: string,
): T | null {
  const workDate = istDateAsUtcDate(dateKey);
  if (employeeShiftId) {
    return shifts.find((s) => s.id === employeeShiftId && s.isActive && s.effectiveFrom <= workDate) ?? null;
  }
  return shifts
    .filter((s) => s.isActive && s.effectiveFrom <= workDate)
    .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0] ?? null;
}

export interface AttendanceWindowResult {
  openWindows: SubmissionWindow[];
  expired: SubmissionWindow[];
  expiredWindows: number;
}

export function computeAttendanceWindows(input: {
  employee: { shiftId: string | null; joiningDate: Date };
  shifts: ShiftRow[];
  holidayKeys: Set<string>;
  requests: Array<{ attendanceDate: Date; status: string }>;
  now: Date;
  fromKey: string;
  toKey: string;
}): AttendanceWindowResult {
  const todayKey = istDateKey(input.now);
  const joinKey = dateKeyOf(input.employee.joiningDate);
  const startKey = input.fromKey > joinKey ? input.fromKey : joinKey;
  const endKey = input.toKey < todayKey ? input.toKey : todayKey;
  const openWindows: SubmissionWindow[] = [];
  const expired: SubmissionWindow[] = [];
  if (startKey > endKey) return { openWindows, expired, expiredWindows: 0 };

  const statusesByDate = new Map<string, string[]>();
  for (const r of input.requests) {
    const key = dateKeyOf(r.attendanceDate);
    const list = statusesByDate.get(key) ?? [];
    list.push(r.status);
    statusesByDate.set(key, list);
  }

  for (const dayKey of eachIstDate(startKey, endKey)) {
    const shift = pickShiftForDate(input.shifts, input.employee.shiftId, dayKey);
    if (!shift) continue;
    if (shift.weeklyOffDays.includes(istWeekday(dayKey))) continue;
    if (input.holidayKeys.has(dayKey)) continue;
    const deadline = submissionDeadlineUtc(shift, dayKey);
    const statuses = statusesByDate.get(dayKey) ?? [];
    if (isWithinSubmissionWindow(deadline, input.now)) {
      if (statuses.includes('PENDING') || statuses.includes('APPROVED')) continue;
      openWindows.push(submissionWindowInfo(dayKey, deadline, input.now));
    } else if (statuses.length === 0) {
      const info = submissionWindowInfo(dayKey, deadline, input.now);
      expired.push(info);
    }
  }
  openWindows.sort((a, b) => a.remainingSeconds - b.remainingSeconds);
  return { openWindows, expired, expiredWindows: expired.length };
}

async function queueAttendanceNotificationSafe(input: {
  eventId: string;
  userId: string;
  title: string;
  body: string;
}): Promise<void> {
  try {
    await enqueueNotification({ ...input, kind: 'ATTENDANCE_UPDATE' });
  } catch (err) {
    logger.warn({ err, eventId: input.eventId }, 'Attendance notification could not be queued');
  }
}

async function notifyAdminsOfPendingRequest(requestId: string, dateKey: string): Promise<void> {
  try {
    const admins = await getPrisma().user.findMany({
      where: {
        isActive: true,
        grants: { some: { revokedAt: null, role: { in: ['HR_ADMIN', 'SUPER_ADMIN'] } } },
      },
      select: { id: true },
      take: 100,
    });
    for (const admin of admins) {
      await queueAttendanceNotificationSafe({
        eventId: `attendance-pending:${requestId}:${admin.id}`,
        userId: admin.id,
        title: 'New attendance request pending review',
        body: `An attendance request for ${dateKey} is waiting for HR/Owner review.`,
      });
    }
  } catch (err) {
    logger.warn({ err, requestId }, 'Pending attendance admin notifications could not be prepared');
  }
}

export async function submitAttendanceRequest(
  rawInput: z.infer<typeof submitAttendanceRequestSchema>,
  meta: AttendanceMeta,
) {
  const input = submitAttendanceRequestSchema.parse(rawInput);
  const actor = meta.actor;
  if (!actor.employeeId) {
    throw new AppError(403, 'EMPLOYEE_LINK_REQUIRED', 'No employee profile is linked to this account');
  }
  const now = meta.now ?? new Date();
  const prisma = getPrisma();
  const workDate = istDateAsUtcDate(input.attendanceDate);
  const employee = await prisma.employee.findFirst({
    where: { id: actor.employeeId, deletedAt: null },
    select: { id: true, userId: true, joiningDate: true, shiftId: true, status: true },
  });
  if (!employee) throw AppError.notFound('Employee profile not found');
  const joiningKey = dateKeyOf(employee.joiningDate);
  if (input.attendanceDate < joiningKey) {
    throw AppError.badRequest('Attendance date cannot be before the joining date');
  }
  if (input.attendanceDate > istDateKey(now)) {
    throw AppError.badRequest('Attendance date cannot be in the future');
  }

  const shifts = await prisma.shift.findMany({
    where: { isActive: true },
    orderBy: [{ effectiveFrom: 'desc' }, { name: 'asc' }],
  });
  const shift = pickShiftForDate(shifts, employee.shiftId, input.attendanceDate);
  if (!shift) {
    throw new AppError(409, 'SHIFT_NOT_CONFIGURED', 'No active shift is configured for this attendance date');
  }
  const holiday = await prisma.holiday.findUnique({ where: { date: workDate }, select: { id: true } });
  const deadline = submissionDeadlineUtc(shift, input.attendanceDate);
  if (!isWithinSubmissionWindow(deadline, now)) {
    await recordAudit(prisma, {
      actorUserId: actor.userId,
      actorRole: highestRole(actor) ?? 'EMPLOYEE',
      action: 'attendance_submission_window_expired',
      entityType: 'attendance_request',
      entityId: null,
      after: {
        attendanceDate: input.attendanceDate,
        requestType: input.requestType,
        deadlineUtc: deadline.toISOString(),
      },
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
    });
    throw new AppError(
      422,
      'SUBMISSION_WINDOW_EXPIRED',
      'The 48-hour submission window for this attendance date has closed',
      { attendanceDate: input.attendanceDate, deadlineUtc: deadline.toISOString() },
    );
  }

  const { checkInUtc, checkOutUtc } = resolveRequestedTimesUtc(
    input.attendanceDate,
    input.checkInTime,
    input.checkOutTime,
  );
  let computed;
  try {
    computed = computeAttendanceFromTimes({
      dateKey: input.attendanceDate,
      checkInUtc,
      checkOutUtc,
      shift,
      isHoliday: Boolean(holiday),
    });
  } catch (err) {
    throw AppError.badRequest(err instanceof Error ? err.message : 'Invalid requested times');
  }

  const pending = await prisma.attendanceRequest.findFirst({
    where: { employeeId: employee.id, attendanceDate: workDate, status: 'PENDING' },
    select: { id: true },
  });
  if (pending) throw AppError.conflict('A pending attendance request already exists for this date');

  if (input.attachmentDocumentId) {
    const doc = await prisma.document.findFirst({
      where: { id: input.attachmentDocumentId, employeeId: employee.id, kind: 'ATTENDANCE_EVIDENCE' },
      select: { id: true },
    });
    if (!doc) throw AppError.badRequest('Attachment not found');
    const reused = await prisma.attendanceRequest.findFirst({
      where: { attachmentDocumentId: doc.id },
      select: { id: true },
    });
    if (reused) throw AppError.conflict('Attachment is already linked to another request');
  }

  let created: RequestLike;
  try {
    created = await prisma.$transaction(async (tx) => {
      const existingDay = await tx.attendanceDay.findUnique({
        where: { employeeId_workDate: { employeeId: employee.id, workDate } },
        select: dayAuditSelect,
      });
      const row = await tx.attendanceRequest.create({
        data: {
          employeeId: employee.id,
          requestType: input.requestType,
          attendanceDate: workDate,
          requestedCheckInUtc: checkInUtc,
          requestedCheckOutUtc: checkOutUtc,
          reason: input.reason,
          attachmentDocumentId: input.attachmentDocumentId ?? null,
          computedStatus: computed.status,
          computedWorkedMinutes: computed.workedMinutes,
          computedOvertimeMinutes: computed.overtimeMinutes,
          windowDeadlineUtc: deadline,
          submittedBy: actor.userId,
          submittedAt: now,
          createdAt: now,
        },
        select: requestSelect,
      });
      await tx.attendanceAuditLog.create({
        data: {
          requestId: row.id,
          employeeId: employee.id,
          action: 'SUBMITTED',
          submittedBy: actor.userId,
          actorUserId: actor.userId,
          actorRole: highestRole(actor) ?? 'EMPLOYEE',
          attendanceDate: workDate,
          originalValuesJson: jsonOrNull(existingDay ? dayAuditValue(existingDay) : null),
          requestedTimesJson: {
            checkInUtc: checkInUtc.toISOString(),
            checkOutUtc: checkOutUtc.toISOString(),
          },
          reason: input.reason,
          ipAddress: meta.ipAddress ?? null,
          createdAt: now,
        },
      });
      return row;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw AppError.conflict('A pending attendance request already exists for this date');
    }
    throw err;
  }

  await recordAudit(prisma, {
    actorUserId: actor.userId,
    actorRole: highestRole(actor) ?? 'EMPLOYEE',
    action: 'attendance_request_submitted',
    entityType: 'attendance_request',
    entityId: created.id,
    after: {
      employeeId: employee.id,
      attendanceDate: input.attendanceDate,
      requestType: input.requestType,
      computedStatus: computed.status,
      attachment: Boolean(input.attachmentDocumentId),
    },
    ipAddress: meta.ipAddress,
    requestId: meta.requestId,
  });

  await queueAttendanceNotificationSafe({
    eventId: `attendance-submitted:${created.id}`,
    userId: employee.userId ?? actor.userId,
    title: 'Attendance request submitted',
    body: `Your attendance request for ${input.attendanceDate} is pending HR/Owner approval.`,
  });
  await notifyAdminsOfPendingRequest(created.id, input.attendanceDate);

  return sanitizeRequest(created);
}

export async function decideAttendanceRequest(
  requestId: string,
  rawInput: z.infer<typeof attendanceDecisionSchema>,
  meta: AttendanceMeta,
) {
  const input = attendanceDecisionSchema.parse(rawInput);
  const actor = meta.actor;
  if (!hasRole(actor, ['HR_ADMIN', 'SUPER_ADMIN'])) {
    throw AppError.forbidden('Only an active HR Admin or Owner can decide attendance requests');
  }
  const decisionRole = highestRole(actor) ?? 'HR_ADMIN';
  const now = meta.now ?? new Date();
  const prisma = getPrisma();
  const request = await prisma.attendanceRequest.findUnique({
    where: { id: requestId },
    include: { employee: { select: { id: true, userId: true, shiftId: true } } },
  });
  if (!request) throw AppError.notFound('Attendance request not found');

  if ((actor.employeeId && actor.employeeId === request.employeeId) || actor.userId === request.submittedBy) {
    throw AppError.forbidden('You cannot decide your own attendance request');
  }
  if (request.status !== 'PENDING') {
    throw AppError.conflict('Attendance request has already been decided');
  }

  const decision = input.decision;
  const rejectionReason = decision === 'REJECTED' ? input.reason!.trim() : null;
  const approvalNote = decision === 'APPROVED' ? (input.reason?.trim() || null) : null;

  let payrollProtected = false;
  let payrollOverride = false;
  if (decision === 'APPROVED') {
    const periodMonth = dateKeyOf(request.attendanceDate).slice(0, 7);
    const run = await prisma.payrollRun.findUnique({
      where: { periodMonth },
      select: { status: true },
    });
    payrollProtected = Boolean(run && run.status !== 'DRAFT');
    if (payrollProtected) {
      if (!hasRole(actor, ['SUPER_ADMIN'])) {
        throw AppError.forbidden('Owner authorization is required to change attendance for a finalized payroll period');
      }
      if (input.payrollOverride !== true) {
        throw new AppError(
          409,
          'PAYROLL_PROTECTED',
          'Payroll for this month is finalized; an explicit Owner override with a reason is required',
          { payrollPeriod: periodMonth, payrollStatus: run!.status },
        );
      }
      if (!input.payrollOverrideReason || input.payrollOverrideReason.trim().length < 10) {
        throw AppError.badRequest('A payroll override reason (min 10 characters) is required');
      }
      payrollOverride = true;
    }
  }

  const attendanceDateKey = dateKeyOf(request.attendanceDate);
  let approvedCheckInUtc = request.requestedCheckInUtc;
  let approvedCheckOutUtc = request.requestedCheckOutUtc;
  let approvedStatus: AttendanceStatus = request.computedStatus;
  let approvedWorkedMinutes = request.computedWorkedMinutes;
  let approvedOvertimeMinutes = request.computedOvertimeMinutes;
  let isPartiallyApproved = false;

  if (
    decision === 'APPROVED'
    && (input.approvedCheckInTime !== undefined || input.approvedCheckOutTime !== undefined)
  ) {
    const submittedInTime = istTimeHm(request.requestedCheckInUtc);
    const submittedOutTime = istTimeHm(request.requestedCheckOutUtc);
    const nextInTime = input.approvedCheckInTime ?? submittedInTime;
    const nextOutTime = input.approvedCheckOutTime ?? submittedOutTime;
    let resolved: { checkInUtc: Date; checkOutUtc: Date };
    try {
      resolved = resolveRequestedTimesUtc(attendanceDateKey, nextInTime, nextOutTime);
    } catch (err) {
      throw AppError.badRequest(err instanceof Error ? err.message : 'Invalid approved times');
    }
    const timesChanged = resolved.checkInUtc.getTime() !== request.requestedCheckInUtc.getTime()
      || resolved.checkOutUtc.getTime() !== request.requestedCheckOutUtc.getTime();
    if (timesChanged) {
      const shifts = await prisma.shift.findMany({
        where: { isActive: true },
        orderBy: [{ effectiveFrom: 'desc' }, { name: 'asc' }],
      });
      const shift = pickShiftForDate(shifts, request.employee.shiftId, attendanceDateKey);
      if (!shift) {
        throw new AppError(409, 'SHIFT_NOT_CONFIGURED', 'No active shift is configured for this attendance date');
      }
      const holiday = await prisma.holiday.findUnique({
        where: { date: request.attendanceDate },
        select: { id: true },
      });
      let computed: { status: AttendanceStatus; workedMinutes: number; overtimeMinutes: number };
      try {
        computed = computeAttendanceFromTimes({
          dateKey: attendanceDateKey,
          checkInUtc: resolved.checkInUtc,
          checkOutUtc: resolved.checkOutUtc,
          shift,
          isHoliday: Boolean(holiday),
        });
      } catch (err) {
        throw AppError.badRequest(err instanceof Error ? err.message : 'Invalid approved times');
      }
      approvedCheckInUtc = resolved.checkInUtc;
      approvedCheckOutUtc = resolved.checkOutUtc;
      approvedStatus = computed.status;
      approvedWorkedMinutes = computed.workedMinutes;
      approvedOvertimeMinutes = computed.overtimeMinutes;
      isPartiallyApproved = true;
    }
  }

  let decided: { request: RequestLike; day: DayAuditRow | null };
  try {
    decided = await prisma.$transaction(async (tx) => {
      const existingDay = await tx.attendanceDay.findUnique({
        where: { employeeId_workDate: { employeeId: request.employeeId, workDate: request.attendanceDate } },
        select: dayAuditSelect,
      });
      const updated = await tx.attendanceRequest.updateMany({
        where: { id: requestId, status: 'PENDING' },
        data: {
          status: decision,
          decidedBy: actor.userId,
          decidedByRole: decisionRole,
          decidedAt: now,
          decisionReason: approvalNote ?? rejectionReason,
          payrollOverride,
          payrollOverrideReason: payrollOverride ? input.payrollOverrideReason!.trim() : null,
          approvedCheckInUtc: decision === 'APPROVED' ? approvedCheckInUtc : null,
          approvedCheckOutUtc: decision === 'APPROVED' ? approvedCheckOutUtc : null,
          approvedStatus: decision === 'APPROVED' ? approvedStatus : null,
          approvedWorkedMinutes: decision === 'APPROVED' ? approvedWorkedMinutes : null,
          approvedOvertimeMinutes: decision === 'APPROVED' ? approvedOvertimeMinutes : null,
          isPartiallyApproved: decision === 'APPROVED' && isPartiallyApproved,
        },
      });
      if (updated.count !== 1) throw AppError.conflict('Attendance request has already been decided');

      let updatedDay: DayAuditRow | null = null;
      if (decision === 'APPROVED') {
        const dayData = {
          firstInUtc: approvedCheckInUtc,
          lastOutUtc: approvedCheckOutUtc,
          workedMinutes: approvedWorkedMinutes,
          overtimeMinutes: approvedOvertimeMinutes,
          status: approvedStatus,
          source: 'attendance_request',
          finalizedAt: now,
        };
        updatedDay = existingDay
          ? await tx.attendanceDay.update({
            where: { id: existingDay.id },
            data: { ...dayData, isCorrected: true },
            select: dayAuditSelect,
          })
          : await tx.attendanceDay.create({
            data: {
              employeeId: request.employeeId,
              workDate: request.attendanceDate,
              ...dayData,
              isCorrected: request.requestType === 'ATTENDANCE_CORRECTION',
            },
            select: dayAuditSelect,
          });
      }

      await tx.attendanceAuditLog.create({
        data: {
          requestId,
          employeeId: request.employeeId,
          action: decision === 'REJECTED'
            ? 'REJECTED'
            : isPartiallyApproved
              ? (payrollOverride ? 'APPROVED_PARTIAL_PAYROLL_OVERRIDE' : 'APPROVED_PARTIAL')
              : payrollOverride ? 'APPROVED_PAYROLL_OVERRIDE' : 'APPROVED',
          submittedBy: request.submittedBy,
          actorUserId: actor.userId,
          actorRole: decisionRole,
          attendanceDate: request.attendanceDate,
          originalValuesJson: jsonOrNull(existingDay ? dayAuditValue(existingDay) : null),
          requestedTimesJson: {
            checkInUtc: request.requestedCheckInUtc.toISOString(),
            checkOutUtc: request.requestedCheckOutUtc.toISOString(),
          },
          reason: request.reason,
          approverUserId: actor.userId,
          approverRole: decisionRole,
          decisionAt: now,
          rejectionReason,
          updatedValuesJson: jsonOrNull(updatedDay ? dayAuditValue(updatedDay) : null),
          ipAddress: meta.ipAddress ?? null,
          createdAt: now,
        },
      });
      const row = await tx.attendanceRequest.findUniqueOrThrow({
        where: { id: requestId },
        select: requestSelect,
      });
      return { request: row, day: updatedDay };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      throw AppError.conflict('Attendance request was already decided');
    }
    throw err;
  }

  await recordAudit(prisma, {
    actorUserId: actor.userId,
    actorRole: decisionRole,
    action: decision === 'APPROVED' ? 'attendance_request_approved' : 'attendance_request_rejected',
    entityType: 'attendance_request',
    entityId: requestId,
    before: { status: 'PENDING' },
    after: {
      status: decision,
      employeeId: request.employeeId,
      attendanceDate: attendanceDateKey,
      payrollProtected,
      payrollOverride,
      payrollOverrideReason: payrollOverride ? input.payrollOverrideReason!.trim() : null,
      isPartiallyApproved: decision === 'APPROVED' && isPartiallyApproved,
      approvedCheckInUtc: decision === 'APPROVED' ? approvedCheckInUtc.toISOString() : null,
      approvedCheckOutUtc: decision === 'APPROVED' ? approvedCheckOutUtc.toISOString() : null,
      approvedStatus: decision === 'APPROVED' ? approvedStatus : null,
      approvedWorkedMinutes: decision === 'APPROVED' ? approvedWorkedMinutes : null,
      rejectionReason: rejectionReason ? '[RECORDED]' : null,
    },
    ipAddress: meta.ipAddress,
    requestId: meta.requestId,
  });

  await queueAttendanceNotificationSafe({
    eventId: `attendance-decision:${requestId}`,
    userId: request.employee.userId ?? request.submittedBy,
    title: decision === 'APPROVED'
      ? (isPartiallyApproved ? 'Attendance request partially approved' : 'Attendance request approved')
      : 'Attendance request rejected',
    body: decision === 'APPROVED'
      ? (isPartiallyApproved
        ? `Your attendance request for ${attendanceDateKey} was approved for ${istTimeHm(approvedCheckInUtc)}-${istTimeHm(approvedCheckOutUtc)} IST only.`
        : `Your attendance request for ${attendanceDateKey} was approved.`)
      : `Your attendance request for ${attendanceDateKey} was rejected. Open Swift Workforce to view the reason.`,
  });

  return {
    request: sanitizeRequest(decided.request),
    attendanceDay: decided.day ? sanitizeDay({
      workDate: decided.request.attendanceDate,
      status: decided.day.status,
      workedMinutes: decided.day.workedMinutes,
      overtimeMinutes: decided.day.overtimeMinutes,
      source: decided.day.source,
      isCorrected: decided.day.isCorrected,
      firstInUtc: decided.day.firstInUtc,
      lastOutUtc: decided.day.lastOutUtc,
    }) : null,
  };
}

export async function getEmployeeAttendanceDashboard(actor: Actor, rawMonth?: string, meta?: { now?: Date }) {
  if (!actor.employeeId) {
    throw new AppError(403, 'EMPLOYEE_LINK_REQUIRED', 'No employee profile is linked to this account');
  }
  const now = meta?.now ?? new Date();
  const prisma = getPrisma();
  const todayKey = istDateKey(now);
  const monthKey = rawMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth) ? rawMonth : todayKey.slice(0, 7);
  const [yearStr, monthStr] = monthKey.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthStartKey = `${monthKey}-01`;
  const monthEndKey = `${monthKey}-${String(lastDay).padStart(2, '0')}`;
  const monthStart = istDateAsUtcDate(monthStartKey);
  const monthEnd = istDateAsUtcDate(monthEndKey);
  const todayStart = istDateAsUtcDate(todayKey);
  const windowFromKey = addDaysKey(todayKey, -7);
  const windowFrom = istDateAsUtcDate(windowFromKey);

  const employee = await prisma.employee.findFirst({
    where: { id: actor.employeeId, deletedAt: null },
    select: {
      id: true, employeeCode: true, fullName: true, joiningDate: true, shiftId: true, status: true,
      department: { select: { id: true, name: true } },
    },
  });
  if (!employee) throw AppError.notFound('Employee profile not found');

  const [
    monthDays, monthRequests, recentRequests, requestCounts, shifts, holidays, windowRequests, todayDay,
  ] = await Promise.all([
    prisma.attendanceDay.findMany({
      where: { employeeId: employee.id, workDate: { gte: monthStart, lte: monthEnd } },
      orderBy: { workDate: 'asc' },
      select: dayAuditSelect,
    }),
    prisma.attendanceRequest.findMany({
      where: { employeeId: employee.id, attendanceDate: { gte: monthStart, lte: monthEnd } },
      orderBy: { attendanceDate: 'desc' },
      select: requestSelect,
    }),
    prisma.attendanceRequest.findMany({
      where: { employeeId: employee.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: requestSelect,
    }),
    prisma.attendanceRequest.groupBy({
      by: ['status'],
      where: { employeeId: employee.id },
      _count: { _all: true },
    }),
    prisma.shift.findMany({
      where: { isActive: true },
      orderBy: [{ effectiveFrom: 'desc' }, { name: 'asc' }],
      select: { id: true, name: true, startTime: true, endTime: true, graceMinutes: true, breakMinutes: true, weeklyOffDays: true, effectiveFrom: true, isActive: true },
    }),
    prisma.holiday.findMany({
      where: { date: { gte: windowFrom, lte: todayStart } },
      select: { date: true },
    }),
    prisma.attendanceRequest.findMany({
      where: { employeeId: employee.id, attendanceDate: { gte: windowFrom, lte: todayStart } },
      select: { attendanceDate: true, status: true },
    }),
    prisma.attendanceDay.findUnique({
      where: { employeeId_workDate: { employeeId: employee.id, workDate: todayStart } },
      select: dayAuditSelect,
    }),
  ]);

  // Month summaries via SQL aggregation keep this bounded for large histories.
  const [statusGroups, totals] = await Promise.all([
    prisma.attendanceDay.groupBy({
      by: ['status'],
      where: { employeeId: employee.id, workDate: { gte: monthStart, lte: monthEnd } },
      _count: { _all: true },
    }),
    prisma.attendanceDay.aggregate({
      where: { employeeId: employee.id, workDate: { gte: monthStart, lte: monthEnd } },
      _sum: { workedMinutes: true, overtimeMinutes: true },
    }),
  ]);

  const holidayKeys = new Set(holidays.map((h) => dateKeyOf(h.date)));
  const windows = computeAttendanceWindows({
    employee,
    shifts,
    holidayKeys,
    requests: windowRequests,
    now,
    fromKey: windowFromKey,
    toKey: todayKey,
  });
  const byStatus: Record<string, number> = {};
  for (const group of statusGroups) byStatus[group.status] = group._count._all;
  const requestStatusCounts: Record<string, number> = {};
  for (const group of requestCounts) requestStatusCounts[group.status] = group._count._all;
  const presentDays = (byStatus.PRESENT ?? 0) + (byStatus.LATE ?? 0) + (byStatus.EARLY_DEPARTURE ?? 0);
  const approachingWindow = windows.openWindows.find((w) => w.approaching) ?? null;
  const todayShift = pickShiftForDate(shifts, employee.shiftId, todayKey);
  const serializeShiftRule = (shift: (typeof shifts)[number]) => ({
    id: shift.id,
    name: shift.name,
    startTime: shift.startTime,
    endTime: shift.endTime,
    graceMinutes: shift.graceMinutes,
    breakMinutes: shift.breakMinutes,
    weeklyOffDays: shift.weeklyOffDays,
    effectiveFrom: shift.effectiveFrom.toISOString(),
  });
  // Only expose shift rules that can apply to this employee (their assigned shift when set).
  const shiftRules = shifts
    .filter((shift) => (employee.shiftId ? shift.id === employee.shiftId : true))
    .map(serializeShiftRule);

  return {
    serverTime: now.toISOString(),
    todayKey,
    month: monthKey,
    employee: {
      id: employee.id,
      employeeCode: employee.employeeCode,
      fullName: employee.fullName,
      status: employee.status,
      department: employee.department,
    },
    shiftConfigured: Boolean(todayShift),
    todayShift: todayShift ? serializeShiftRule(todayShift) : null,
    shiftRules,
    today: todayDay ? sanitizeDay({ ...todayDay, workDate: todayStart }) : null,
    summary: {
      byStatus,
      presentDays,
      halfDays: byStatus.HALF_DAY ?? 0,
      absentDays: byStatus.ABSENT ?? 0,
      leaveDays: byStatus.LEAVE ?? 0,
      weeklyOffDays: byStatus.WEEKLY_OFF ?? 0,
      holidays: byStatus.HOLIDAY ?? 0,
      workedMinutes: totals._sum.workedMinutes ?? 0,
      overtimeMinutes: totals._sum.overtimeMinutes ?? 0,
    },
    requestCounts: {
      PENDING: requestStatusCounts.PENDING ?? 0,
      APPROVED: requestStatusCounts.APPROVED ?? 0,
      REJECTED: requestStatusCounts.REJECTED ?? 0,
    },
    calendarDays: monthDays.map((d) => sanitizeDay(d)),
    monthRequests: monthRequests.map(sanitizeRequest),
    recentRequests: recentRequests.map(sanitizeRequest),
    openWindows: windows.openWindows.map(sanitizeWindow),
    approachingWindow: approachingWindow ? sanitizeWindow(approachingWindow) : null,
  };
}

export async function getHrAttendanceDashboard(actor: Actor, meta?: { now?: Date }) {
  if (!hasRole(actor, ['HR_ADMIN', 'SUPER_ADMIN'])) {
    throw AppError.forbidden('Only HR Admin or Owner can view the attendance review dashboard');
  }
  const now = meta?.now ?? new Date();
  const prisma = getPrisma();
  const todayKey = istDateKey(now);
  const todayStart = istDateStartUtc(todayKey);
  const todayEnd = istDateEndUtcExclusive(todayKey);
  const rangeStartKey = addDaysKey(todayKey, -29);
  const rangeStart = istDateAsUtcDate(rangeStartKey);
  const rangeEnd = istDateAsUtcDate(todayKey);

  const [
    pending, submittedToday, approved, rejected, todayApproved, todayRejected,
    employees, shifts, holidays, windowRequests,
  ] = await Promise.all([
    prisma.attendanceRequest.count({ where: { status: 'PENDING' } }),
    prisma.attendanceRequest.count({ where: { submittedAt: { gte: todayStart, lt: todayEnd } } }),
    prisma.attendanceRequest.count({ where: { status: 'APPROVED' } }),
    prisma.attendanceRequest.count({ where: { status: 'REJECTED' } }),
    prisma.attendanceRequest.count({ where: { status: 'APPROVED', decidedAt: { gte: todayStart, lt: todayEnd } } }),
    prisma.attendanceRequest.count({ where: { status: 'REJECTED', decidedAt: { gte: todayStart, lt: todayEnd } } }),
    prisma.employee.findMany({
      where: { deletedAt: null, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
      select: { id: true, joiningDate: true, shiftId: true },
      take: 1000,
    }),
    prisma.shift.findMany({
      where: { isActive: true },
      orderBy: [{ effectiveFrom: 'desc' }, { name: 'asc' }],
      select: { id: true, startTime: true, endTime: true, graceMinutes: true, breakMinutes: true, weeklyOffDays: true, effectiveFrom: true, isActive: true },
    }),
    prisma.holiday.findMany({
      where: { date: { gte: rangeStart, lte: rangeEnd } },
      select: { date: true },
    }),
    prisma.attendanceRequest.findMany({
      where: { attendanceDate: { gte: rangeStart, lte: rangeEnd } },
      select: { employeeId: true, attendanceDate: true, status: true },
      take: 50000,
    }),
  ]);

  const holidayKeys = new Set(holidays.map((h) => dateKeyOf(h.date)));
  const requestsByEmployee = new Map<string, Array<{ attendanceDate: Date; status: string }>>();
  for (const r of windowRequests) {
    const list = requestsByEmployee.get(r.employeeId) ?? [];
    list.push({ attendanceDate: r.attendanceDate, status: r.status });
    requestsByEmployee.set(r.employeeId, list);
  }
  let expiredWindows = 0;
  for (const emp of employees) {
    const result = computeAttendanceWindows({
      employee: emp,
      shifts,
      holidayKeys,
      requests: requestsByEmployee.get(emp.id) ?? [],
      now,
      fromKey: rangeStartKey,
      toKey: todayKey,
    });
    expiredWindows += result.expiredWindows;
  }

  return {
    serverTime: now.toISOString(),
    todayKey,
    counts: {
      pending,
      submittedToday,
      approved,
      rejected,
      todayApproved,
      todayRejected,
      expiredWindows,
    },
    expiredWindowRange: { from: rangeStartKey, to: todayKey },
  };
}

export async function listAttendanceRequests(actor: Actor, rawQuery: unknown) {
  const q = attendanceListQuerySchema.parse(rawQuery ?? {});
  if (q.from && q.to && q.from > q.to) throw AppError.badRequest('from must not be after to');
  if (q.submittedFrom && q.submittedTo && q.submittedFrom > q.submittedTo) {
    throw AppError.badRequest('submittedFrom must not be after submittedTo');
  }
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  const prisma = getPrisma();
  const where: Prisma.AttendanceRequestWhereInput = {};
  const and: Prisma.AttendanceRequestWhereInput[] = [];
  if (!isHr) {
    where.employeeId = actor.employeeId ?? '__none__';
  } else {
    if (q.employeeId) and.push({ employeeId: q.employeeId });
    if (q.employee) {
      and.push({
        employee: {
          is: {
            OR: [
              { fullName: { contains: q.employee, mode: 'insensitive' } },
              { employeeCode: { contains: q.employee, mode: 'insensitive' } },
            ],
          },
        },
      });
    }
    if (q.departmentId) and.push({ employee: { is: { departmentId: q.departmentId } } });
    if (q.approverId) and.push({ decidedBy: q.approverId });
    if (q.approver) {
      const users = await prisma.user.findMany({
        where: {
          OR: [
            { fullName: { contains: q.approver, mode: 'insensitive' } },
            { email: { contains: q.approver, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
        take: 100,
      });
      and.push({ decidedBy: { in: users.map((u) => u.id) } });
    }
  }
  if (q.type) and.push({ requestType: q.type });
  if (q.status) and.push({ status: q.status });
  if (q.date) {
    and.push({ attendanceDate: istDateAsUtcDate(q.date) });
  } else if (q.from || q.to) {
    and.push({
      attendanceDate: {
        ...(q.from ? { gte: istDateAsUtcDate(q.from) } : {}),
        ...(q.to ? { lte: istDateAsUtcDate(q.to) } : {}),
      },
    });
  }
  if (q.submittedFrom || q.submittedTo) {
    and.push({
      submittedAt: {
        ...(q.submittedFrom ? { gte: istDateStartUtc(q.submittedFrom) } : {}),
        ...(q.submittedTo ? { lt: istDateEndUtcExclusive(q.submittedTo) } : {}),
      },
    });
  }
  if (and.length) where.AND = and;

  const [total, rows] = await Promise.all([
    prisma.attendanceRequest.count({ where }),
    prisma.attendanceRequest.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      select: {
        ...requestSelect,
        employee: {
          select: {
            id: true, employeeCode: true, fullName: true, departmentId: true,
            department: { select: { id: true, name: true } },
          },
        },
      },
    }),
  ]);
  const userIds = [...new Set(rows.flatMap((r) => [r.decidedBy, r.submittedBy]).filter((v): v is string => Boolean(v)))];
  const users = userIds.length
    ? await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, fullName: true, email: true },
      take: 200,
    })
    : [];
  const userMap = new Map(users.map((u) => [u.id, u]));
  return {
    items: rows.map((r) => ({
      ...sanitizeRequest(r),
      employee: r.employee,
      approver: r.decidedBy ? userMap.get(r.decidedBy) ?? null : null,
      submitter: userMap.get(r.submittedBy) ?? null,
      hasAttachment: Boolean(r.attachmentDocumentId),
    })),
    total,
    page: q.page,
    limit: q.limit,
    totalPages: Math.max(1, Math.ceil(total / q.limit)),
  };
}

async function loadAccessibleRequest(actor: Actor, requestId: string) {
  const row = await getPrisma().attendanceRequest.findUnique({
    where: { id: requestId },
    include: {
      employee: {
        select: {
          id: true, employeeCode: true, fullName: true, departmentId: true,
          department: { select: { id: true, name: true } },
        },
      },
      attachment: {
        select: { id: true, originalName: true, mimeType: true, sizeBytes: true, uploadedAt: true, storageProvider: true, s3Key: true },
      },
    },
  });
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  if (!row || (!isHr && row.employeeId !== actor.employeeId)) throw AppError.notFound('Attendance request not found');
  return row;
}

export async function getAttendanceRequestDetail(actor: Actor, requestId: string) {
  const row = await loadAccessibleRequest(actor, requestId);
  const users = await getPrisma().user.findMany({
    where: { id: { in: [row.decidedBy, row.submittedBy].filter((v): v is string => Boolean(v)) } },
    select: { id: true, fullName: true, email: true },
  });
  const userMap = new Map(users.map((u) => [u.id, u]));
  return {
    ...sanitizeRequest(row),
    employee: row.employee,
    approver: row.decidedBy ? userMap.get(row.decidedBy) ?? null : null,
    submitter: userMap.get(row.submittedBy) ?? null,
    attachment: row.attachment ? {
      id: row.attachment.id,
      originalName: row.attachment.originalName,
      mimeType: row.attachment.mimeType,
      sizeBytes: row.attachment.sizeBytes,
      uploadedAt: row.attachment.uploadedAt.toISOString(),
    } : null,
  };
}

export async function getAttendanceRequestAuditLogs(actor: Actor, requestId: string) {
  await loadAccessibleRequest(actor, requestId);
  const rows = await getPrisma().attendanceAuditLog.findMany({
    where: { requestId },
    orderBy: { id: 'asc' },
    take: 100,
  });
  return rows.map((r) => ({
    id: r.id.toString(),
    requestId: r.requestId,
    employeeId: r.employeeId,
    action: r.action,
    submittedBy: r.submittedBy,
    actorUserId: r.actorUserId,
    actorRole: r.actorRole,
    attendanceDate: dateKeyOf(r.attendanceDate),
    originalValues: r.originalValuesJson,
    requestedTimes: r.requestedTimesJson,
    reason: r.reason,
    approverUserId: r.approverUserId,
    approverRole: r.approverRole,
    decisionAt: r.decisionAt?.toISOString() ?? null,
    rejectionReason: r.rejectionReason,
    updatedValues: r.updatedValuesJson,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function getAttendanceAttachmentDownload(actor: Actor, requestId: string) {
  const row = await loadAccessibleRequest(actor, requestId);
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  if (isHr && !actor.mfaEnabled) {
    throw new AppError(403, 'MFA_SETUP_REQUIRED', 'Complete MFA setup before viewing attendance evidence');
  }
  if (!row.attachment) throw AppError.notFound('No attachment is linked to this request');
  const { isDocumentStorageConfiguredFor, presignStorageDownload } = await import('../documentStorage.js');
  if (!isDocumentStorageConfiguredFor(row.attachment.storageProvider)) {
    throw AppError.serviceUnavailable('Private document storage is not configured');
  }
  const signed = await presignStorageDownload(row.attachment.storageProvider, row.attachment.s3Key, 180);
  await recordAudit(getPrisma(), {
    actorUserId: actor.userId,
    actorRole: highestRole(actor) ?? 'EMPLOYEE',
    action: 'attendance_attachment_viewed',
    entityType: 'attendance_request',
    entityId: requestId,
    after: { attachmentDocumentId: row.attachment.id },
  });
  return {
    ...signed,
    originalName: row.attachment.originalName,
    mimeType: row.attachment.mimeType,
  };
}

/**
 * Worker-side deadline scanner: notifies linked employees about approaching deadlines
 * and just-expired windows. Deterministic eventIds make retries idempotent.
 */
export async function scanAttendanceDeadlines(now = new Date()) {
  const prisma = getPrisma();
  const todayKey = istDateKey(now);
  const fromKey = addDaysKey(todayKey, -3);
  const workFrom = istDateAsUtcDate(fromKey);
  const workTo = istDateAsUtcDate(todayKey);
  const [employees, shifts, holidays, requests] = await Promise.all([
    prisma.employee.findMany({
      where: { deletedAt: null, status: 'ACTIVE', userId: { not: null } },
      select: { id: true, userId: true, joiningDate: true, shiftId: true },
      take: 5000,
    }),
    prisma.shift.findMany({
      where: { isActive: true },
      orderBy: [{ effectiveFrom: 'desc' }, { name: 'asc' }],
      select: { id: true, startTime: true, endTime: true, graceMinutes: true, breakMinutes: true, weeklyOffDays: true, effectiveFrom: true, isActive: true },
    }),
    prisma.holiday.findMany({ where: { date: { gte: workFrom, lte: workTo } }, select: { date: true } }),
    prisma.attendanceRequest.findMany({
      where: { attendanceDate: { gte: workFrom, lte: workTo } },
      select: { employeeId: true, attendanceDate: true, status: true },
      take: 20000,
    }),
  ]);
  const holidayKeys = new Set(holidays.map((h) => dateKeyOf(h.date)));
  const requestsByEmployee = new Map<string, Array<{ attendanceDate: Date; status: string }>>();
  for (const r of requests) {
    const list = requestsByEmployee.get(r.employeeId) ?? [];
    list.push({ attendanceDate: r.attendanceDate, status: r.status });
    requestsByEmployee.set(r.employeeId, list);
  }

  let approachingQueued = 0;
  let expiredQueued = 0;
  for (const emp of employees) {
    if (!emp.userId) continue;
    const result = computeAttendanceWindows({
      employee: emp,
      shifts,
      holidayKeys,
      requests: requestsByEmployee.get(emp.id) ?? [],
      now,
      fromKey,
      toKey: todayKey,
    });
    for (const w of result.openWindows) {
      if (!w.approaching) continue;
      await queueAttendanceNotificationSafe({
        eventId: `attendance-approaching:${emp.id}:${w.attendanceDate}`,
        userId: emp.userId,
        title: 'Attendance submission window closing soon',
        body: `Submit your attendance request for ${w.attendanceDate} before the 48-hour window closes.`,
      });
      approachingQueued += 1;
    }
    for (const w of result.expired) {
      // Only notify shortly after expiry; historical holes stay visible on dashboards.
      if (now.getTime() - w.deadlineUtc.getTime() > 24 * 3600_000) continue;
      await queueAttendanceNotificationSafe({
        eventId: `attendance-window-expired:${emp.id}:${w.attendanceDate}`,
        userId: emp.userId,
        title: 'Attendance submission window expired',
        body: `The 48-hour submission window for ${w.attendanceDate} has closed. Contact HR if you need assistance.`,
      });
      expiredQueued += 1;
    }
  }
  return { scannedEmployees: employees.length, approachingQueued, expiredQueued };
}
