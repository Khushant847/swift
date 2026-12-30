import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Actor, HrmsRole } from './rbac.js';
import { employeeScopeWhere, hasRole } from './rbac.js';
import { getPrisma } from './prisma.js';
import { AppError } from './errors.js';
import { sha256Hex } from './crypto.js';
import { enqueueIdempotent } from './queues.js';
import { recordAudit } from './audit.js';
import { buildReportKey, REPORT_SIGNED_URL_SECONDS, reportStorage } from './reportStorage.js';
import { enqueueNotification } from './notifications.js';
import {
  REPORT_FORMATS,
  REPORT_FORMAT_META,
  csvCell,
  csvDocument,
  serializeReport,
  type ReportCell,
  type ReportFormat,
  type ReportTable,
} from './reportFormats.js';

export { csvCell, csvDocument } from './reportFormats.js';

export const REPORT_EXPORT_TTL_MS = 24 * 3600 * 1000; // generated files expire after 24h
const MAX_ROWS = 500; // bounded for up to 100 employees

const HR_ROLES: HrmsRole[] = ['SUPER_ADMIN', 'HR_ADMIN'];
const MANAGER_ROLES: HrmsRole[] = ['SUPER_ADMIN', 'HR_ADMIN', 'MANAGER'];
const ALL_ROLES: HrmsRole[] = ['SUPER_ADMIN', 'HR_ADMIN', 'MANAGER', 'EMPLOYEE'];

export const REPORT_CATALOG = {
  'own-attendance': { roles: ALL_ROLES, scope: 'SELF' },
  'own-tasks': { roles: ALL_ROLES, scope: 'SELF' },
  'own-leave': { roles: ALL_ROLES, scope: 'SELF' },
  'team-attendance': { roles: MANAGER_ROLES, scope: 'MANAGER' },
  'team-tasks': { roles: MANAGER_ROLES, scope: 'MANAGER' },
  'team-leave': { roles: MANAGER_ROLES, scope: 'MANAGER' },
  'employee-directory': { roles: HR_ROLES, scope: 'ALL' },
  'attendance': { roles: HR_ROLES, scope: 'ALL' },
  'tasks': { roles: HR_ROLES, scope: 'ALL' },
  'leave': { roles: HR_ROLES, scope: 'ALL' },
  'payroll': { roles: HR_ROLES, scope: 'ALL' },
} as const;

export type ReportKind = keyof typeof REPORT_CATALOG;
export const REPORT_KINDS = Object.keys(REPORT_CATALOG) as [ReportKind, ...ReportKind[]];
export const reportKindSchema = z.enum(REPORT_KINDS);
export const reportFormatSchema = z.enum(REPORT_FORMATS);

export const REPORT_DISPLAY_NAMES: Record<ReportKind, string> = {
  'own-attendance': 'My attendance',
  'own-tasks': 'My tasks',
  'own-leave': 'My leave',
  'team-attendance': 'Team attendance',
  'team-tasks': 'Team tasks',
  'team-leave': 'Team leave',
  'employee-directory': 'Employee directory',
  'attendance': 'All attendance',
  'tasks': 'All tasks',
  'leave': 'All leave',
  'payroll': 'Payroll',
};

export { REPORT_FORMATS, REPORT_FORMAT_META };
export type { ReportFormat };

export const exportRequestSchema = z.object({
  kind: reportKindSchema,
  format: reportFormatSchema,
}).strict();

export type ExportRequest = z.infer<typeof exportRequestSchema>;

export function reportKindsForActor(actor: Actor): ReportKind[] {
  return REPORT_KINDS.filter((kind) => hasRole(actor, [...REPORT_CATALOG[kind].roles]));
}

export function assertReportAccess(actor: Actor, kind: ReportKind): void {
  if (!hasRole(actor, [...REPORT_CATALOG[kind].roles])) {
    throw AppError.forbidden('Not authorized for this report type');
  }
}

interface ExportScope {
  kind: ReportKind;
  scope: 'SELF' | 'MANAGER' | 'ALL';
}

export interface ExportSnapshot {
  actorUserId: string;
  actorRole: HrmsRole;
  scopeDepartmentId: string | null;
  employeeId: string | null;
}

function actorFromSnapshot(requestedBy: string, params: unknown): Actor {
  const p = params as ExportSnapshot | null;
  if (
    !p || typeof p !== 'object' || p.actorUserId !== requestedBy ||
    !['SUPER_ADMIN', 'HR_ADMIN', 'MANAGER', 'EMPLOYEE'].includes(p.actorRole)
  ) {
    throw AppError.conflict('Invalid export authorization snapshot');
  }
  return {
    userId: p.actorUserId,
    email: '',
    fullName: '',
    employeeId: typeof p.employeeId === 'string' ? p.employeeId : null,
    mfaEnabled: true,
    grants: [{
      role: p.actorRole,
      scopeDepartmentId: typeof p.scopeDepartmentId === 'string' ? p.scopeDepartmentId : null,
    }],
  };
}

export function snapshotForActor(actor: Actor): ExportSnapshot {
  const grant = actor.grants[0];
  return {
    actorUserId: actor.userId,
    actorRole: grant?.role ?? 'EMPLOYEE',
    scopeDepartmentId: grant?.scopeDepartmentId ?? null,
    employeeId: actor.employeeId,
  };
}

function employeeWhere(actor: Actor, spec: ExportScope): Prisma.EmployeeWhereInput {
  if (spec.scope === 'SELF') return { id: actor.employeeId ?? '__none__' };
  if (spec.scope === 'ALL') return {};
  return employeeScopeWhere(actor) as Prisma.EmployeeWhereInput;
}

/**
 * Build role-scoped report rows from read-only views; never writes to other modules' tables.
 * The same table feeds on-screen preview and every export format.
 */
export async function buildReportData(actor: Actor, kind: ReportKind): Promise<ReportTable> {
  assertReportAccess(actor, kind);
  const spec: ExportScope = { kind, scope: REPORT_CATALOG[kind].scope };
  const prisma = getPrisma();
  const where = employeeWhere(actor, spec);

  if (kind === 'employee-directory') {
    const rows = await prisma.employee.findMany({
      where,
      select: {
        employeeCode: true, fullName: true, status: true, joiningDate: true,
        department: { select: { name: true } },
      },
      orderBy: { employeeCode: 'asc' },
      take: MAX_ROWS,
    });
    return {
      columns: ['Employee Code', 'Full Name', 'Status', 'Joining Date', 'Department'],
      rows: rows.map((r) => [r.employeeCode, r.fullName, r.status, r.joiningDate, r.department.name]),
    };
  }

  if (kind === 'own-attendance' || kind === 'team-attendance' || kind === 'attendance') {
    const rows = await prisma.attendanceDay.findMany({
      where: { employee: where },
      select: {
        workDate: true, status: true, workedMinutes: true, overtimeMinutes: true, isCorrected: true,
        employee: { select: { employeeCode: true, fullName: true } },
      },
      orderBy: [{ workDate: 'desc' }, { employeeId: 'asc' }],
      take: MAX_ROWS,
    });
    return {
      columns: ['Employee Code', 'Full Name', 'Work Date', 'Status', 'Worked Minutes', 'Overtime Minutes', 'Corrected'],
      rows: rows.map((r) => [
        r.employee.employeeCode, r.employee.fullName, r.workDate, r.status,
        r.workedMinutes, r.overtimeMinutes, r.isCorrected,
      ]),
    };
  }

  if (kind === 'own-tasks' || kind === 'team-tasks' || kind === 'tasks') {
    let taskWhere: Prisma.TaskWhereInput;
    if (spec.scope === 'SELF') {
      taskWhere = { assignedToEmployeeId: actor.employeeId ?? '__none__' };
    } else if (spec.scope === 'MANAGER') {
      const deptId = actor.grants.find((g) => g.role === 'MANAGER')?.scopeDepartmentId ?? '__none__';
      taskWhere = {
        OR: [{ assignedToEmployeeId: actor.employeeId ?? '__none__' }, { assignedToDepartmentId: deptId }],
      };
    } else {
      taskWhere = {};
    }
    const rows = await prisma.task.findMany({
      where: taskWhere,
      select: {
        title: true, status: true, priority: true, dueAt: true, completedAt: true,
        assignedToEmployeeId: true,
      },
      orderBy: { createdAt: 'desc' },
      take: MAX_ROWS,
    });
    const assigneeIds = [...new Set(rows.map((r) => r.assignedToEmployeeId).filter((id): id is string => Boolean(id)))];
    const assignees = assigneeIds.length
      ? await prisma.employee.findMany({
        where: { id: { in: assigneeIds } },
        select: { id: true, employeeCode: true, fullName: true },
        take: 100,
      })
      : [];
    const byId = new Map(assignees.map((e) => [e.id, e]));
    return {
      columns: ['Title', 'Status', 'Priority', 'Due At', 'Completed At', 'Assigned Code', 'Assigned Name'],
      rows: rows.map((r) => {
        const assignee = r.assignedToEmployeeId ? byId.get(r.assignedToEmployeeId) : undefined;
        return [
          r.title, r.status, r.priority, r.dueAt, r.completedAt,
          assignee?.employeeCode ?? '', assignee?.fullName ?? '',
        ];
      }),
    };
  }

  if (kind === 'own-leave' || kind === 'team-leave' || kind === 'leave') {
    const rows = await prisma.leaveRequest.findMany({
      where: { employee: where },
      select: {
        fromDate: true, toDate: true, days: true, reason: true, status: true,
        employee: { select: { employeeCode: true, fullName: true } },
        leaveType: { select: { name: true } },
      },
      orderBy: { fromDate: 'desc' },
      take: MAX_ROWS,
    });
    return {
      columns: ['Employee Code', 'Full Name', 'Leave Type', 'From Date', 'To Date', 'Days', 'Status', 'Reason'],
      rows: rows.map((r) => [
        r.employee.employeeCode, r.employee.fullName, r.leaveType.name,
        r.fromDate, r.toDate, r.days.toFixed(1), r.status, r.reason,
      ]),
    };
  }

  // Payroll is HR/Owner only (assertReportAccess above); salary amounts never reach other roles.
  const rows = await prisma.payrollItem.findMany({
    select: {
      basic: true, hra: true, allowances: true, incentives: true, overtime: true,
      deductions: true, advances: true, unpaidLeave: true, statutory: true, netPay: true,
      payrollRun: { select: { periodMonth: true } },
      employee: { select: { employeeCode: true, fullName: true } },
    },
    orderBy: [{ payrollRun: { periodMonth: 'desc' } }, { employeeId: 'asc' }],
    take: MAX_ROWS,
  });
  return {
    columns: ['Period', 'Employee Code', 'Full Name', 'Basic', 'HRA', 'Allowances', 'Incentives', 'Overtime', 'LOP', 'Statutory', 'Advances', 'Deductions', 'Net Pay'],
    rows: rows.map((r) => [
      r.payrollRun.periodMonth, r.employee.employeeCode, r.employee.fullName,
      r.basic.toFixed(2), r.hra.toFixed(2), r.allowances.toFixed(2), r.incentives.toFixed(2),
      r.overtime.toFixed(2), r.unpaidLeave.toFixed(2), r.statutory.toFixed(2),
      r.advances.toFixed(2), r.deductions.toFixed(2), r.netPay.toFixed(2),
    ]),
  };
}

/** Build a role-scoped CSV from read-only views (kept for callers/tests that need raw CSV). */
export async function buildReportCsv(actor: Actor, kind: ReportKind): Promise<string> {
  const table = await buildReportData(actor, kind);
  return csvDocument(table.columns, table.rows);
}

export interface AuditMeta {
  actorUserId: string;
  actorRole: string;
  ipAddress?: string | null;
  requestId?: string | null;
}

export async function requestReportExport(actor: Actor, input: ExportRequest, meta: AuditMeta) {
  assertReportAccess(actor, input.kind);
  if (!reportStorage().isConfigured()) {
    throw AppError.serviceUnavailable(
      'Private report storage is not configured. Add Vercel Blob storage or S3 credentials to the HRMS environment.',
    );
  }
  const row = await getPrisma().reportExport.create({
    data: {
      requestedBy: actor.userId,
      kind: input.kind,
      format: input.format,
      paramsJson: snapshotForActor(actor) as unknown as Prisma.InputJsonValue,
      status: 'QUEUED',
    },
  });
  await enqueueIdempotent('report-generate', sha256Hex(`report:${row.id}`), {
    idempotencyKey: row.id,
    payload: { exportId: row.id },
  });
  await recordAudit(getPrisma(), {
    ...meta,
    action: 'report_export_requested',
    entityType: 'ReportExport',
    entityId: row.id,
    after: { kind: row.kind, format: row.format },
  });
  return row;
}

/** Worker-side generation; idempotent on READY, failures never throw into DLQ thrash. */
export async function generateReportExport(exportId: string): Promise<{ id: string; status: string }> {
  const prisma = getPrisma();
  const row = await prisma.reportExport.findUnique({ where: { id: exportId } });
  if (!row) throw new Error('ReportExport not found');
  if (row.status === 'READY') return { id: row.id, status: 'READY' };

  try {
    const actor = actorFromSnapshot(row.requestedBy, row.paramsJson);
    const kind = row.kind as ReportKind;
    assertReportAccess(actor, kind);
    const formatParsed = reportFormatSchema.safeParse(row.format);
    if (!formatParsed.success) throw AppError.badRequest('Unsupported report format');
    const format = formatParsed.data;
    const generatedAt = new Date();
    const table = await buildReportData(actor, kind);
    const rendered = serializeReport(format, table, {
      kind,
      title: REPORT_DISPLAY_NAMES[kind] ?? 'Report',
      generatedAt,
    });
    const key = buildReportKey(row.id, row.kind, format);
    const { bytes } = await reportStorage().putReport(key, rendered.content, rendered.contentType);
    const completedAt = new Date();
    await prisma.reportExport.update({
      where: { id: row.id },
      data: {
        status: 'READY', s3Key: key, fileBytes: bytes, completedAt,
        expiresAt: new Date(completedAt.getTime() + REPORT_EXPORT_TTL_MS), error: null,
      },
    });
    await recordAudit(prisma, {
      actorUserId: row.requestedBy,
      actorRole: (row.paramsJson as unknown as ExportSnapshot | null)?.actorRole ?? 'EMPLOYEE',
      action: 'report_export_generated',
      entityType: 'ReportExport',
      entityId: row.id,
      after: { kind: row.kind, format, fileBytes: bytes },
    });
    // Generic preview only - never include report contents or salary data.
    const reportLabel = REPORT_DISPLAY_NAMES[kind] ?? 'Report';
    const formatLabel = REPORT_FORMAT_META[format].label.replace(/ \(.+\)$/, '');
    await enqueueNotification({
      eventId: `report-ready:${row.id}`,
      userId: row.requestedBy,
      title: 'Report ready',
      body: `Your ${reportLabel} ${formatLabel} export is ready to download in Reports.`,
      kind: 'REPORT_READY',
    });
    return { id: row.id, status: 'READY' };
  } catch (err) {
    const safeError = err instanceof AppError ? err.message : 'Report generation failed';
    await prisma.reportExport.update({
      where: { id: row.id },
      data: { status: 'FAILED', error: safeError.slice(0, 200) },
    });
    await recordAudit(prisma, {
      actorUserId: row.requestedBy,
      actorRole: (row.paramsJson as unknown as ExportSnapshot | null)?.actorRole ?? 'EMPLOYEE',
      action: 'report_export_failed',
      entityType: 'ReportExport',
      entityId: row.id,
      after: { kind: row.kind, reason: safeError.slice(0, 120) },
    });
    return { id: row.id, status: 'FAILED' };
  }
}

export async function getReportDownload(row: {
  id: string; requestedBy: string; status: string; s3Key: string | null; expiresAt: Date | null; kind: string;
}, actor: Actor, meta: AuditMeta) {
  if (row.requestedBy !== actor.userId) throw AppError.notFound('Export not found');
  if (row.status !== 'READY' || !row.s3Key) throw AppError.conflict('Export is not ready');
  if (!row.expiresAt || row.expiresAt.getTime() <= Date.now()) {
    throw new AppError(410, 'EXPORT_EXPIRED', 'Export has expired; request a new one');
  }
  const signed = await reportStorage().presignDownload(row.s3Key, REPORT_SIGNED_URL_SECONDS);
  await recordAudit(getPrisma(), {
    ...meta,
    action: 'report_downloaded',
    entityType: 'ReportExport',
    entityId: row.id,
    after: { kind: row.kind, expiresInSeconds: signed.expiresInSeconds },
  });
  return signed;
}

export async function previewReport(actor: Actor, kind: ReportKind, meta: AuditMeta) {
  const table = await buildReportData(actor, kind);
  await recordAudit(getPrisma(), {
    ...meta,
    action: 'report_previewed',
    entityType: 'Report',
    entityId: kind,
    after: { kind, rowCount: table.rows.length },
  });
  return {
    kind,
    label: REPORT_DISPLAY_NAMES[kind],
    columns: table.columns,
    rows: table.rows as ReportCell[][],
    rowCount: table.rows.length,
    generatedAt: new Date().toISOString(),
    maxRows: MAX_ROWS,
  };
}
