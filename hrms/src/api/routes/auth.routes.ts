import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../shared/config.js';
import { decryptField, encryptField, hashPassword, randomToken, sha256Hex, verifyPassword } from '../../shared/crypto.js';
import { passwordPolicyError, isPasswordReused } from '../../shared/passwordPolicy.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { getPrisma } from '../../shared/prisma.js';
import { hashIdentifier, recordAudit } from '../../shared/audit.js';
import { loginLimiter, mfaLimiter, resetLimiter, bridgeLimiter } from '../../shared/rateLimit.js';
import { createMfaChallenge, consumeMfaChallenge, generateTotpSecret, otpauthUri, verifyTotp } from '../../shared/mfa.js';
import { claimBridgeJti, resolveBridgedUser, verifyBridgeToken } from '../../shared/sso.js';
import { clearSessionCookies, createSession, setSessionCookies } from '../../shared/session.js';
import { hasRole } from '../../shared/rbac.js';
import { requireAuth } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { sendTransactionalMail } from '../../shared/mailer.js';
import { inc } from '../../shared/metrics.js';

export const authRouter = Router();

const loginSchema = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(128) }).strict();
const mfaVerifySchema = z.object({ challengeId: z.string().min(16).max(200), code: z.string().regex(/^\d{6}$/) }).strict();
const mfaSetupConfirmSchema = z.object({ enable: z.boolean(), code: z.string().regex(/^\d{6}$/).optional() }).strict();
const changePasswordSchema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(12).max(128) }).strict();
const resetRequestSchema = z.object({ email: z.string().email().max(200) }).strict();
const resetSchema = z.object({ token: z.string().min(24).max(200), newPassword: z.string().min(12).max(128) }).strict();
const bridgeSchema = z.object({ code: z.string().min(20).max(4096), state: z.string().min(16).max(200) }).strict();

async function completeLogin(user: { id: string; email: string; fullName: string }, req: import('express').Request, res: import('express').Response) {
  const session = await createSession({
    userId: user.id,
    ipAddress: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.header('user-agent') ?? null,
  });
  setSessionCookies(res, session.token, session.csrfToken);
  const prisma = getPrisma();
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), failedLogins: 0, lockedUntil: null } });
  await prisma.loginAttempt.create({
    data: { identifier: hashIdentifier(user.email), ipAddress: req.ip || null, outcome: 'success' },
  });
  await recordAudit(prisma, {
    actorUserId: user.id,
    actorRole: 'AUTH',
    action: 'login',
    entityType: 'session',
    entityId: session.sessionId,
    ipAddress: req.ip,
    userAgent: req.header('user-agent'),
    requestId: req.id,
  });
  return res.json({ success: true, data: { user: { id: user.id, email: user.email, fullName: user.fullName }, csrfToken: session.csrfToken } });
}

authRouter.post('/login', loginLimiter, validateBody(loginSchema), asyncHandler(async (req, res) => {
  const { email, password } = req.body as z.infer<typeof loginSchema>;
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
  const valid = await verifyPassword(password, user?.passwordHash);
  const identifier = hashIdentifier(email);

  const now = new Date();
  if (user?.lockedUntil && user.lockedUntil > now) {
    await prisma.loginAttempt.create({
      data: { identifier, ipAddress: req.ip || null, outcome: 'locked', reason: 'account_locked' },
    });
    const minutesLeft = Math.max(1, Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 60000));
    throw AppError.tooMany(
      `Account temporarily locked after 5 failed sign-in attempts. Try again in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}, or ask the Owner/HR Admin to reset your password.`,
    );
  }
  // Only reveal inactive status after the correct password is supplied (avoids account enumeration).
  if (user && valid && !user.isActive) {
    inc('hrms_login_failed_total');
    await prisma.loginAttempt.create({
      data: { identifier, ipAddress: req.ip || null, outcome: 'failed', reason: 'inactive' },
    });
    throw new AppError(
      403,
      'ACCOUNT_INACTIVE',
      'Your account is inactive. Ask the Owner or HR Admin to reactivate your login.',
    );
  }
  if (!user || !valid) {
    inc('hrms_login_failed_total');
    const failedCount = (user?.failedLogins ?? 0) + 1;
    const lock = user && user.isActive && !user.lockedUntil && failedCount >= 5;
    if (user && user.isActive) {
      await prisma.user.update({
        where: { id: user.id },
        data: lock
          ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + 15 * 60 * 1000) }
          : { failedLogins: failedCount },
      });
    }
    await prisma.loginAttempt.create({
      data: {
        identifier,
        ipAddress: req.ip || null,
        outcome: lock ? 'locked' : 'failed',
        reason: !user ? 'unknown_user' : 'bad_password',
      },
    });
    throw AppError.unauthorized(
      'Invalid email or password. Re-check the email spelling and Caps Lock, or use the eye button to verify your password. After 5 failed attempts, sign-in is locked for 15 minutes.',
    );
  }

  if (user.mfaEnabled) {
    const challengeId = await createMfaChallenge({ userId: user.id, purpose: 'login' });
    return res.json({ success: true, data: { mfaRequired: true, challengeId } });
  }
  return completeLogin(user, req, res);
}));

authRouter.post('/mfa/verify', mfaLimiter, validateBody(mfaVerifySchema), asyncHandler(async (req, res) => {
  const { challengeId, code } = req.body as z.infer<typeof mfaVerifySchema>;
  const challenge = await consumeMfaChallenge(challengeId);
  if (challenge.purpose !== 'login') throw AppError.unauthorized('Verification session expired or invalid. Please sign in again.');
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({ where: { id: challenge.userId } });
  if (!user || !user.isActive || !user.mfaEnabled || !user.mfaSecretEnc) {
    throw AppError.unauthorized('Account is unavailable or MFA is not set up. Please sign in again or contact the Owner/HR Admin.');
  }
  if (!verifyTotp(decryptField(user.mfaSecretEnc), code)) {
    inc('hrms_mfa_failed_total');
    await prisma.loginAttempt.create({
      data: { identifier: hashIdentifier(user.email), ipAddress: req.ip || null, outcome: 'mfa_failed' },
    });
    throw AppError.unauthorized('Invalid verification code. Open your authenticator app and enter the latest 6-digit code (codes change every 30 seconds).');
  }
  return completeLogin(user, req, res);
}));

authRouter.post('/mfa/setup', requireAuth, asyncHandler(async (req, res) => {
  const secret = generateTotpSecret();
  await getPrisma().user.update({
    where: { id: req.actor!.userId },
    data: { mfaSecretEnc: encryptField(secret), mfaEnabled: false },
  });
  await recordAudit(getPrisma(), {
    actorUserId: req.actor!.userId, actorRole: 'AUTH', action: 'mfa_setup_start',
    entityType: 'user', entityId: req.actor!.userId, ipAddress: req.ip, requestId: req.id,
  });
  return res.json({ success: true, data: { secret, otpauthUri: otpauthUri(req.actor!.email, secret) } });
}));

authRouter.post('/mfa/setup/confirm', requireAuth, mfaLimiter, validateBody(mfaSetupConfirmSchema), asyncHandler(async (req, res) => {
  const { enable, code } = req.body as z.infer<typeof mfaSetupConfirmSchema>;
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({ where: { id: req.actor!.userId } });
  if (!user?.mfaSecretEnc) throw AppError.badRequest('Run MFA setup first');

  if (enable) {
    if (!code || !verifyTotp(decryptField(user.mfaSecretEnc), code)) throw AppError.badRequest('Invalid authenticator code');
    await prisma.user.update({ where: { id: user.id }, data: { mfaEnabled: true } });
  } else {
    // Disabling active MFA requires a live second factor.
    if (user.mfaEnabled && (!code || !verifyTotp(decryptField(user.mfaSecretEnc), code))) {
      throw AppError.badRequest('Valid authenticator code required to disable MFA');
    }
    await prisma.user.update({ where: { id: user.id }, data: { mfaEnabled: false, mfaSecretEnc: null } });
  }
  await recordAudit(prisma, {
    actorUserId: user.id, actorRole: 'AUTH', action: 'mfa_config',
    entityType: 'user', entityId: user.id, after: { mfaEnabled: enable }, ipAddress: req.ip, requestId: req.id,
  });
  return res.json({ success: true, data: { mfaEnabled: enable } });
}));

authRouter.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const user = await getPrisma().user.findUnique({
    where: { id: req.actor!.userId },
    select: { id: true, email: true, fullName: true, mfaEnabled: true, employee: { select: { id: true, employeeCode: true } } },
  });
  return res.json({
    success: true,
    data: { user, grants: req.actor!.grants, csrfToken: req.cookies?.['swift_hrms_csrf'] ?? null },
  });
}));

authRouter.post('/logout', requireAuth, asyncHandler(async (req, res) => {
  await getPrisma().session.updateMany({
    where: { id: req.sessionCtx!.sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await recordAudit(getPrisma(), {
    actorUserId: req.actor!.userId, actorRole: 'AUTH', action: 'logout',
    entityType: 'session', entityId: req.sessionCtx!.sessionId, ipAddress: req.ip, requestId: req.id,
  });
  clearSessionCookies(res);
  return res.json({ success: true, data: { message: 'Logged out' } });
}));

authRouter.post('/password/change', requireAuth, validateBody(changePasswordSchema), asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body as z.infer<typeof changePasswordSchema>;
  const policyError = passwordPolicyError(newPassword);
  if (policyError) throw AppError.badRequest(policyError);
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({
    where: { id: req.actor!.userId },
    include: { passwordHistory: { orderBy: { createdAt: 'desc' }, take: 5 } },
  });
  if (!user) throw AppError.unauthorized();
  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    throw AppError.badRequest('Current password is incorrect');
  }
  if (await isPasswordReused(newPassword, [user.passwordHash ?? '', ...user.passwordHistory.map((h) => h.passwordHash)])) {
    throw AppError.badRequest('New password must differ from the last 5 passwords');
  }
  const hash = await hashPassword(newPassword);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: hash } }),
    prisma.passwordHistory.create({ data: { userId: user.id, passwordHash: hash } }),
    prisma.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
  await recordAudit(prisma, {
    actorUserId: user.id, actorRole: 'AUTH', action: 'password_change',
    entityType: 'user', entityId: user.id, ipAddress: req.ip, requestId: req.id,
  });
  clearSessionCookies(res);
  return res.json({ success: true, data: { message: 'Password updated. Please sign in again.' } });
}));

authRouter.post('/password/reset-request', resetLimiter, validateBody(resetRequestSchema), asyncHandler(async (req, res) => {
  const { email } = req.body as z.infer<typeof resetRequestSchema>;
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
  if (user?.isActive) {
    const token = randomToken(32);
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + 15 * 60 * 1000) },
    });
    // Phase 8 notification worker sends the actual link; failures must never leak account existence.
    await sendTransactionalMail({ to: user.email, subject: 'Swift Workforce password reset', text: 'Reset link requested' }).catch(() => {});
    await recordAudit(prisma, {
      actorUserId: user.id, actorRole: 'AUTH', action: 'password_reset_requested',
      entityType: 'user', entityId: user.id, ipAddress: req.ip, requestId: req.id,
    });
  }
  // Always identical response to prevent account enumeration.
  return res.json({
    success: true,
    data: {
      message: 'If the account exists and email delivery is configured, a reset link has been sent. If no email arrives, ask the Owner/HR Admin to reset your password from Employees.',
    },
  });
}));

authRouter.post('/password/reset', resetLimiter, validateBody(resetSchema), asyncHandler(async (req, res) => {
  const { token, newPassword } = req.body as z.infer<typeof resetSchema>;
  const policyError = passwordPolicyError(newPassword);
  if (policyError) throw AppError.badRequest(policyError);
  const prisma = getPrisma();
  const record = await prisma.passwordResetToken.findUnique({ where: { tokenHash: sha256Hex(token) } });
  if (!record || record.usedAt || record.expiresAt <= new Date()) {
    throw AppError.badRequest('Reset link is invalid or has expired');
  }
  const user = await prisma.user.findUnique({
    where: { id: record.userId },
    include: { passwordHistory: { orderBy: { createdAt: 'desc' }, take: 5 } },
  });
  if (!user?.isActive) throw AppError.badRequest('Reset link is invalid or has expired');
  if (await isPasswordReused(newPassword, [user.passwordHash ?? '', ...user.passwordHistory.map((h) => h.passwordHash)])) {
    throw AppError.badRequest('New password must differ from the last 5 passwords');
  }
  const hash = await hashPassword(newPassword);
  await prisma.$transaction([
    prisma.passwordResetToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
    prisma.user.update({ where: { id: user.id }, data: { passwordHash: hash, failedLogins: 0, lockedUntil: null } }),
    prisma.passwordHistory.create({ data: { userId: user.id, passwordHash: hash } }),
    prisma.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
  await recordAudit(prisma, {
    actorUserId: user.id, actorRole: 'AUTH', action: 'password_reset_completed',
    entityType: 'user', entityId: user.id, ipAddress: req.ip, requestId: req.id,
  });
  return res.json({ success: true, data: { message: 'Password reset. Please sign in.' } });
}));

/** Phase 9 single-plugin entry: short-lived asymmetric CMS token → HRMS session. */
authRouter.post('/bridge/exchange', bridgeLimiter, validateBody(bridgeSchema), asyncHandler(async (req, res) => {
  const { code, state } = req.body as z.infer<typeof bridgeSchema>;
  const claims = await verifyBridgeToken(code, env.BRIDGE_PUBLIC_KEY_PEM, state);
  if (!(await claimBridgeJti(claims.jti!))) {
    inc('hrms_sso_replay_rejected_total');
    throw AppError.unauthorized('SSO token already used');
  }
  const user = await resolveBridgedUser(claims.sub);
  if (!user) {
    inc('hrms_sso_unprovisioned_total');
    throw AppError.forbidden('HRMS access is not provisioned for this account');
  }
  // Privileged roles must have completed MFA in HRMS before privileged use.
  if (hasRole(user, ['SUPER_ADMIN', 'HR_ADMIN'])) {
    const dbUser = await getPrisma().user.findUnique({ where: { id: user.userId }, select: { mfaEnabled: true } });
    if (!dbUser?.mfaEnabled) {
      throw AppError.forbidden('MFA must be enabled before accessing privileged HRMS roles');
    }
  }
  const session = await createSession({
    userId: user.userId,
    ipAddress: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.header('user-agent') ?? null,
  });
  setSessionCookies(res, session.token, session.csrfToken);
  await recordAudit(getPrisma(), {
    actorUserId: user.userId,
    actorRole: 'SSO',
    action: 'sso_bridge_exchange',
    entityType: 'session',
    entityId: session.sessionId,
    ipAddress: req.ip,
    userAgent: req.header('user-agent'),
    requestId: req.id,
  });
  return res.json({ success: true, data: { user: { id: user.userId, email: user.email, fullName: user.fullName }, csrfToken: session.csrfToken } });
}));

/** Public JWKS for future standards-based OIDC integration (public key only). */
authRouter.get('/jwks', asyncHandler(async (_req, res) => {
  if (!env.HRMS_JWT_PUBLIC_KEY_PEM) return res.json({ keys: [] });
  const { importSPKI, exportJWK } = await import('jose');
  const key = await importSPKI(env.HRMS_JWT_PUBLIC_KEY_PEM, 'RS256');
  const jwk = await exportJWK(key);
  return res.json({ keys: [{ ...jwk, use: 'sig', alg: 'RS256', kid: 'hrms-primary' }] });
}));
