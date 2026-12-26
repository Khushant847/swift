import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { assertEmployeeAccess, employeeScopeWhere } from '../../shared/rbac.js';
import { recordAudit } from '../../shared/audit.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import { encryptField } from '../../shared/crypto.js';
import {
  buildDocumentKey, isS3Configured, MAX_DOCUMENT_BYTES,
  presignDocumentDownload, presignDocumentUpload, verifyUploadedDocument,
} from '../../shared/s3.js';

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
  requireMfaForPrivileged,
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
  requireMfaForPrivileged,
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

const patchSchema = z.object({
  fullName: z.string().trim().min(2).max(160).optional(),
  phone: z.string().trim().min(8).max(20).optional(),
  designationId: z.string().min(1).nullable().optional(),
  reportingManagerId: z.string().min(1).nullable().optional(),
  shiftId: z.string().min(1).nullable().optional(),
  emergencyContact: z.string().trim().min(5).max(300).optional(),
}).strict().refine((v) => Object.keys(v).length > 0, 'No fields to update');

employeesRouter.patch(
  '/:id',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(patchSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof patchSchema>;
    const prisma = getPrisma();
    const existing = await prisma.employee.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) throw AppError.notFound();
    const data: Record<string, unknown> = {};
    const changes: Array<{ field: string; oldValue: string | null; newValue: string | null }> = [];
    for (const field of ['fullName', 'phone', 'designationId', 'reportingManagerId', 'shiftId'] as const) {
      if (body[field] !== undefined && body[field] !== existing[field]) {
        data[field] = body[field];
        changes.push({ field, oldValue: existing[field], newValue: body[field] ?? null });
      }
    }
    if (body.emergencyContact !== undefined) {
      data.emergencyContactEnc = encryptField(body.emergencyContact);
      changes.push({ field: 'emergencyContact', oldValue: '[ENCRYPTED]', newValue: '[ENCRYPTED]' });
    }
    if (!changes.length) throw AppError.badRequest('No changes detected');
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({ where: { id: existing.id }, data, select: { id: true, fullName: true, status: true } });
      await tx.employeeHistory.createMany({
        data: changes.map((c) => ({ ...c, employeeId: existing.id, changedBy: req.actor!.userId })),
      });
      return updated;
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_updated',
      entityType: 'employee', entityId: existing.id,
      before: Object.fromEntries(changes.map((c) => [c.field, c.oldValue])),
      after: Object.fromEntries(changes.map((c) => [c.field, c.newValue])),
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: result });
  }),
);

const deactivateSchema = z.object({ exitDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict();
employeesRouter.post(
  '/:id/deactivate',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(deactivateSchema),
  asyncHandler(async (req, res) => {
    const { exitDate } = req.body as z.infer<typeof deactivateSchema>;
    const prisma = getPrisma();
    const existing = await prisma.employee.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!existing) throw AppError.notFound();
    const nextExit = exitDate ? new Date(`${exitDate}T00:00:00.000Z`) : new Date();
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({
        where: { id: existing.id },
        data: { status: 'OFFBOARDED', exitDate: nextExit },
        select: { id: true, status: true, exitDate: true },
      });
      await tx.employeeHistory.create({
        data: {
          employeeId: existing.id, field: 'status', oldValue: existing.status,
          newValue: 'OFFBOARDED', changedBy: req.actor!.userId,
        },
      });
      if (existing.userId) {
        await tx.session.updateMany({ where: { userId: existing.userId, revokedAt: null }, data: { revokedAt: new Date() } });
        await tx.user.update({ where: { id: existing.userId }, data: { isActive: false } });
      }
      return updated;
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_deactivated',
      entityType: 'employee', entityId: existing.id,
      before: { status: existing.status }, after: { status: 'OFFBOARDED' },
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: result });
  }),
);

employeesRouter.get('/:id/history', asyncHandler(async (req, res) => {
  const employee = await getPrisma().employee.findFirst({
    where: { id: req.params.id, deletedAt: null },
    select: { id: true, departmentId: true },
  });
  if (!employee) throw AppError.notFound();
  assertEmployeeAccess(req.actor!, employee);
  const rows = await getPrisma().employeeHistory.findMany({
    where: { employeeId: employee.id },
    orderBy: { effectiveAt: 'desc' },
    take: 100,
    select: { id: true, field: true, oldValue: true, newValue: true, changedBy: true, effectiveAt: true },
  });
  return res.json({ success: true, data: rows });
}));

const presignSchema = z.object({
  kind: z.string().trim().min(2).max(60),
  mimeType: z.string().min(5).max(120),
  sizeBytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
}).strict();

employeesRouter.post('/:id/documents/presign', validateBody(presignSchema), asyncHandler(async (req, res) => {
  const body = req.body as z.infer<typeof presignSchema>;
  if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
  const employee = await getPrisma().employee.findFirst({
    where: { id: req.params.id, deletedAt: null },
    select: { id: true, departmentId: true },
  });
  if (!employee) throw AppError.notFound();
  assertEmployeeAccess(req.actor!, employee);
  const s3Key = buildDocumentKey(employee.id, body.mimeType);
  const signed = await presignDocumentUpload(s3Key, body.mimeType);
  return res.json({ success: true, data: { s3Key, ...signed } });
}));

const docCreateSchema = presignSchema.extend({ s3Key: z.string().min(10).max(300) });

employeesRouter.post(
  '/:id/documents',
  requireIdempotency,
  checkIdempotency,
  validateBody(docCreateSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof docCreateSchema>;
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);
    await verifyUploadedDocument(body.s3Key, body.sizeBytes);
    const doc = await prisma.document.create({
      data: {
        employeeId: employee.id, kind: body.kind, s3Key: body.s3Key,
        mimeType: body.mimeType, sizeBytes: body.sizeBytes, uploadedBy: req.actor!.userId,
      },
      select: { id: true, employeeId: true, kind: true, mimeType: true, sizeBytes: true, uploadedAt: true },
    });
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'document_uploaded',
      entityType: 'document', entityId: doc.id, after: doc, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(doc, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: doc });
  }),
);

employeesRouter.get('/:id/documents', asyncHandler(async (req, res) => {
  if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
  const employee = await getPrisma().employee.findFirst({
    where: { id: req.params.id, deletedAt: null },
    select: { id: true, departmentId: true },
  });
  if (!employee) throw AppError.notFound();
  assertEmployeeAccess(req.actor!, employee);
  const docs = await getPrisma().document.findMany({
    where: { employeeId: employee.id },
    orderBy: { uploadedAt: 'desc' },
    select: { id: true, kind: true, s3Key: true, mimeType: true, sizeBytes: true, uploadedAt: true },
  });
  const rows = await Promise.all(docs.map(async (d) => ({
    id: d.id, kind: d.kind, mimeType: d.mimeType, sizeBytes: d.sizeBytes,
    uploadedAt: d.uploadedAt, ...(await presignDocumentDownload(d.s3Key)),
  })));
  return res.json({ success: true, data: rows });
}));
