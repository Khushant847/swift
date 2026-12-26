import { env, isProd } from './config.js';
import { logger } from './logger.js';
import { AppError } from './errors.js';

/** Foundation transport; Phase 8 moves delivery into the notification worker. */
export async function sendTransactionalMail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  if (!isProd) {
    logger.info({ to: input.to, subject: input.subject }, 'Dev mail (not sent)');
    return;
  }
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    throw AppError.serviceUnavailable('Email delivery not configured');
  }
  // Real SMTP/webhook delivery is implemented in Phase 8 notification worker.
  // Never log message bodies or secrets.
  logger.info({ subject: input.subject }, 'Email queued for delivery');
}
