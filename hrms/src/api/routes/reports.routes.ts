import { Router } from 'express';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { highestRole } from '../../shared/rbac.js';
import { requireAuth, requireMfaForPrivileged } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import { exportLimiter } from '../../shared/rateLimit.js';
import {
  exportRequestSchema, getReportDownload, previewReport, reportKindSchema, reportKindsForActor, requestReportExport,
} from '../../shared/reports.js';

export const reportsRouter = Router();
reportsRouter.use(requireAuth);

const meta = (req: import('express').Request) => ({
  actorUserId: req.actor!.userId,
  actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
  ipAddress: req.ip,
  requestId: req.id,
});

reportsRouter.get('/kinds', asyncHandler(async (req, res) => {
  return res.json({ success: true, data: reportKindsForActor(req.actor!) });
}));

reportsRouter.get('/preview/:kind', requireMfaForPrivileged, asyncHandler(async (req, res) => {
  const parsed = reportKindSchema.safeParse(req.params.kind);
  if (!parsed.success) throw AppError.notFound('Report not found');
  const data = await previewReport(req.actor!, parsed.data, meta(req));
  return res.json({ success: true, data });
}));

reportsRouter.get('/exports', asyncHandler(async (req, res) => {
  const rows = await getPrisma().reportExport.findMany({
    where: { requestedBy: req.actor!.userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: {
      id: true, kind: true, format: true, status: true, fileBytes: true,
      error: true, completedAt: true, expiresAt: true, createdAt: true,
    },
  });
  return res.json({ success: true, data: rows });
}));

reportsRouter.post(
  '/exports',
  requireMfaForPrivileged,
  exportLimiter,
  requireIdempotency,
  checkIdempotency,
  validateBody(exportRequestSchema),
  asyncHandler(async (req, res) => {
    const row = await requestReportExport(req.actor!, req.body, meta(req));
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(202).json({
      success: true,
      data: {
        id: row.id, kind: row.kind, format: row.format, status: row.status, queued: true,
      },
    });
  }),
);

reportsRouter.get('/exports/:id', asyncHandler(async (req, res) => {
  const id = req.params.id;
  if (!id) throw AppError.notFound();
  const row = await getPrisma().reportExport.findFirst({
    where: { id, requestedBy: req.actor!.userId },
    select: {
      id: true, kind: true, format: true, status: true, fileBytes: true,
      error: true, completedAt: true, expiresAt: true, createdAt: true,
    },
  });
  if (!row) throw AppError.notFound('Export not found');
  return res.json({ success: true, data: row });
}));

reportsRouter.get('/exports/:id/download', asyncHandler(async (req, res) => {
  const id = req.params.id;
  if (!id) throw AppError.notFound();
  const row = await getPrisma().reportExport.findUnique({ where: { id } });
  if (!row) throw AppError.notFound('Export not found');
  const signed = await getReportDownload(row, req.actor!, meta(req));
  return res.json({ success: true, data: signed });
}));
