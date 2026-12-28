import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import { isProd } from './config.js';
import { logger } from './logger.js';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static badRequest(message = 'Invalid request', details?: unknown) {
    return new AppError(400, 'BAD_REQUEST', message, details);
  }
  static unauthorized(message = 'Authentication required') {
    return new AppError(401, 'UNAUTHORIZED', message);
  }
  static forbidden(message = 'Access denied') {
    return new AppError(403, 'FORBIDDEN', message);
  }
  static notFound(message = 'Resource not found') {
    return new AppError(404, 'NOT_FOUND', message);
  }
  static conflict(message = 'Conflict') {
    return new AppError(409, 'CONFLICT', message);
  }
  static tooMany(message = 'Too many requests') {
    return new AppError(429, 'TOO_MANY_REQUESTS', message);
  }
  static serviceUnavailable(message = 'Service unavailable') {
    return new AppError(503, 'SERVICE_UNAVAILABLE', message);
  }
}

/** Maps a Prisma unique-constraint target to a safe, field-specific user message. */
export function conflictMessageForFields(
  target: unknown,
  messages: Record<string, string>,
  fallback = 'Record already exists',
): string {
  const fields = Array.isArray(target)
    ? target.map(String)
    : typeof target === 'string'
      ? [target]
      : [];
  for (const field of fields) {
    if (messages[field]) return messages[field]!;
    for (const [key, message] of Object.entries(messages)) {
      if (field === `${key}_key` || field.endsWith(`_${key}_key`)) return message;
    }
  }
  return fallback;
}

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

/** Never leak stack traces, DB internals, file paths or employee data in prod. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    return res.status(err.status).json({ success: false, code: err.code, error: err.message, details: err.details });
  }
  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      error: 'Validation failed',
      details: err.flatten().fieldErrors,
    });
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const meta = err.meta as { modelName?: unknown; target?: unknown } | undefined;
      logger.warn({ requestId: req.id, prismaCode: err.code, model: meta?.modelName, target: meta?.target }, 'Unique constraint conflict');
      return res.status(409).json({ success: false, code: 'CONFLICT', error: 'Record already exists' });
    }
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Resource not found' });
    }
    logger.warn({ requestId: req.id, prismaCode: err.code }, 'Database request error');
    return res.status(400).json({ success: false, code: 'DB_REQUEST_ERROR', error: 'Invalid request parameters' });
  }
  if (err instanceof Prisma.PrismaClientValidationError) {
    logger.warn({ requestId: req.id }, 'Prisma validation error');
    return res.status(400).json({ success: false, code: 'DB_REQUEST_ERROR', error: 'Invalid request parameters' });
  }
  logger.error({ err, requestId: req.id }, 'Unhandled HRMS error');
  return res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    error: isProd ? 'Internal server error' : 'Internal server error (check server logs)',
  });
}
