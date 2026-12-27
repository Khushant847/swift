import 'dotenv/config';
import { z } from 'zod';

/** Accept PEM keys pasted as single-line env values with literal `\n` escapes as well as real newlines. */
export function normalizePem(value: string): string {
  return value.replace(/\\n/g, '\n').trim();
}

const pemString = (defaultValue = '') => z.string().default(defaultValue).transform(normalizePem);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4100),
  WEB_ORIGIN: z.string().url().default('http://localhost:3100'),
  API_ORIGIN: z.string().url().default('http://localhost:4100'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:4100'),
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  INTERNAL_METRICS_TOKEN: z.string().default(''),
  DATABASE_URL: z.string().min(1).default('postgresql://hrms_app:dev@127.0.0.1:5432/swift_hrms?schema=public'),
  DATABASE_URL_POOLED: z.string().default(''),
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
  FIELD_ENCRYPTION_KEY: z.string().default(''),
  SESSION_COOKIE_NAME: z.string().default('swift_hrms_session'),
  COOKIE_PATH: z.string().startsWith('/').default('/workforce'),
  SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(60),
  SESSION_ABSOLUTE_MINUTES: z.coerce.number().int().positive().default(720),
  BRIDGE_ISSUER: z.string().url().default('http://localhost:5173'),
  BRIDGE_AUDIENCE: z.string().default('swift-workforce'),
  BRIDGE_PUBLIC_KEY_PEM: pemString(),
  BRIDGE_ALLOWED_ORIGINS: z.string().default('http://localhost:5173,https://swiftinstruments.co.in'),
  BRIDGE_REQUIRED_PATH_PREFIX: z.string().default(''),
  HRMS_JWT_PRIVATE_KEY_PEM: pemString(),
  HRMS_JWT_PUBLIC_KEY_PEM: pemString(),
  S3_ENDPOINT: z.string().default(''),
  S3_REGION: z.string().default('ap-south-1'),
  S3_BUCKET: z.string().default(''),
  S3_ACCESS_KEY_ID: z.string().default(''),
  S3_SECRET_ACCESS_KEY: z.string().default(''),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true'),
  BLOB_READ_WRITE_TOKEN: z.string().default(''),
  BLOB_STORE_ID: z.string().default(''),
  DOCUMENT_STORAGE_PROVIDER: z.enum(['', 'vercel_blob', 's3']).default(''),
  HRMS_BIOMETRIC_ADAPTER: z.string().default('none'),
  MAIL_FROM: z.string().default('Swift Workforce <no-reply@swiftinstruments.co.in>'),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Invalid HRMS environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';

/** 32-byte AES-256-GCM key encoded as standard 44-char base64 (43 chars + '='). */
export function isValidFieldEncryptionKey(value: string): boolean {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) return false;
  return Buffer.from(trimmed, 'base64').length === 32;
}

if (isProd) {
  const missing: string[] = [];
  if (!isValidFieldEncryptionKey(env.FIELD_ENCRYPTION_KEY)) missing.push('FIELD_ENCRYPTION_KEY (32 bytes base64)');
  if (!env.BRIDGE_PUBLIC_KEY_PEM) missing.push('BRIDGE_PUBLIC_KEY_PEM');
  if (!env.INTERNAL_METRICS_TOKEN) missing.push('INTERNAL_METRICS_TOKEN');
  if (env.DATABASE_URL.includes('127.0.0.1') || env.DATABASE_URL.includes('localhost')) {
    missing.push('DATABASE_URL (must point to private production Postgres)');
  }
  if (missing.length) {
    // eslint-disable-next-line no-console
    console.error('Refusing to start production HRMS without:', missing.join(', '));
    process.exit(1);
  }
}

export const corsOrigins = env.BRIDGE_ALLOWED_ORIGINS.split(',')
  .map((o) => o.trim())
  .concat(env.WEB_ORIGIN)
  .filter(Boolean);
