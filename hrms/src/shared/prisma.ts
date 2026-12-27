import { PrismaClient } from '@prisma/client';
import { env } from './config.js';

function withPool(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('connection_limit', '10');
    parsed.searchParams.set('pool_timeout', '20');
    parsed.searchParams.set('connect_timeout', '15');
    return parsed.toString();
  } catch {
    return url;
  }
}

const globalForPrisma = globalThis as unknown as { hrmsPrisma?: PrismaClient };

/** Lazy singleton — importing config/crypto in tests does not open a DB connection. */
export function getPrisma(): PrismaClient {
  if (!globalForPrisma.hrmsPrisma) {
    globalForPrisma.hrmsPrisma = new PrismaClient({
      // Runtime traffic uses the provider pooler when available (Prisma Postgres
      // caps direct connections); migrations still use direct DATABASE_URL.
      datasources: { db: { url: withPool(env.DATABASE_URL_POOLED || env.DATABASE_URL) } },
      log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    });
  }
  return globalForPrisma.hrmsPrisma;
}
