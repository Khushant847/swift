import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors.js';
import { loadSession, verifySessionCsrf } from '../../shared/session.js';
import { assertPermission, requireRole, type HrmsRole, type Permission } from '../../shared/rbac.js';
import { asyncHandler } from '../../shared/errors.js';

export const requireAuth = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const ctx = await loadSession(req);
  if (!ctx) throw AppError.unauthorized('Session expired or invalid');
  await verifySessionCsrf(req, ctx);
  req.sessionCtx = ctx;
  req.actor = ctx.actor;
  next();
});

export const requireRoles = (...roles: HrmsRole[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.actor) return next(AppError.unauthorized());
    try {
      requireRole(req.actor, roles);
      next();
    } catch (err) {
      next(err);
    }
  };

export const requirePermission = (permission: Permission) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.actor) return next(AppError.unauthorized());
    try {
      assertPermission(req.actor, permission);
      next();
    } catch (err) {
      next(err);
    }
  };
