import { z } from 'zod';
import { verifyPassword } from './crypto.js';

export const PASSWORD_MIN_LENGTH = 12;
const COMMON_PASSWORDS = new Set([
  'password', 'password123', 'qwerty123456', 'admin123456', 'welcome123456',
  'swiftinstruments', 'swiftworkforce', 'letmein123456', 'changeme123456',
]);

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(128, 'Password is too long')
  .refine((p) => /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p), {
    message: 'Password must include uppercase, lowercase and a digit',
  })
  .refine((p) => !COMMON_PASSWORDS.has(p.toLowerCase()), {
    message: 'Password is too common',
  });

export function passwordPolicyError(password: string): string | null {
  const parsed = passwordSchema.safeParse(password);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? 'Password does not meet policy';
  return null;
}

/** Reject reuse of any of the last 5 passwords. */
export async function isPasswordReused(password: string, previousHashes: string[]): Promise<boolean> {
  for (const hash of previousHashes.slice(0, 5)) {
    if (await verifyPassword(password, hash)) return true;
  }
  return false;
}
