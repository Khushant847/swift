import { Router } from 'express';
import { z } from 'zod';
import { env, isProd } from '../../config/env';
import { requireRole } from '../../middleware/auth';
import { bridgeLimiter } from '../../middleware/rateLimit';
import { validate } from '../../middleware/validate';
import { audit } from '../../lib/audit';
import { ApiError, asyncHandler, ok } from '../../lib/http';
import {
  BRIDGE_COOKIE_NAME,
  BRIDGE_LIFETIME_SECONDS,
  bridgeEnabled,
  issueBridgeToken,
} from '../../lib/workforceBridge';

export const workforceBridgeRouter = Router();

/** Capability probe so the single admin menu item never shows a dead link. */
workforceBridgeRouter.get('/workforce/bridge/status', (_req, res) => {
  return ok(res, { enabled: bridgeEnabled() });
});

// Mounted on adminRouter (requireAuth + originGuard already enforced).
workforceBridgeRouter.post(
  '/workforce/bridge',
  requireRole('super_admin'),
  bridgeLimiter,
  validate(z.object({}).strict()),
  asyncHandler(async (req, res) => {
    if (!bridgeEnabled()) throw ApiError.serviceUnavailable('Swift Workforce bridge is not configured');
    const admin = req.admin!;
    const issued = issueBridgeToken({ id: admin.sub, email: admin.email });

    // State is bound to this browser session (short-lived HttpOnly cookie) and
    // also carried in the top-level redirect; HRMS enforces nonce === state.
    res.cookie(BRIDGE_COOKIE_NAME, issued.state, {
      httpOnly: true,
      secure: isProd,
      sameSite: 'strict',
      path: '/',
      maxAge: BRIDGE_LIFETIME_SECONDS * 1000,
    });

    // Never log the token, state or jti value — only non-sensitive metadata.
    await audit({
      adminId: admin.sub,
      adminEmail: admin.email,
      action: 'sso_bridge',
      entity: 'workforce_bridge',
      details: { issuer: env.HRMS_BRIDGE_ISSUER || env.PUBLIC_BASE_URL, lifetimeSec: issued.expiresInSeconds },
      req,
    });
    return ok(res, { redirectUrl: issued.redirectUrl, expiresInSeconds: issued.expiresInSeconds });
  }),
);
