import { PrismaClient } from '@prisma/client';
import { env } from '../config/env';

/**
 * Serverless instances share a small Prisma connection pool. The default
 * limit (3 on the pooled Prisma Postgres URL) is too low when several routes
 * run concurrently, so raise it without requiring a secret env-var change.
 * SQLite local dev keeps its file URL untouched.
 */
function withPoolSettings(url: string): string {
  if (url.startsWith('file:')) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('connection_limit', '10');
    parsed.searchParams.set('pool_timeout', '30');
    return parsed.toString();
  } catch {
    return url;
  }
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    datasources: { db: { url: withPoolSettings(env.DATABASE_URL) } },
  });

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
