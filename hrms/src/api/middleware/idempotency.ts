import type { NextFunction, Request, Response } from 'express';
import { sha256Hex } from '../../shared/crypto.js';
import { getPrisma } from '../../shared/prisma.js';
import { AppError } from '../../shared/errors.js';

/** Requires and records Idempotency-Key on sensitive write operations. */
export function requireIdempotency(req: Request, _res: Response, next: NextFunction) {
  const key = req.header('idempotency-key');
  if (!key || key.length < 12 || key.length > 128) {
    return next(AppError.badRequest('Idempotency-Key header is required (12–128 chars)'));
  }
  next();
}

export function recordIdempotency(responseBody: unknown, route: string, key: string): void {
  void getPrisma().idempotencyKey
    .create({
      data: { key: sha256Hex(key), route, responseHash: sha256Hex(JSON.stringify(responseBody)) },
    })
    .catch(() => {
      // Duplicate key conflict is surfaced via checkIdempotency; never fails the request.
    });
}

export async function checkIdempotency(req: Request, _res: Response, next: NextFunction) {
  const key = req.header('idempotency-key');
  if (!key) return next();
  try {
    const existing = await getPrisma().idempotencyKey.findUnique({ where: { key: sha256Hex(key) } });
    if (existing) {
      if (existing.route !== req.path) {
        return next(AppError.conflict('Idempotency-Key was already used for a different route'));
      }
      return next(AppError.conflict('Request already processed with this Idempotency-Key'));
    }
    next();
  } catch {
    // If the DB is unavailable, the transaction itself will fail; do not mask it.
    next();
  }
}
