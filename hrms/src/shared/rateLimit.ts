import type { NextFunction, Request, Response } from 'express';
import { getRedis } from './redis.js';
import { AppError } from './errors.js';
import { hashIdentifier } from './audit.js';
import { inc } from './metrics.js';

export interface LimitOptions {
  windowSeconds: number;
  max: number;
  keyPrefix: string;
  /** Auth endpoints fail closed when Redis is unavailable to prevent brute force. */
  failClosed?: boolean;
  accountKey?: (req: Request) => string | null;
}

export function redisRateLimit(opts: LimitOptions) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const account = opts.accountKey?.(req);
    const keys = [`${opts.keyPrefix}:ip:${ip}`];
    if (account) keys.push(`${opts.keyPrefix}:acct:${hashIdentifier(account)}`);
    try {
      const redis = getRedis();
      for (const key of keys) {
        const count = await redis.incr(key);
        if (count === 1) await redis.expire(key, opts.windowSeconds);
        if (count > opts.max) {
          inc('hrms_rate_limit_rejected_total', { prefix: opts.keyPrefix });
          return next(AppError.tooMany('Too many requests. Please try again later.'));
        }
      }
      return next();
    } catch (err) {
      inc('hrms_rate_limit_error_total');
      if (opts.failClosed) return next(AppError.serviceUnavailable('Authentication temporarily unavailable'));
      // Graceful degradation for ordinary API traffic; alert on this metric.
      return next();
    }
  };
}

export const loginLimiter = redisRateLimit({
  windowSeconds: 15 * 60,
  max: 5,
  keyPrefix: 'login',
  failClosed: true,
  accountKey: (req) => (typeof req.body?.email === 'string' ? req.body.email : null),
});

export const mfaLimiter = redisRateLimit({
  windowSeconds: 10 * 60,
  max: 5,
  keyPrefix: 'mfa',
  failClosed: true,
});

export const bridgeLimiter = redisRateLimit({
  windowSeconds: 15 * 60,
  max: 10,
  keyPrefix: 'bridge',
  failClosed: true,
});

export const resetLimiter = redisRateLimit({
  windowSeconds: 60 * 60,
  max: 5,
  keyPrefix: 'reset',
  failClosed: true,
  accountKey: (req) => (typeof req.body?.email === 'string' ? req.body.email : null),
});

export const apiLimiter = redisRateLimit({
  windowSeconds: 60,
  max: 600,
  keyPrefix: 'api',
});

/** Reports: 10 exports/hour per authenticated user. */
export const exportLimiter = redisRateLimit({
  windowSeconds: 60 * 60,
  max: 10,
  keyPrefix: 'export',
  accountKey: (req) => req.actor?.userId ?? null,
});

/** Attendance requests: 20 submissions/hour per authenticated user. */
export const attendanceSubmitLimiter = redisRateLimit({
  windowSeconds: 60 * 60,
  max: 20,
  keyPrefix: 'attendance_submit',
  accountKey: (req) => req.actor?.userId ?? null,
});

/** Attendance decisions: 200 decisions/hour per approver account. */
export const attendanceDecisionLimiter = redisRateLimit({
  windowSeconds: 60 * 60,
  max: 200,
  keyPrefix: 'attendance_decision',
  accountKey: (req) => req.actor?.userId ?? null,
});

/** Attendance evidence uploads: 30 upload tokens/confirmations per hour per user. */
export const attendanceUploadLimiter = redisRateLimit({
  windowSeconds: 60 * 60,
  max: 30,
  keyPrefix: 'attendance_upload',
  accountKey: (req) => req.actor?.userId ?? null,
});
