import { randomToken, sha256Hex } from './crypto.js';
import { getRedis } from './redis.js';
import { AppError } from './errors.js';

const otplib = (await import('otplib')).default as typeof import('otplib');
export const authenticator = otplib.authenticator;
authenticator.options = { window: 1, step: 30, digits: 6 };

export function generateTotpSecret(): string {
  return authenticator.generateSecret();
}

export function otpauthUri(email: string, secret: string): string {
  return authenticator.keyuri(email, 'Swift Workforce HRMS', secret);
}

export function verifyTotp(secret: string, code: string): boolean {
  return authenticator.verify({ token: code.replace(/\s/g, ''), secret });
}

export interface MfaChallenge {
  userId: string;
  purpose: 'login' | 'disable';
}

/** Short-lived single-use MFA challenge stored in Redis (5 min TTL). */
export async function createMfaChallenge(challenge: MfaChallenge): Promise<string> {
  const id = randomToken(24);
  await getRedis().set(`hrms:mfa:${sha256Hex(id)}`, JSON.stringify(challenge), 'EX', 300);
  return id;
}

export async function consumeMfaChallenge(id: string): Promise<MfaChallenge> {
  const key = `hrms:mfa:${sha256Hex(id)}`;
  const raw = await getRedis().getdel(key);
  if (!raw) throw AppError.unauthorized('Verification challenge expired or already used');
  return JSON.parse(raw) as MfaChallenge;
}
