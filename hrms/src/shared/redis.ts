import { Redis } from 'ioredis';
import { env } from './config.js';

const globalForRedis = globalThis as unknown as { hrmsRedis?: Redis };

/** Lazy singleton shared by rate limiting, session replay guards and BullMQ. */
export function getRedis(): Redis {
  if (!globalForRedis.hrmsRedis) {
    globalForRedis.hrmsRedis = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    globalForRedis.hrmsRedis.on('error', (err) => {
      // Logged without secrets; callers handle unavailability gracefully.
      // eslint-disable-next-line no-console
      console.error('[hrms-redis]', err.message);
    });
  }
  return globalForRedis.hrmsRedis;
}
