import { Router, type Request } from 'express';
import { z } from 'zod';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { recordAudit } from '../../shared/audit.js';
import { assertEmployeeAccess, employeeScopeWhere, highestRole } from '../../shared/rbac.js';
import { assertDateKey, istDateAsUtcDate } from '../../shared/time.js';
import {
  attendanceDecisionSchema,
  attendanceListQuerySchema,
  decideAttendanceRequest,
  getAttendanceAttachmentDownload,
  getAttendanceRequestAuditLogs,
  getAttendanceRequestDetail,
  getEmployeeAttendanceDashboard,
  getHrAttendanceDashboard,
  listAttendanceRequests,
  submitAttendanceRequest,
  submitAttendanceRequestSchema,
} from '../../shared/attendance/service.js';
import {
  assertDocumentKeyForEmployee,
  buildStorageKey,
  getDocumentStorageProvider,
  isAllowedMimeForKind,
  isDocumentStorageConfiguredFor,
  presignStorageUpload,
  verifyUploadedStorageDocument,
  type DocumentStorageProvider,
} from '../../shared/documentStorage.js';
import { MAX_DOCUMENT_BYTES } from '../../shared/s3.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import {
  attendanceDecisionLimiter,
  attendanceSubmitLimiter,
  attendanceUploadLimiter,
} from '../../shared/rateLimit.js';

export const attendanceRouter = Router();
attendanceRouter.use(requireAuth);

const ATTENDANCE_EVIDENCE_KIND = 'ATTENDANCE_EVIDENCE';
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hmTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

const shiftSchema = z.object({
  name: z.string().trim().min(2).max(80),
  startTime: hmTime,
  endTime: hmTime,
  graceMinutes: z.number().int().min(0).max(120).default(15),
  breakMinutes: z.number().int().min(0).max(480).default(0),
  weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(7).default([0]),
  effectiveFrom: dateKey,
}).strict();

const holidaySchema = z.object({
  name: z.string().trim().min(2).max(120),
  date: dateKey,
  isPaid: z.boolean().default(true),
}).strict();

const dashboardQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
}).strict();

const daysQuery = z.object({
  from: dateKey.optional(),
  to: dateKey.optional(),
  employeeId: z.string().min(1).optional(),
}).strict();

const presignSchema = z.object({
  mimeType: z.string().trim().min(5).max(120),
  sizeBytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
}).strict();

const blobUploadPayloadSchema = presignSchema.extend({
  storageKey: z.string().min(10).max(300),
}).strict();

const attachmentConfirmSchema = presignSchema.extend({
  provider: z.enum(['s3', 'vercel_blob']).optional(),
  storageKey: z.string().min(10).max(300),
  originalName: z.string().trim().min(1).max(180).optional(),
}).strict();

async function linkedEmployee(req: Request) {
  const employeeId = req.actor?.employeeId;
  if (!employeeId) {
    throw new AppError(403, 'EMPLOYEE_LINK_REQUIRED', 'No employee profile is linked to this account');
  }
  const employee = await getPrisma().employee.findFirst({
    where: { id: employeeId, deletedAt: null },
    select: { id: true, userId: true, departmentId: true },
  });
  if (!employee) throw AppError.notFound('Employee profile not found');
  return employee;
}

function metaOf(req: Request) {
  return {
    actor: req.actor!,
    ipAddress: req.ip,
    requestId: req.id,
  };
}

// ── Shifts & holidays (HR/Owner configurable; read-only for authenticated users) ──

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

// ── Employee self-service dashboard & submission ───────────────

attendanceRouter.get(
  '/me/dashboard',
  validateQuery(dashboardQuerySchema),
  asyncHandler(async (req, res) => {
    const q = (req as typeof req & { validatedQuery: z.infer<typeof dashboardQuerySchema> }).validatedQuery;
    const data = await getEmployeeAttendanceDashboard(req.actor!, q.month);
    return res.json({ success: true, data });
  }),
);

attendanceRouter.post(
  '/requests',
  attendanceSubmitLimiter,
  requireIdempotency,
  checkIdempotency,
  validateBody(submitAttendanceRequestSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof submitAttendanceRequestSchema>;
    const created = await submitAttendanceRequest(body, metaOf(req));
    recordIdempotency(created, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: created });
  }),
);

attendanceRouter.get(
  '/requests',
  requireMfaForPrivileged,
  validateQuery(attendanceListQuerySchema),
  asyncHandler(async (req, res) => {
    const q = (req as typeof req & { validatedQuery: z.infer<typeof attendanceListQuerySchema> }).validatedQuery;
    const data = await listAttendanceRequests(req.actor!, q);
    return res.json({ success: true, data });
  }),
);

attendanceRouter.get(
  '/requests/:id',
  requireMfaForPrivileged,
  asyncHandler(async (req, res) => {
    const data = await getAttendanceRequestDetail(req.actor!, String(req.params.id ?? ''));
    return res.json({ success: true, data });
  }),
);

attendanceRouter.get(
  '/requests/:id/audit-logs',
  requireMfaForPrivileged,
  requirePermission('employee:read:all'),
  asyncHandler(async (req, res) => {
    const data = await getAttendanceRequestAuditLogs(req.actor!, String(req.params.id ?? ''));
    return res.json({ success: true, data });
  }),
);

attendanceRouter.get(
  '/requests/:id/attachment',
  requireMfaForPrivileged,
  asyncHandler(async (req, res) => {
    const data = await getAttendanceAttachmentDownload(req.actor!, String(req.params.id ?? ''));
    return res.json({ success: true, data });
  }),
);

attendanceRouter.post(
  '/requests/:id/decision',
  attendanceDecisionLimiter,
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(attendanceDecisionSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof attendanceDecisionSchema>;
    const requestId = String(req.params.id ?? '');
    if (!requestId) throw AppError.notFound('Attendance request not found');
    const result = await decideAttendanceRequest(requestId, body, metaOf(req));
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: result });
  }),
);

// ── HR/Owner review dashboard ──────────────────────────────────

attendanceRouter.get(
  '/dashboard',
  requireMfaForPrivileged,
  requirePermission('employee:read:all'),
  asyncHandler(async (req, res) => {
    const data = await getHrAttendanceDashboard(req.actor!);
    return res.json({ success: true, data });
  }),
);

// ── Attendance evidence uploads (private storage, self-only) ───

attendanceRouter.post(
  '/attachments/presign',
  attendanceUploadLimiter,
  validateBody(presignSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof presignSchema>;
    if (!isAllowedMimeForKind(ATTENDANCE_EVIDENCE_KIND, body.mimeType)) {
      throw AppError.badRequest('Unsupported attachment type (PDF, JPG, PNG or DOCX only)');
    }
    const employee = await linkedEmployee(req);
    const provider = getDocumentStorageProvider();
    if (!provider) throw AppError.serviceUnavailable('Private document storage is not configured');
    const storageKey = buildStorageKey(employee.id, body.mimeType);
    if (provider === 'vercel_blob') {
      return res.json({
        success: true,
        data: {
          provider,
          storageKey,
          handleUploadPath: '/attendance/attachments/blob-upload',
          expiresInSeconds: 120,
          maxBytes: MAX_DOCUMENT_BYTES,
        },
      });
    }
    const signed = await presignStorageUpload(provider, storageKey, body.mimeType, body.sizeBytes);
    return res.json({ success: true, data: { provider, storageKey, ...signed } });
  }),
);

attendanceRouter.post(
  '/attachments/blob-upload',
  attendanceUploadLimiter,
  asyncHandler(async (req, res) => {
    if (getDocumentStorageProvider() !== 'vercel_blob') {
      throw AppError.serviceUnavailable('Private document storage is not configured');
    }
    const employee = await linkedEmployee(req);
    const result = await handleUpload({
      request: req as unknown as Request,
      body: req.body as HandleUploadBody,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        let payload: unknown;
        try {
          payload = JSON.parse(clientPayload ?? '{}');
        } catch {
          throw AppError.badRequest('Invalid upload payload');
        }
        const parsed = blobUploadPayloadSchema.safeParse(payload);
        if (!parsed.success) throw AppError.badRequest('Invalid upload metadata');
        const { mimeType, sizeBytes, storageKey } = parsed.data;
        if (!isAllowedMimeForKind(ATTENDANCE_EVIDENCE_KIND, mimeType)) {
          throw AppError.badRequest('Unsupported attachment type (PDF, JPG, PNG or DOCX only)');
        }
        if (pathname !== storageKey) throw AppError.badRequest('Upload key mismatch');
        assertDocumentKeyForEmployee(storageKey, employee.id, mimeType);
        return {
          allowedContentTypes: [mimeType],
          maximumSizeInBytes: sizeBytes,
          addRandomSuffix: false,
          allowOverwrite: false,
          validUntil: Date.now() + 120_000,
        };
      },
    });
    return res.json(result);
  }),
);

attendanceRouter.post(
  '/attachments/confirm',
  attendanceUploadLimiter,
  requireIdempotency,
  checkIdempotency,
  validateBody(attachmentConfirmSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof attachmentConfirmSchema>;
    if (!isAllowedMimeForKind(ATTENDANCE_EVIDENCE_KIND, body.mimeType)) {
      throw AppError.badRequest('Unsupported attachment type (PDF, JPG, PNG or DOCX only)');
    }
    const employee = await linkedEmployee(req);
    const provider: DocumentStorageProvider | null = body.provider ?? getDocumentStorageProvider();
    if (!provider || !isDocumentStorageConfiguredFor(provider)) {
      throw AppError.serviceUnavailable('Private document storage is not configured');
    }
    await verifyUploadedStorageDocument(provider, body.storageKey, employee.id, body.sizeBytes, body.mimeType);
    const prisma = getPrisma();
    const doc = await prisma.document.create({
      data: {
        employeeId: employee.id,
        kind: ATTENDANCE_EVIDENCE_KIND,
        s3Key: body.storageKey,
        storageProvider: provider,
        originalName: body.originalName ?? null,
        mimeType: body.mimeType,
        sizeBytes: body.sizeBytes,
        uploadedBy: req.actor!.userId,
      },
      select: {
        id: true, employeeId: true, kind: true, storageProvider: true,
        originalName: true, mimeType: true, sizeBytes: true, uploadedAt: true,
      },
    });
    const result = {
      id: doc.id,
      employeeId: doc.employeeId,
      kind: doc.kind,
      provider: doc.storageProvider,
      originalName: doc.originalName,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      uploadedAt: doc.uploadedAt,
    };
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId,
      actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
      action: 'attendance_attachment_uploaded',
      entityType: 'document',
      entityId: doc.id,
      after: { employeeId: employee.id, mimeType: doc.mimeType, sizeBytes: doc.sizeBytes },
      ipAddress: req.ip,
      requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: result });
  }),
);

// ── Official attendance days (read-only, approved records only) ─

attendanceRouter.get(
  '/days',
  validateQuery(daysQuery),
  asyncHandler(async (req, res) => {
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
  }),
);
