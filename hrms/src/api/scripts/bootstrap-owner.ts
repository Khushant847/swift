import { getPrisma } from '../../shared/prisma.js';
import { hashPassword } from '../../shared/crypto.js';
import { passwordPolicyError } from '../../shared/passwordPolicy.js';
import { recordAudit } from '../../shared/audit.js';
import { logger } from '../../shared/logger.js';

/**
 * One-time Owner (SUPER_ADMIN) provisioning. Reads credentials ONLY from env
 * (never argv, never logs, never committed). Refuses to overwrite an existing user.
 *
 * HRMS_BOOTSTRAP_EMAIL=... HRMS_BOOTSTRAP_PASSWORD=... npm run owner:bootstrap
 */
async function main() {
  const email = (process.env.HRMS_BOOTSTRAP_EMAIL || '').trim().toLowerCase();
  const password = process.env.HRMS_BOOTSTRAP_PASSWORD || '';
  const fullName = (process.env.HRMS_BOOTSTRAP_NAME || 'Swift Owner').trim().slice(0, 160);

  if (!email || !password) {
    throw new Error('Set HRMS_BOOTSTRAP_EMAIL and HRMS_BOOTSTRAP_PASSWORD in the environment');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    throw new Error('Invalid HRMS_BOOTSTRAP_EMAIL');
  }
  const policy = passwordPolicyError(password);
  if (policy) throw new Error(`Bootstrap password rejected: ${policy}`);

  const prisma = getPrisma();
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) {
    throw new Error('Account already provisioned; use password reset instead of bootstrap');
  }

  const passwordHash = await hashPassword(password);
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { email, fullName, passwordHash, isActive: true },
      select: { id: true, email: true },
    });
    await tx.roleGrant.create({
      data: { userId: created.id, role: 'SUPER_ADMIN', grantedBy: 'SYSTEM' },
    });
    await tx.passwordHistory.create({ data: { userId: created.id, passwordHash } });
    return created;
  // Allow for slow first-connection / DNS handshakes against managed Postgres.
  }, { maxWait: 15_000, timeout: 30_000 });

  await recordAudit(prisma, {
    actorUserId: user.id,
    actorRole: 'SYSTEM',
    action: 'owner_bootstrap',
    entityType: 'user',
    entityId: user.id,
    after: { email: user.email, role: 'SUPER_ADMIN' },
  });
  logger.info({ userId: user.id }, 'Owner provisioned; complete MFA setup on first sign-in');
}

main()
  .catch((err) => {
    logger.error({ err: err instanceof Error ? err.message : 'unknown' }, 'Owner bootstrap failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPrisma().$disconnect();
  });
