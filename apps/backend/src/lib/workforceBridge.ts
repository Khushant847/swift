import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { ApiError } from './http';

/**
 * Phase 9 — isolated asymmetric SSO bridge to the independent Swift Workforce HRMS.
 *
 * The CMS signs a single-use, <= 60s RS256 token with a HRMS-dedicated keypair.
 * HRMS verifies it against the pinned public key and resolves authorization from
 * its own database — no shared JWT_SECRET, no CMS DB access, no secrets in the SPA.
 */
export const BRIDGE_AUDIENCE = 'swift-workforce';
export const BRIDGE_PURPOSE = 'sso-bridge';
export const BRIDGE_LIFETIME_SECONDS = 45;
export const BRIDGE_COOKIE_NAME = 'swift_bridge_state';
export const BRIDGE_CALLBACK_PATH = '/workforce/auth/bridge';

export function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, '\n').trim();
}

export function bridgeIssuer(): string {
  return (env.HRMS_BRIDGE_ISSUER || env.PUBLIC_BASE_URL).replace(/\/+$/, '');
}

export function bridgeEnabled(): boolean {
  return env.HRMS_BRIDGE_ENABLED && normalizePem(env.HRMS_BRIDGE_PRIVATE_KEY_PEM).includes('PRIVATE KEY');
}

export interface BridgeTokenInput {
  adminId: string;
  email: string;
  privateKeyPem: string;
  issuer: string;
  redirectOrigin: string;
  lifetimeSeconds?: number;
}

export interface IssuedBridge {
  code: string;
  state: string;
  jti: string;
  redirectUrl: string;
  expiresInSeconds: number;
}

/** Pure token builder so signature, claims and expiry can be unit tested in isolation. */
export function buildBridgeToken(input: BridgeTokenInput): IssuedBridge {
  const privateKey = normalizePem(input.privateKeyPem);
  if (!privateKey.includes('PRIVATE KEY')) {
    throw ApiError.serviceUnavailable('SSO bridge signing key not configured');
  }
  const issuer = input.issuer.replace(/\/+$/, '');
  const redirectOrigin = input.redirectOrigin.replace(/\/+$/, '');
  if (!issuer || !redirectOrigin || new URL(issuer).origin !== new URL(redirectOrigin).origin) {
    throw ApiError.badRequest('SSO bridge issuer and redirect origin must match');
  }
  const lifetime = input.lifetimeSeconds ?? BRIDGE_LIFETIME_SECONDS;
  if (lifetime > 60 || lifetime < 1) {
    throw ApiError.badRequest('SSO bridge token lifetime must be <= 60 seconds');
  }

  const state = randomBytes(24).toString('base64url'); // 32 chars, >= 16 required by HRMS
  const jti = randomUUID();
  const redirectUri = `${redirectOrigin}${BRIDGE_CALLBACK_PATH}`;

  // Claims mirror hrms/src/shared/sso.ts verifyBridgeToken() exactly.
  const code = jwt.sign(
    {
      sub: input.adminId,
      email: input.email,
      purpose: BRIDGE_PURPOSE,
      nonce: state,
      jti,
      redirect_uri: redirectUri,
    },
    privateKey,
    { algorithm: 'RS256', issuer, audience: BRIDGE_AUDIENCE, expiresIn: lifetime },
  );

  const url = new URL(redirectUri);
  url.searchParams.set('code', code);
  url.searchParams.set('state', state);
  return { code, state, jti, redirectUrl: url.toString(), expiresInSeconds: lifetime };
}

export function issueBridgeToken(admin: { id: string; email: string }): IssuedBridge {
  if (!bridgeEnabled()) {
    throw ApiError.serviceUnavailable('Swift Workforce bridge is not configured');
  }
  return buildBridgeToken({
    adminId: admin.id,
    email: admin.email,
    privateKeyPem: env.HRMS_BRIDGE_PRIVATE_KEY_PEM,
    issuer: bridgeIssuer(),
    redirectOrigin: env.PUBLIC_BASE_URL,
  });
}
