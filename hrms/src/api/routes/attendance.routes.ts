import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { recordAudit } from '../../shared/audit.js';
import { assertEmployeeAccess, employeeScopeWhere, highestRole } from '../../shared/rbac.js';
import { enqueueIdempotent } from '../../shared/queues.js';
import { assertDateKey, istDateAsUtcDate } from '../../shared/time.js';
import {
  applyManualAttendance, correctionDecisionSchema, correctionRequestSchema,
  decideAttendanceCorrection, manualAttendanceSchema, requestAttendanceCorrection,
} from '../../shared/attendance/service.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';

export const attendanceRouter = Router();
attendanceRouter.use(requireAuth);

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const shiftSchema = z.object({
  name: z.string().trim().min(2).max(80),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  graceMinutes: z.number().int().min(0).max(120).default(15),
  breakMinutes: z.number().int().min(0).max(480).default(0),
  weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(7).default([0]),
  effectiveFrom: dateKey,
}).strict();

attendanceRouter.get('/shifts', asyncHandler(async (_req, res) => {
  const rows = await getPrisma().shift.findMany({
    where: { isActive: true },
    orderBy: { effectiveFrom: 'desc' },
  });
  return res.json({ success: true, data: rows });
}));

attendanceRouter.post(
  '/shifts',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(shiftSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof shiftSchema>;
    assertDateKey(body.effectiveFrom);
    const prisma = getPrisma();
    const row = await prisma.shift.create({
      data: { ...body, effectiveFrom: istDateAsUtcDate(body.effectiveFrom) },
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: highestRole(req.actor!) ?? 'HR',
      action: 'shift_created', entityType: 'shift', entityId: row.id,
      after: row, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

const holidaySchema = z.object({
  name: z.string().trim().min(2).max(120),
  date: dateKey,
  isPaid: z.boolean().default(true),
}).strict();

attendanceRouter.get('/holidays', asyncHandler(async (_req, res) => {
  const rows = await getPrisma().holiday.findMany({ orderBy: { date: 'asc' }, take: 366 });
  return res.json({ success: true, data: rows });
}));

attendanceRouter.post(
  '/holidays',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(holidaySchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof holidaySchema>;
    assertDateKey(body.date);
    const prisma = getPrisma();
    const row = await prisma.holiday.create({
      data: { name: body.name, date: istDateAsUtcDate(body.date), isPaid: body.isPaid },
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: highestRole(req.actor!) ?? 'HR',
      action: 'holiday_created', entityType: 'holiday', entityId: row.id,
      after: row, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

const deviceSchema = z.object({
  name: z.string().trim().min(2).max(80),
  model: z.string().trim().min(1).max(80).nullable().optional(),
  firmware: z.string().trim().max(80).nullable().optional(),
  lanHost: z.string().trim().max(120).nullable().optional(),
}).strict();

attendanceRouter.get(
  '/devices',
  requirePermission('employee:write'),
  asyncHandler(async (req, res) => {
    const rows = await getPrisma().device.findMany({
      select: {
        id: true, name: true, model: true, firmware: true,
        ...(highestRole(req.actor!) === 'SUPER_ADMIN' ? { lanHost: true } : {}),
        lastSyncAt: true, status: true,
      },
      orderBy: { name: 'asc' },
    });
    return res.json({ success: true, data: rows });
  }),
);

attendanceRouter.post(
  '/devices',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(deviceSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof deviceSchema>;
    const prisma = getPrisma();
    const row = await prisma.device.create({
      data: {
        name: body.name,
        model: body.model ?? null,
        firmware: body.firmware ?? null,
        lanHost: body.lanHost ?? null,
      },
      select: { id: true, name: true, model: true, firmware: true, status: true },
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: highestRole(req.actor!) ?? 'HR',
      action: 'device_created', entityType: 'device', entityId: row.id,
      after: row, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

/** Queue-only: device network I/O happens exclusively in the isolated worker. */
attendanceRouter.post(
  '/devices/:id/sync',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  asyncHandler(async (req, res) => {
    const prisma = getPrisma();
    const device = await prisma.device.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!device) throw AppError.notFound('Device not found');
    const jobId = `sync:${device.id}:${Date.now()}`;
    await enqueueIdempotent('biometric-sync', jobId, {
      idempotencyKey: req.header('idempotency-key')!,
      payload: { deviceId: device.id },
    });
    recordIdempotency({ queued: true, jobId }, req.path, req.header('idempotency-key')!);
    return res.status(202).json({ success: true, data: { queued: true, jobId } });
  }),
);

const daysQuery = z.object({
  from: dateKey.optional(),
  to: dateKey.optional(),
  employeeId: z.string().min(1).optional(),
}).strict();

attendanceRouter.get('/days', validateQuery(daysQuery), asyncHandler(async (req, res) => {
  const q = (req as typeof req & { validatedQuery: z.infer<typeof daysQuery> }).validatedQuery!;
  if (q.from) assertDateKey(q.from);
  if (q.to) assertDateKey(q.to);
  const prisma = getPrisma();
  const scope = employeeScopeWhere(req.actor!);
  let allowedIds: string[] | undefined;
  if (q.employeeId) {
    const target = await prisma.employee.findFirst({
      where: { id: q.employeeId, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!target) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, target);
    allowedIds = [target.id];
  } else {
    const employees = await prisma.employee.findMany({
      where: { deletedAt: null, ...scope },
      select: { id: true },
      take: 500,
    });
    allowedIds = employees.map((e) => e.id);
  }
  const rows = await prisma.attendanceDay.findMany({
    where: {
      employeeId: { in: allowedIds },
      ...(q.from || q.to
        ? {
            workDate: {
              ...(q.from ? { gte: istDateAsUtcDate(q.from) } : {}),
              ...(q.to ? { lte: istDateAsUtcDate(q.to) } : {}),
            },
          }
        : {}),
    },
    orderBy: [{ workDate: 'desc' }, { employeeId: 'asc' }],
    take: 500,
    select: {
      id: true, employeeId: true, workDate: true, status: true,
      firstInUtc: true, lastOutUtc: true, workedMinutes: true,
      overtimeMinutes: true, source: true, isCorrected: true, finalizedAt: true,
    },
  });
  return res.json({ success: true, data: rows });
}));

attendanceRouter.post(
  '/manual',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(manualAttendanceSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof manualAttendanceSchema>;
    assertDateKey(body.dateKey);
    const saved = await applyManualAttendance({
      ...body,
      actorUserId: req.actor!.userId,
      actorRole: highestRole(req.actor!) ?? 'HR',
      ipAddress: req.ip,
      requestId: req.id,
    });
    recordIdempotency(saved, req.path, req.header('idempotency-key')!);
    return res.status(200).json({ success: true, data: saved });
  }),
);

attendanceRouter.post(
  '/corrections',
  requireIdempotency,
  checkIdempotency,
  validateBody(correctionRequestSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof correctionRequestSchema>;
    assertDateKey(body.dateKey);
    const target = await getPrisma().employee.findFirst({
      where: { id: body.employeeId, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!target) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, target);
    const row = await requestAttendanceCorrection({
      ...body,
      actorUserId: req.actor!.userId,
      actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
      ipAddress: req.ip,
      requestId: req.id,
    });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

attendanceRouter.get('/corrections', asyncHandler(async (req, res) => {
  const isHr = req.actor!.grants.some((g) => g.role === 'SUPER_ADMIN' || g.role === 'HR_ADMIN');
  const rows = await getPrisma().attendanceCorrection.findMany({
    where: isHr ? {} : { requestedBy: req.actor!.userId },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: {
      id: true, attendanceDayId: true, requestedBy: true, reason: true,
      proposedJson: true, approvedBy: true, status: true, decidedAt: true, createdAt: true,
    },
  });
  return res.json({ success: true, data: rows });
}));

attendanceRouter.post(
  '/corrections/:id/decision',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(correctionDecisionSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof correctionDecisionSchema>;
    const correctionId = req.params.id;
    if (!correctionId) throw AppError.notFound('Correction not found');
    const result = await decideAttendanceCorrection(correctionId, {
      ...body,
      actorUserId: req.actor!.userId,
      actorRole: highestRole(req.actor!) ?? 'HR',
      ipAddress: req.ip,
      requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.status(200).json({ success: true, data: result });
  }),
);
