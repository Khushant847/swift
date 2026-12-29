import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { env, isProd } from './config.js';

// OWASP Argon2id baseline: 19 MiB memory, 2 iterations, 1 lane.
const ARGON = { t: 2, m: 19456, p: 1, dkLen: 32 } as const;
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0c2FsdA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (str: string) => new Uint8Array(Buffer.from(str, 'base64'));

/** Pure-JS Argon2id (no native binary dependency), async to avoid blocking the event loop. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await argon2idAsync(new TextEncoder().encode(password), salt, {
    ...ARGON,
    maxmem: 64 * 1024 * 1024,
  });
  return `$argon2id$v=19$m=${ARGON.m},t=${ARGON.t},p=${ARGON.p}$${b64(salt)}$${b64(hash)}`;
}

/** Constant-work verification: unknown users still run one Argon2id derivation. */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const target = stored || DUMMY_HASH;
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(target);
  if (!match) return false;
  const [, m, t, p, saltB64, hashB64] = match;
  const expected = unb64(hashB64!);
  const actual = await argon2idAsync(new TextEncoder().encode(password), unb64(saltB64!), {
    m: Number(m),
    t: Number(t),
    p: Number(p),
    dkLen: expected.length,
    maxmem: 64 * 1024 * 1024,
  });
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function fieldKey(): Buffer {
  if (!env.FIELD_ENCRYPTION_KEY) {
    if (isProd) throw new Error('FIELD_ENCRYPTION_KEY is required in production');
    // Local dev only; deterministic so restarts can read local test data.
    return createHash('sha256').update('swift-workforce-dev-only-field-key').digest();
  }
  const key = Buffer.from(env.FIELD_ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) throw new Error('FIELD_ENCRYPTION_KEY must be 32 bytes base64-encoded');
  return key;
}

/** AES-256-GCM encryption for MFA secrets and sensitive employee fields. */
export function encryptField(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', fieldKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${b64(iv)}:${b64(cipher.getAuthTag())}:${b64(ct)}`;
}

export function decryptField(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Invalid encrypted field');
  const decipher = createDecipheriv('aes-256-gcm', fieldKey(), unb64(parts[1]!));
  decipher.setAuthTag(Buffer.from(unb64(parts[2]!)));
  return Buffer.concat([decipher.update(Buffer.from(unb64(parts[3]!))), decipher.final()]).toString('utf8');
}

export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');
/** Keyed hash for equality/dedupe checks on encrypted identifiers (Aadhaar/PAN). */
export const hmacField = (value: string) => createHmac('sha256', fieldKey()).update(value).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
/** Generates a one-time temporary password that satisfies the password policy. */
export function generateTemporaryPassword(): string {
  return `Sw-${randomToken(12)}-9aZ`;
}
