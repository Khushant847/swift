import type { PrismaClient } from '@prisma/client';
import { sha256Hex } from './crypto.js';
import { logger } from './logger.js';

const SENSITIVE_KEYS = new Set([
  'password', 'passwordhash', 'currentpassword', 'newpassword', 'temporarypassword', 'secret',
  'mfasecret', 'mfasecretenc', 'token', 'csrftoken', 'authorization', 'cookie',
  'fieldencryptionkey', 'aadhaar', 'aadhaarenc', 'aadhaarhash', 'aadhaarlast4',
  'pan', 'panenc', 'panhash', 'panlast4', 'fathername', 'fathernameenc',
  'address', 'addressenc', 'phone', 'emergencycontact', 'emergencycontactenc',
  'bankaccount', 'salary',
]);

/** Strip sensitive keys recursively before writing audit diffs. */
export function redactAuditValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuditValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : redactAuditValue(inner);
    }
    return out;
  }
  return value;
}

export interface AuditEntry {
  actorUserId?: string | null;
  actorRole: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

/** Append-only audit writer; write failures NEVER roll back the business operation. */
export async function recordAudit(prisma: PrismaClient, entry: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorUserId: entry.actorUserId ?? null,
        actorRole: entry.actorRole,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId ?? null,
        beforeJson: entry.before === undefined ? undefined : (redactAuditValue(entry.before) as object),
        afterJson: entry.after === undefined ? undefined : (redactAuditValue(entry.after) as object),
        ipAddress: entry.ipAddress ?? null,
        userAgent: entry.userAgent?.slice(0, 400) ?? null,
        requestId: entry.requestId ?? null,
      },
    });
  } catch (err) {
    logger.error({ err, action: entry.action, entityType: entry.entityType }, 'Audit write failed');
  }
}

/** Hash login identifiers before storing them to minimize PII in attempt records. */
export const hashIdentifier = (value: string) => sha256Hex(value.toLowerCase().trim());
