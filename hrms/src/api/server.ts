import { createApp } from './app.js';
import { env } from '../shared/config.js';
import { logger } from '../shared/logger.js';
import { getPrisma } from '../shared/prisma.js';
import { getRedis } from '../shared/redis.js';

const app = createApp();
const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Swift Workforce API started');
});

async function shutdown(signal: string) {
  logger.info({ signal }, 'API shutting down');
  server.close(async () => {
    try {
      await getPrisma().$disconnect();
      await getRedis().quit();
    } catch {
      // best effort
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
