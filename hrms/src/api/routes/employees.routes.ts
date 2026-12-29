import { Router, type Request } from 'express';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler, conflictMessageForFields } from '../../shared/errors.js';
import { assertEmployeeAccess, employeeScopeWhere } from '../../shared/rbac.js';
import { recordAudit } from '../../shared/audit.js';
import { logger } from '../../shared/logger.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import { decryptField, encryptField, generateTemporaryPassword, hashPassword, hmacField } from '../../shared/crypto.js';
import {
  BLOOD_GROUPS,
  SENSITIVE_EMPLOYEE_FIELDS,
  maskAadhaar,
  maskPan,
  maskProtected,
  normalizeAadhaar,
  normalizePan,
  normalizePhone,
  sensitiveLast4,
} from '../../shared/employeeProfile.js';
import {
  DOCUMENT_KINDS,
  assertDocumentKeyForEmployee,
  buildStorageKey,
  deleteStorageDocument,
  getDocumentStorageProvider,
  isAllowedMimeForKind,
  isDocumentStorageConfigured,
  isDocumentStorageConfiguredFor,
  presignStorageDownload,
  presignStorageUpload,
  verifyUploadedStorageDocument,
  type DocumentStorageProvider,
} from '../../shared/documentStorage.js';
import { MAX_DOCUMENT_BYTES } from '../../shared/s3.js';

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
      designationId: true, status: true, joiningDate: true, qualification: true, bloodGroup: true,
    },
  });
  return res.json({ success: true, data: rows, nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null });
}));

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalText = (min: number, max: number) =>
  z.preprocess(emptyToUndefined, z.string().trim().min(min).max(max).optional());

const optionalId = z.preprocess(emptyToUndefined, z.string().min(1).optional());
const nullableId = z.preprocess(emptyToUndefined, z.string().min(1).nullable().optional());

const optionalPhone = z.preprocess(emptyToUndefined, z.string().trim().optional().transform((value, ctx) => {
  if (value === undefined) return undefined;
  try {
    return normalizePhone(value);
  } catch (err) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : 'Invalid phone number' });
    return z.NEVER;
  }
}));

const optionalAadhaar = z.preprocess(emptyToUndefined, z.string().trim().optional().transform((value, ctx) => {
  if (value === undefined) return undefined;
  try {
    return normalizeAadhaar(value);
  } catch (err) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : 'Invalid Aadhaar number' });
    return z.NEVER;
  }
}));

const optionalPan = z.preprocess(emptyToUndefined, z.string().trim().optional().transform((value, ctx) => {
  if (value === undefined) return undefined;
  try {
    return normalizePan(value);
  } catch (err) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : 'Invalid PAN' });
    return z.NEVER;
  }
}));

const optionalBloodGroup = z.preprocess(emptyToUndefined, z.enum(BLOOD_GROUPS).optional());

const dateString = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, 'Enter a valid date (YYYY-MM-DD)');

function profileView(employee: {
  id: string;
  employeeCode: string;
  fullName: string;
  email: string;
  phone: string | null;
  departmentId: string;
  designationId: string | null;
  reportingManagerId: string | null;
  joiningDate: Date;
  exitDate: Date | null;
  status: string;
  createdAt: Date;
  qualification: string | null;
  bloodGroup: string | null;
  fatherNameEnc: string | null;
  aadhaarEnc: string | null;
  aadhaarLast4: string | null;
  panEnc: string | null;
  panLast4: string | null;
  addressEnc: string | null;
  user: { id: string; email: string; isActive: boolean; mfaEnabled: boolean; lastLoginAt: Date | null } | null;
}) {
  return {
    id: employee.id,
    employeeCode: employee.employeeCode,
    fullName: employee.fullName,
    email: employee.email,
    phone: employee.phone,
    departmentId: employee.departmentId,
    designationId: employee.designationId,
    reportingManagerId: employee.reportingManagerId,
    joiningDate: employee.joiningDate,
    exitDate: employee.exitDate,
    status: employee.status,
    createdAt: employee.createdAt,
    qualification: employee.qualification,
    bloodGroup: employee.bloodGroup,
    fatherNameMasked: maskProtected(Boolean(employee.fatherNameEnc)),
    aadhaarMasked: maskAadhaar(employee.aadhaarLast4),
    panMasked: maskPan(employee.panLast4),
    addressMasked: maskProtected(Boolean(employee.addressEnc)),
    hasSensitive: {
      fatherName: Boolean(employee.fatherNameEnc),
      aadhaar: Boolean(employee.aadhaarEnc),
      pan: Boolean(employee.panEnc),
      address: Boolean(employee.addressEnc),
    },
    login: employee.user
      ? {
        userId: employee.user.id,
        email: employee.user.email,
        isActive: employee.user.isActive,
        mfaEnabled: employee.user.mfaEnabled,
        lastLoginAt: employee.user.lastLoginAt,
      }
      : null,
  };
}

const profileSelect = {
  id: true, employeeCode: true, fullName: true, email: true, phone: true,
  departmentId: true, designationId: true, reportingManagerId: true,
  joiningDate: true, exitDate: true, status: true, createdAt: true,
  qualification: true, bloodGroup: true,
  fatherNameEnc: true, aadhaarEnc: true, aadhaarLast4: true,
  panEnc: true, panLast4: true, addressEnc: true,
  user: { select: { id: true, email: true, isActive: true, mfaEnabled: true, lastLoginAt: true } },
} as const;

const EMPLOYEE_UNIQUE_CONFLICTS: Record<string, string> = {
  employeeCode: 'Employee code already exists. Choose a different employee code.',
  email: 'Email is already used by another employee.',
  aadhaarHash: 'Aadhaar number is already linked to another employee.',
  panHash: 'PAN is already linked to another employee.',
  userId: 'User account is already linked to another employee.',
};

/** Converts employee unique-constraint failures into clear, non-PII conflict messages. */
function employeeWriteError(err: unknown): unknown {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    const target = (err.meta as { target?: unknown } | undefined)?.target;
    return AppError.conflict(conflictMessageForFields(target, EMPLOYEE_UNIQUE_CONFLICTS));
  }
  return err;
}

async function assertDesignationForDepartment(designationId: string, departmentId: string): Promise<void> {
  const designation = await getPrisma().designation.findUnique({
    where: { id: designationId },
    select: { id: true, departmentId: true },
  });
  if (!designation) throw AppError.badRequest('Designation not found');
  if (designation.departmentId && designation.departmentId !== departmentId) {
    throw AppError.badRequest('Designation does not belong to the selected department');
  }
}

function encryptedFieldChanged(existingEnc: string | null, nextValue: string): boolean {
  if (!existingEnc) return true;
  try {
    return decryptField(existingEnc) !== nextValue;
  } catch {
    return true;
  }
}

employeesRouter.get('/:id', asyncHandler(async (req, res) => {
  const employee = await getPrisma().employee.findFirst({
    where: { id: req.params.id, deletedAt: null },
    select: profileSelect,
  });
  if (!employee) throw AppError.notFound();
  assertEmployeeAccess(req.actor!, employee);
  return res.json({ success: true, data: profileView(employee) });
}));

const createSchema = z.object({
  employeeCode: z.string().trim().min(2).max(40),
  fullName: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(200),
  departmentId: z.string().min(1),
  designationId: optionalId,
  joiningDate: dateString,
  phone: optionalPhone,
  fatherName: optionalText(2, 160),
  aadhaar: optionalAadhaar,
  pan: optionalPan,
  address: optionalText(5, 500),
  qualification: optionalText(1, 200),
  bloodGroup: optionalBloodGroup,
  emergencyContact: optionalText(5, 300),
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
    if (body.designationId) await assertDesignationForDepartment(body.designationId, body.departmentId);

    const data: Prisma.EmployeeUncheckedCreateInput = {
      employeeCode: body.employeeCode,
      fullName: body.fullName,
      email: body.email.toLowerCase(),
      departmentId: body.departmentId,
      joiningDate: new Date(`${body.joiningDate}T00:00:00.000Z`),
    };
    if (body.designationId) data.designationId = body.designationId;
    if (body.phone) data.phone = body.phone;
    if (body.qualification) data.qualification = body.qualification;
    if (body.bloodGroup) data.bloodGroup = body.bloodGroup;
    if (body.emergencyContact) data.emergencyContactEnc = encryptField(body.emergencyContact);
    if (body.fatherName) data.fatherNameEnc = encryptField(body.fatherName);
    if (body.aadhaar) {
      data.aadhaarEnc = encryptField(body.aadhaar);
      data.aadhaarLast4 = sensitiveLast4(body.aadhaar);
      data.aadhaarHash = hmacField(body.aadhaar);
    }
    if (body.pan) {
      data.panEnc = encryptField(body.pan);
      data.panLast4 = sensitiveLast4(body.pan);
      data.panHash = hmacField(body.pan);
    }
    if (body.address) data.addressEnc = encryptField(body.address);

    const employee = await prisma.employee.create({ data, select: profileSelect }).catch((err: unknown) => {
      throw employeeWriteError(err);
    });
    const result = profileView(employee);
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_created',
      entityType: 'employee', entityId: employee.id, after: result, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: result });
  }),
);

const revealSchema = z.object({
  fields: z.array(z.enum(SENSITIVE_EMPLOYEE_FIELDS)).min(1).max(SENSITIVE_EMPLOYEE_FIELDS.length)
    .refine((fields) => new Set(fields).size === fields.length, 'Duplicate fields are not allowed'),
}).strict();

employeesRouter.post(
  '/:id/reveal-sensitive',
  requireMfaForPrivileged,
  requirePermission('employee:read:all'),
  validateBody(revealSchema),
  asyncHandler(async (req, res) => {
    const { fields } = req.body as z.infer<typeof revealSchema>;
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: {
        id: true, departmentId: true, fatherNameEnc: true, aadhaarEnc: true,
        panEnc: true, addressEnc: true,
      },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);

    const encryptedByField = {
      fatherName: employee.fatherNameEnc,
      aadhaar: employee.aadhaarEnc,
      pan: employee.panEnc,
      address: employee.addressEnc,
    } as const;
    const values: Partial<Record<(typeof SENSITIVE_EMPLOYEE_FIELDS)[number], string | null>> = {};
    for (const field of fields) {
      const encrypted = encryptedByField[field];
      values[field] = encrypted ? decryptField(encrypted) : null;
    }
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_sensitive_revealed',
      entityType: 'employee', entityId: employee.id, after: { fields }, ipAddress: req.ip, requestId: req.id,
    });
    return res.json({ success: true, data: values });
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
  email: z.string().trim().email().max(200).optional(),
  phone: optionalPhone,
  departmentId: optionalId,
  designationId: nullableId,
  reportingManagerId: nullableId,
  shiftId: nullableId,
  joiningDate: dateString.optional(),
  qualification: optionalText(1, 200),
  bloodGroup: optionalBloodGroup,
  emergencyContact: optionalText(5, 300),
  fatherName: optionalText(2, 160),
  aadhaar: optionalAadhaar,
  pan: optionalPan,
  address: optionalText(5, 500),
}).strict().refine((value) => Object.keys(value).length > 0, 'No fields to update');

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
    const existing = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: {
        id: true, fullName: true, email: true, userId: true, phone: true, departmentId: true, designationId: true,
        reportingManagerId: true, shiftId: true, joiningDate: true, qualification: true,
        bloodGroup: true, emergencyContactEnc: true, fatherNameEnc: true,
        aadhaarEnc: true, panEnc: true, addressEnc: true,
      },
    });
    if (!existing) throw AppError.notFound();

    const nextDepartmentId = body.departmentId ?? existing.departmentId;
    if (body.departmentId && body.departmentId !== existing.departmentId) {
      const dept = await prisma.department.findUnique({ where: { id: body.departmentId }, select: { id: true } });
      if (!dept) throw AppError.badRequest('Department not found');
    }
    if (body.designationId) await assertDesignationForDepartment(body.designationId, nextDepartmentId);

    const data: Prisma.EmployeeUncheckedUpdateInput = {};
    const changes: Array<{ field: string; oldValue: string | null; newValue: string | null }> = [];
    const nextEmail = body.email?.trim().toLowerCase();

    for (const field of ['fullName', 'phone', 'departmentId', 'designationId', 'reportingManagerId', 'shiftId', 'qualification', 'bloodGroup'] as const) {
      if (body[field] !== undefined && body[field] !== existing[field]) {
        (data as Record<string, unknown>)[field] = body[field];
        changes.push({ field, oldValue: existing[field], newValue: body[field] ?? null });
      }
    }
    if (nextEmail && nextEmail !== existing.email) {
      const duplicateEmployee = await prisma.employee.findFirst({
        where: { email: nextEmail, id: { not: existing.id } },
        select: { id: true },
      });
      if (duplicateEmployee) throw AppError.conflict('Email is already used by another employee.');
      if (existing.userId) {
        const duplicateUser = await prisma.user.findFirst({
          where: { email: nextEmail, id: { not: existing.userId } },
          select: { id: true },
        });
        if (duplicateUser) throw AppError.conflict('Email is already used by another HRMS login account.');
      }
      data.email = nextEmail;
      changes.push({ field: 'email', oldValue: existing.email, newValue: nextEmail });
    }
    if (body.joiningDate !== undefined) {
      const oldDate = existing.joiningDate.toISOString().slice(0, 10);
      if (oldDate !== body.joiningDate) {
        data.joiningDate = new Date(`${body.joiningDate}T00:00:00.000Z`);
        changes.push({ field: 'joiningDate', oldValue: oldDate, newValue: body.joiningDate });
      }
    }

    const protectedChanges: Array<{
      field: string; oldHasValue: boolean; apply: () => void;
    }> = [];
    if (body.emergencyContact && encryptedFieldChanged(existing.emergencyContactEnc, body.emergencyContact)) {
      protectedChanges.push({
        field: 'emergencyContact', oldHasValue: Boolean(existing.emergencyContactEnc),
        apply: () => { data.emergencyContactEnc = encryptField(body.emergencyContact!); },
      });
    }
    if (body.fatherName && encryptedFieldChanged(existing.fatherNameEnc, body.fatherName)) {
      protectedChanges.push({
        field: 'fatherName', oldHasValue: Boolean(existing.fatherNameEnc),
        apply: () => { data.fatherNameEnc = encryptField(body.fatherName!); },
      });
    }
    if (body.aadhaar && encryptedFieldChanged(existing.aadhaarEnc, body.aadhaar)) {
      protectedChanges.push({
        field: 'aadhaar', oldHasValue: Boolean(existing.aadhaarEnc),
        apply: () => {
          data.aadhaarEnc = encryptField(body.aadhaar!);
          data.aadhaarLast4 = sensitiveLast4(body.aadhaar!);
          data.aadhaarHash = hmacField(body.aadhaar!);
        },
      });
    }
    if (body.pan && encryptedFieldChanged(existing.panEnc, body.pan)) {
      protectedChanges.push({
        field: 'pan', oldHasValue: Boolean(existing.panEnc),
        apply: () => {
          data.panEnc = encryptField(body.pan!);
          data.panLast4 = sensitiveLast4(body.pan!);
          data.panHash = hmacField(body.pan!);
        },
      });
    }
    if (body.address && encryptedFieldChanged(existing.addressEnc, body.address)) {
      protectedChanges.push({
        field: 'address', oldHasValue: Boolean(existing.addressEnc),
        apply: () => { data.addressEnc = encryptField(body.address!); },
      });
    }
    for (const change of protectedChanges) {
      change.apply();
      changes.push({
        field: change.field,
        oldValue: change.oldHasValue ? '[PROTECTED]' : null,
        newValue: '[PROTECTED]',
      });
    }

    if (!changes.length) throw AppError.badRequest('No changes detected');

    const result = await prisma.$transaction(async (tx) => {
      if (nextEmail && nextEmail !== existing.email && existing.userId) {
        await tx.user.update({ where: { id: existing.userId }, data: { email: nextEmail } });
      }
      const updated = await tx.employee.update({
        where: { id: existing.id },
        data,
        select: profileSelect,
      });
      await tx.employeeHistory.createMany({
        data: changes.map((change) => ({
          ...change,
          employeeId: existing.id,
          changedBy: req.actor!.userId,
        })),
      });
      return updated;
    }).catch((err: unknown) => {
      throw employeeWriteError(err);
    });
    const responseBody = profileView(result);
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_updated',
      entityType: 'employee', entityId: existing.id,
      before: Object.fromEntries(changes.map((change) => [change.field, change.oldValue])),
      after: Object.fromEntries(changes.map((change) => [change.field, change.newValue])),
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(responseBody, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: responseBody });
  }),
);

const deactivateSchema = z.object({ exitDate: dateString.optional() }).strict();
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

const employeeLoginBodySchema = z.object({}).strict();

function employeeLoginResult(employeeId: string, userId: string, email: string, temporaryPassword: string) {
  return {
    employeeId,
    userId,
    email,
    role: 'EMPLOYEE' as const,
    temporaryPassword,
    loginPath: '/workforce/login',
    changePasswordPath: '/workforce/security/mfa',
  };
}

/** Owner-only: creates an EMPLOYEE HRMS login linked to an employee and returns a one-time temporary password. */
employeesRouter.post(
  '/:id/login',
  requireMfaForPrivileged,
  requirePermission('roles:manage'),
  requireIdempotency,
  checkIdempotency,
  validateBody(employeeLoginBodySchema),
  asyncHandler(async (req, res) => {
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, email: true, fullName: true, status: true, userId: true },
    });
    if (!employee) throw AppError.notFound();
    if (employee.status === 'OFFBOARDED') throw AppError.conflict('Cannot create a login for an offboarded employee');
    if (employee.userId) throw AppError.conflict('This employee already has an HRMS login. Use reset password instead.');

    const email = employee.email.trim().toLowerCase();
    const existingUser = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existingUser) {
      throw AppError.conflict('An HRMS user already exists with this email. Use a different work email first.');
    }

    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);
    let userId: string;
    try {
      userId = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { email, fullName: employee.fullName, passwordHash, isActive: true },
          select: { id: true },
        });
        await tx.roleGrant.create({
          data: { userId: user.id, role: 'EMPLOYEE', grantedBy: req.actor!.userId },
        });
        await tx.passwordHistory.create({ data: { userId: user.id, passwordHash } });
        await tx.employee.update({ where: { id: employee.id }, data: { userId: user.id } });
        return user.id;
      });
    } catch (err: unknown) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw AppError.conflict('An HRMS login already exists for this employee or email');
      }
      throw err;
    }

    const result = employeeLoginResult(employee.id, userId, email, temporaryPassword);
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'SUPER_ADMIN', action: 'employee_login_created',
      entityType: 'employee', entityId: employee.id,
      after: { userId, email, role: 'EMPLOYEE' },
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({ success: true, data: result });
  }),
);

/** Owner-only: resets an employee's HRMS password, revokes active sessions and returns a one-time temporary password. */
employeesRouter.post(
  '/:id/login/reset-password',
  requireMfaForPrivileged,
  requirePermission('roles:manage'),
  requireIdempotency,
  checkIdempotency,
  validateBody(employeeLoginBodySchema),
  asyncHandler(async (req, res) => {
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: {
        id: true, status: true, userId: true,
        user: { select: { id: true, email: true, isActive: true } },
      },
    });
    if (!employee) throw AppError.notFound();
    if (!employee.userId || !employee.user) {
      throw AppError.badRequest('This employee does not have an HRMS login yet');
    }
    if (employee.status === 'OFFBOARDED' || !employee.user.isActive) {
      throw AppError.conflict('Reactivate the employee and login before resetting the password');
    }

    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(temporaryPassword);
    await prisma.$transaction([
      prisma.user.update({
        where: { id: employee.userId },
        data: { passwordHash, failedLogins: 0, lockedUntil: null },
      }),
      prisma.passwordHistory.create({ data: { userId: employee.userId, passwordHash } }),
      prisma.session.updateMany({
        where: { userId: employee.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    const result = employeeLoginResult(employee.id, employee.userId, employee.user.email, temporaryPassword);
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'SUPER_ADMIN', action: 'employee_login_password_reset',
      entityType: 'employee', entityId: employee.id,
      before: { userId: employee.userId },
      after: { userId: employee.userId, email: employee.user.email, sessionsRevoked: true },
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    res.set('Cache-Control', 'no-store');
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
  kind: z.enum(DOCUMENT_KINDS),
  mimeType: z.string().trim().min(5).max(120),
  sizeBytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
}).strict();

const blobUploadPayloadSchema = presignSchema.extend({ storageKey: z.string().min(10).max(300) }).strict();

employeesRouter.post(
  '/:id/documents/presign',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  validateBody(presignSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof presignSchema>;
    if (!isAllowedMimeForKind(body.kind, body.mimeType)) {
      throw AppError.badRequest('Unsupported document type for this category');
    }
    const provider = getDocumentStorageProvider();
    if (!provider) throw AppError.serviceUnavailable('Private document storage is not configured');
    const employee = await getPrisma().employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);
    const storageKey = buildStorageKey(employee.id, body.mimeType);
    if (provider === 'vercel_blob') {
      return res.json({
        success: true,
        data: {
          provider,
          storageKey,
          handleUploadPath: `/employees/${employee.id}/documents/blob-upload`,
          expiresInSeconds: 120,
          maxBytes: MAX_DOCUMENT_BYTES,
        },
      });
    }
    const signed = await presignStorageUpload(provider, storageKey, body.mimeType, body.sizeBytes);
    return res.json({ success: true, data: { provider, storageKey, ...signed } });
  }),
);

employeesRouter.post(
  '/:id/documents/blob-upload',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  asyncHandler(async (req, res) => {
    if (getDocumentStorageProvider() !== 'vercel_blob') {
      throw AppError.serviceUnavailable('Private document storage is not configured');
    }
    const employee = await getPrisma().employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);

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
        const { kind, mimeType, sizeBytes, storageKey } = parsed.data;
        if (!isAllowedMimeForKind(kind, mimeType)) {
          throw AppError.badRequest('Unsupported document type for this category');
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

const docCreateSchema = presignSchema.extend({
  provider: z.enum(['s3', 'vercel_blob']).optional(),
  storageKey: z.string().min(10).max(300),
  originalName: z.string().trim().min(1).max(180).optional(),
}).strict();

employeesRouter.post(
  '/:id/documents',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(docCreateSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof docCreateSchema>;
    if (!isAllowedMimeForKind(body.kind, body.mimeType)) {
      throw AppError.badRequest('Unsupported document type for this category');
    }
    const provider: DocumentStorageProvider | null = body.provider ?? getDocumentStorageProvider();
    if (!provider || !isDocumentStorageConfiguredFor(provider)) {
      throw AppError.serviceUnavailable('Private document storage is not configured');
    }
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);
    await verifyUploadedStorageDocument(provider, body.storageKey, employee.id, body.sizeBytes, body.mimeType);

    const doc = await prisma.document.create({
      data: {
        employeeId: employee.id, kind: body.kind, s3Key: body.storageKey,
        storageProvider: provider, originalName: body.originalName ?? null,
        mimeType: body.mimeType, sizeBytes: body.sizeBytes, uploadedBy: req.actor!.userId,
      },
      select: {
        id: true, employeeId: true, kind: true, storageProvider: true, originalName: true,
        mimeType: true, sizeBytes: true, uploadedAt: true,
      },
    });

    if (body.kind === 'PROFILE_PHOTO') {
      const oldPhotos = await prisma.document.findMany({
        where: { employeeId: employee.id, kind: 'PROFILE_PHOTO', id: { not: doc.id } },
        select: { id: true, s3Key: true, storageProvider: true },
      });
      for (const old of oldPhotos) {
        try {
          await deleteStorageDocument(old.storageProvider, old.s3Key);
        } catch (err) {
          logger.warn({ err, documentId: old.id }, 'Old profile photo storage cleanup failed');
        }
      }
      if (oldPhotos.length) {
        await prisma.document.deleteMany({ where: { id: { in: oldPhotos.map((old) => old.id) } } });
      }
    }

    const result = {
      id: doc.id, employeeId: doc.employeeId, kind: doc.kind, provider: doc.storageProvider,
      originalName: doc.originalName, mimeType: doc.mimeType, sizeBytes: doc.sizeBytes, uploadedAt: doc.uploadedAt,
    };
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'document_uploaded',
      entityType: 'document', entityId: doc.id, after: result, ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: result });
  }),
);

employeesRouter.get(
  '/:id/documents',
  requireMfaForPrivileged,
  requirePermission('employee:read:all'),
  asyncHandler(async (req, res) => {
    if (!isDocumentStorageConfigured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);
    const docs = await prisma.document.findMany({
      where: { employeeId: employee.id },
      orderBy: { uploadedAt: 'desc' },
      select: {
        id: true, kind: true, s3Key: true, storageProvider: true, originalName: true,
        mimeType: true, sizeBytes: true, uploadedAt: true,
      },
    });
    const rows = await Promise.all(docs.map(async (doc) => {
      if (!isDocumentStorageConfiguredFor(doc.storageProvider)) {
        throw AppError.serviceUnavailable('Private document storage is not configured');
      }
      const signed = await presignStorageDownload(doc.storageProvider, doc.s3Key);
      return {
        id: doc.id, kind: doc.kind, originalName: doc.originalName, mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes, uploadedAt: doc.uploadedAt, ...signed,
      };
    }));
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'employee_documents_listed',
      entityType: 'employee', entityId: employee.id,
      after: { count: rows.length, kinds: rows.map((row) => row.kind) },
      ipAddress: req.ip, requestId: req.id,
    });
    return res.json({ success: true, data: rows });
  }),
);

employeesRouter.delete(
  '/:id/documents/:docId',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  asyncHandler(async (req, res) => {
    const prisma = getPrisma();
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!employee) throw AppError.notFound();
    assertEmployeeAccess(req.actor!, employee);
    const doc = await prisma.document.findFirst({
      where: { id: req.params.docId, employeeId: employee.id },
      select: { id: true, kind: true, s3Key: true, storageProvider: true, mimeType: true, originalName: true },
    });
    if (!doc) throw AppError.notFound();
    try {
      await deleteStorageDocument(doc.storageProvider, doc.s3Key);
    } catch (err) {
      logger.warn({ err, documentId: doc.id }, 'Document storage deletion failed; removing metadata');
    }
    await prisma.document.delete({ where: { id: doc.id } });
    const result = { id: doc.id, deleted: true };
    await recordAudit(prisma, {
      actorUserId: req.actor!.userId, actorRole: 'HR', action: 'document_deleted',
      entityType: 'document', entityId: doc.id,
      before: { kind: doc.kind, mimeType: doc.mimeType, originalName: doc.originalName },
      ipAddress: req.ip, requestId: req.id,
    });
    recordIdempotency(result, req.path, req.header('idempotency-key')!);
    return res.json({ success: true, data: result });
  }),
);
