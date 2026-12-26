import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { randomToken, sha256Hex } from './crypto.js';
import { env, isProd } from './config.js';
import { AppError } from './errors.js';
import { getPrisma } from './prisma.js';
import type { Actor, ActiveGrant, HrmsRole } from './rbac.js';

export interface SessionContext {
  actor: Actor;
  sessionId: string;
}

const ACTIVE_GRANT_FILTER = { revokedAt: null };
export const CSRF_COOKIE_NAME = 'swift_hrms_csrf';

export function setSessionCookies(res: Response, token: string, csrfToken: string): void {
  res.cookie(env.SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax', // top-level navigation from the CMS admin bridge on the same site
    path: env.COOKIE_PATH, // /workforce — never sent to website or /admin
    maxAge: env.SESSION_IDLE_MINUTES * 60 * 1000,
  });
  // Double-submit CSRF token readable by the HRMS frontend only; verified against DB hash.
  res.cookie(CSRF_COOKIE_NAME, csrfToken, {
    httpOnly: false,
    secure: isProd,
    sameSite: 'lax',
    path: env.COOKIE_PATH,
    maxAge: env.SESSION_IDLE_MINUTES * 60 * 1000,
  });
}

export function clearSessionCookies(res: Response): void {
  for (const name of [env.SESSION_COOKIE_NAME, CSRF_COOKIE_NAME]) {
    res.clearCookie(name, { httpOnly: name === env.SESSION_COOKIE_NAME, secure: isProd, sameSite: 'lax', path: env.COOKIE_PATH });
  }
}

/** Creates an HRMS session; only token hashes are stored, never raw tokens. */
export async function createSession(input: {
  userId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<{ token: string; csrfToken: string; sessionId: string }> {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const now = new Date();
  const session = await getPrisma().session.create({
    data: {
      userId: input.userId,
      jti: randomToken(16),
      csrfTokenHash: sha256Hex(csrfToken),
      expiresAt: new Date(now.getTime() + env.SESSION_IDLE_MINUTES * 60 * 1000),
      lastSeenAt: now,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent?.slice(0, 400) ?? null,
    },
  });
  return { token: `${session.id}.${token}`, csrfToken, sessionId: session.id };
}

export async function loadSession(req: Request): Promise<SessionContext | null> {
  const raw = req.cookies?.[env.SESSION_COOKIE_NAME] as string | undefined;
  if (!raw) return null;
  const [sessionId] = raw.split('.');
  if (!sessionId) return null;

  const prisma = getPrisma();
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      user: {
        include: {
          grants: { where: ACTIVE_GRANT_FILTER },
          employee: { select: { id: true } },
        },
      },
    },
  });
  if (!session || session.revokedAt || !session.user.isActive) return null;

  const now = new Date();
  const absoluteCutoff = new Date(session.createdAt.getTime() + env.SESSION_ABSOLUTE_MINUTES * 60 * 1000);
  if (session.expiresAt <= now || absoluteCutoff <= now) {
    await revokeSession(session.id);
    return null;
  }

  // Sliding idle window: refresh at most once per minute.
  if (now.getTime() - session.lastSeenAt.getTime() > 60_000) {
    await prisma.session.update({
      where: { id: session.id },
      data: { lastSeenAt: now, expiresAt: new Date(now.getTime() + env.SESSION_IDLE_MINUTES * 60 * 1000) },
    });
  }

  const grants: ActiveGrant[] = session.user.grants.map((g) => ({
    role: g.role as HrmsRole,
    scopeDepartmentId: g.scopeDepartmentId,
  }));

  return {
    sessionId: session.id,
    actor: {
      userId: session.user.id,
      email: session.user.email,
      fullName: session.user.fullName,
      employeeId: session.user.employee?.id ?? null,
      mfaEnabled: session.user.mfaEnabled,
      grants,
    },
  };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await getPrisma().session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function verifySessionCsrf(req: Request, ctx: SessionContext): Promise<void> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const headerToken = req.header('x-csrf-token');
  const cookieToken = req.cookies?.[CSRF_COOKIE_NAME] as string | undefined;
  if (!headerToken || !cookieToken || headerToken !== cookieToken || headerToken.length < 16) {
    throw AppError.forbidden('Missing or mismatched CSRF token');
  }
  const session = await getPrisma().session.findUnique({
    where: { id: ctx.sessionId },
    select: { csrfTokenHash: true },
  });
  const expected = Buffer.from(session?.csrfTokenHash ?? '', 'hex');
  const actual = Buffer.from(sha256Hex(headerToken), 'hex');
  if (expected.length !== actual.length || expected.length === 0 || !timingSafeEqual(expected, actual)) {
    throw AppError.forbidden('Invalid CSRF token');
  }
}
