import { createHash } from 'node:crypto';
import { jwtVerify, importSPKI, type JWTPayload } from 'jose';
import { env } from './config.js';
import { AppError } from './errors.js';
import { getRedis } from './redis.js';
import { getPrisma } from './prisma.js';
import { inc } from './metrics.js';
import type { ActiveGrant, HrmsRole } from './rbac.js';

export interface BridgeClaims extends JWTPayload {
  sub: string;
  email?: string;
  purpose?: string;
  nonce?: string;
  jti?: string;
  redirect_uri?: string;
}

export const BRIDGE_MAX_LIFETIME_SECONDS = 60;

export function isAllowedRedirect(uri: string | undefined): boolean {
  if (!uri) return false;
  try {
    const parsed = new URL(uri);
    const allowed = env.BRIDGE_ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
    if (!allowed.includes(parsed.origin)) return false;
    if (env.BRIDGE_REQUIRED_PATH_PREFIX && !parsed.pathname.startsWith(env.BRIDGE_REQUIRED_PATH_PREFIX)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Pure cryptographic validation — easily unit tested with generated keypairs. */
export async function verifyBridgeToken(
  token: string,
  publicKeyPem: string,
  expectedState: string,
): Promise<BridgeClaims> {
  if (!publicKeyPem) throw AppError.serviceUnavailable('SSO bridge public key not configured');
  let claims: BridgeClaims;
  try {
    const key = await importSPKI(publicKeyPem, 'RS256');
    const result = await jwtVerify(token, key, {
      algorithms: ['RS256'],
      issuer: env.BRIDGE_ISSUER,
      audience: env.BRIDGE_AUDIENCE,
      clockTolerance: 2,
    });
    claims = result.payload as BridgeClaims;
  } catch {
    inc('hrms_sso_invalid_token_total');
    throw AppError.unauthorized('Invalid or expired SSO bridge token');
  }
  if (claims.purpose !== 'sso-bridge' || !claims.sub || !claims.jti || !claims.nonce) {
    inc('hrms_sso_invalid_token_total');
    throw AppError.unauthorized('Malformed SSO bridge token');
  }
  if (claims.nonce !== expectedState) {
    inc('hrms_sso_state_mismatch_total');
    throw AppError.unauthorized('SSO state mismatch');
  }
  if (claims.exp && claims.iat && claims.exp - claims.iat > BRIDGE_MAX_LIFETIME_SECONDS) {
    inc('hrms_sso_invalid_token_total');
    throw AppError.unauthorized('SSO token lifetime exceeds limit');
  }
  if (!isAllowedRedirect(claims.redirect_uri)) {
    inc('hrms_sso_bad_redirect_total');
    throw AppError.forbidden('SSO redirect URI not allowed');
  }
  return claims;
}

/** Atomic single-use replay guard backed by Redis. */
export async function claimBridgeJti(jti: string): Promise<boolean> {
  const key = `hrms:sso:jti:${createHash('sha256').update(jti).digest('hex')}`;
  const result = await getRedis().set(key, '1', 'EX', 300, 'NX');
  return result === 'OK';
}

export interface BridgedUser {
  userId: string;
  email: string;
  fullName: string;
  grants: ActiveGrant[];
}

/** Server-side identity + role resolution; CMS role claims NEVER grant HRMS authority. */
export async function resolveBridgedUser(cmsAdminId: string): Promise<BridgedUser | null> {
  const link = await getPrisma().ssoLink.findUnique({
    where: { cmsAdminId },
    include: {
      user: {
        include: { grants: { where: { revokedAt: null } } },
      },
    },
  });
  if (!link || !link.user.isActive || !link.user.grants.length) return null;
  return {
    userId: link.user.id,
    email: link.user.email,
    fullName: link.user.fullName,
    grants: link.user.grants.map((g) => ({
      role: g.role as HrmsRole,
      scopeDepartmentId: g.scopeDepartmentId,
    })),
  };
}
