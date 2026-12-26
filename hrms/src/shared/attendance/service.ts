import { z } from 'zod';
import { getPrisma } from '../prisma.js';
import { AppError } from '../errors.js';
import { recordAudit } from '../audit.js';
import { istDateAsUtcDate } from '../time.js';

export const attendanceStatusEnum = z.enum([
  'PRESENT', 'ABSENT', 'HALF_DAY', 'LATE', 'EARLY_DEPARTURE',
  'WEEKLY_OFF', 'HOLIDAY', 'MISSING_PUNCH',
]);
export type AttendanceStatusValue = z.infer<typeof attendanceStatusEnum>;

export const manualAttendanceSchema = z.object({
  employeeId: z.string().min(1),
  dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: attendanceStatusEnum,
  workedMinutes: z.number().int().min(0).max(24 * 60).default(0),
  overtimeMinutes: z.number().int().min(0).max(24 * 60).default(0),
}).strict();

export const correctionRequestSchema = z.object({
  employeeId: z.string().min(1),
  dateKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().min(5).max(500),
  proposed: z.object({
    status: attendanceStatusEnum,
    workedMinutes: z.number().int().min(0).max(24 * 60).default(0),
    overtimeMinutes: z.number().int().min(0).max(24 * 60).default(0),
  }).strict(),
}).strict();

export const correctionDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(500).optional(),
}).strict();

export interface AuditMeta {
  actorUserId: string;
  actorRole: string;
  ipAddress?: string | null;
  requestId?: string | null;
}

/** Owner/HR manual attendance entry; raw biometric events remain untouched. */
export async function applyManualAttendance(input: z.infer<typeof manualAttendanceSchema> & AuditMeta) {
  const prisma = getPrisma();
  const workDate = istDateAsUtcDate(input.dateKey);
  const employee = await prisma.employee.findFirst({
    where: { id: input.employeeId, deletedAt: null },
    select: { id: true },
  });
  if (!employee) throw AppError.notFound('Employee not found');

  const existing = await prisma.attendanceDay.findUnique({
    where: { employeeId_workDate: { employeeId: employee.id, workDate } },
    select: { status: true, workedMinutes: true },
  });
  const saved = await prisma.attendanceDay.upsert({
    where: { employeeId_workDate: { employeeId: employee.id, workDate } },
    create: {
      employeeId: employee.id, workDate,
      status: input.status, workedMinutes: input.workedMinutes,
      overtimeMinutes: input.overtimeMinutes, source: 'manual', finalizedAt: new Date(),
    },
    update: {
      status: input.status, workedMinutes: input.workedMinutes,
      overtimeMinutes: input.overtimeMinutes, source: 'manual', isCorrected: false,
      finalizedAt: new Date(),
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'attendance_manual_set', entityType: 'attendance_day', entityId: saved.id,
    before: existing, after: { employeeId: employee.id, dateKey: input.dateKey, status: saved.status, workedMinutes: saved.workedMinutes },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return saved;
}

/** Employee/Manager/HR request; always starts PENDING and requires separate approval. */
export async function requestAttendanceCorrection(input: z.infer<typeof correctionRequestSchema> & AuditMeta) {
  const prisma = getPrisma();
  const workDate = istDateAsUtcDate(input.dateKey);
  const employee = await prisma.employee.findFirst({
    where: { id: input.employeeId, deletedAt: null },
    select: { id: true },
  });
  if (!employee) throw AppError.notFound('Employee not found');

  const day = await prisma.attendanceDay.upsert({
    where: { employeeId_workDate: { employeeId: employee.id, workDate } },
    create: {
      employeeId: employee.id, workDate, status: 'MISSING_PUNCH', source: 'manual',
    },
    update: {},
  });
  const correction = await prisma.attendanceCorrection.create({
    data: {
      attendanceDayId: day.id,
      requestedBy: input.actorUserId,
      reason: input.reason,
      proposedJson: { dateKey: input.dateKey, ...input.proposed },
    },
    select: { id: true, status: true, attendanceDayId: true, reason: true, proposedJson: true },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'attendance_correction_requested', entityType: 'attendance_correction', entityId: correction.id,
    after: { attendanceDayId: day.id, dateKey: input.dateKey, status: input.proposed.status },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return correction;
}

/** Atomic approval/rejection; approved corrections are protected from later raw re-finalization. */
export async function decideAttendanceCorrection(
  correctionId: string,
  input: z.infer<typeof correctionDecisionSchema> & AuditMeta,
) {
  const prisma = getPrisma();
  const correction = await prisma.attendanceCorrection.findUnique({
    where: { id: correctionId },
    include: { attendanceDay: true },
  });
  if (!correction || correction.status !== 'PENDING') throw AppError.notFound('Pending correction not found');

  const proposed = correction.proposedJson as { status: AttendanceStatusValue; workedMinutes: number; overtimeMinutes: number };
  const parsed = z.object({
    status: attendanceStatusEnum,
    workedMinutes: z.number().int().min(0).max(24 * 60),
    overtimeMinutes: z.number().int().min(0).max(24 * 60),
  }).safeParse(proposed);
  if (!parsed.success) throw AppError.badRequest('Stored correction proposal is invalid');

  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.attendanceCorrection.updateMany({
      where: { id: correctionId, status: 'PENDING' },
      data: { status: input.decision, approvedBy: input.actorUserId, decidedAt: new Date() },
    });
    if (updated.count !== 1) throw AppError.conflict('Correction already decided');
    let day = correction.attendanceDay;
    if (input.decision === 'APPROVED') {
      day = await tx.attendanceDay.update({
        where: { id: correction.attendanceDayId },
        data: {
          status: parsed.data.status,
          workedMinutes: parsed.data.workedMinutes,
          overtimeMinutes: parsed.data.overtimeMinutes,
          isCorrected: true,
        },
      });
    }
    return { correctionId, decision: input.decision, dayId: day.id, status: day.status };
  });

  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: input.decision === 'APPROVED' ? 'attendance_correction_approved' : 'attendance_correction_rejected',
    entityType: 'attendance_correction', entityId: correctionId,
    before: { status: 'PENDING' }, after: result,
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return result;
}

export async function detectMissingPunches(dateKey: string): Promise<number> {
  const rows = await getPrisma().attendanceDay.findMany({
    where: { workDate: istDateAsUtcDate(dateKey), status: 'MISSING_PUNCH' },
    select: { id: true },
    take: 500,
  });
  return rows.length;
}
