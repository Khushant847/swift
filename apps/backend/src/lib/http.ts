import type { NextFunction, Request, RequestHandler, Response } from 'express';
import createDOMPurify from 'isomorphic-dompurify';

export class ApiError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
  static badRequest(msg = 'Bad request', details?: unknown) {
    return new ApiError(400, msg, details);
  }
  static unauthorized(msg = 'Unauthorized') {
    return new ApiError(401, msg);
  }
  static forbidden(msg = 'Forbidden') {
    return new ApiError(403, msg);
  }
  static notFound(msg = 'Not found') {
    return new ApiError(404, msg);
  }
  static conflict(msg = 'Conflict') {
    return new ApiError(409, msg);
  }
  static tooMany(msg = 'Too many requests') {
    return new ApiError(429, msg);
  }
  static badGateway(msg = 'Upstream service error') {
    return new ApiError(502, msg);
  }
}

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

/** Sanitize a string that may contain HTML (WYSIWYG). */
export function sanitizeHtml(dirty: string): string {
  return createDOMPurify.sanitize(dirty, {
    ALLOWED_TAGS: [
      'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'a', 'h2', 'h3', 'h4',
      'blockquote', 'code', 'pre', 'span', 'div', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ],
    ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'class'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'style'],
  });
}

/** Sanitize plain text (strip ALL tags). */
export function sanitizeText(dirty: string): string {
  return createDOMPurify.sanitize(dirty, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

/** Normalize free-text search input (trim + collapse internal whitespace). */
export function normalizeSearch(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

/**
 * Case-insensitive "contains" filter for Prisma string fields.
 * Postgres supports/needs `mode: 'insensitive'`. SQLite (local dev) does not
 * accept `mode`. On Vercel we always use the Postgres client (see
 * scripts/prisma-generate.mjs), so always enable mode there.
 */
export function ciContains(value: string): { contains: string; mode?: 'insensitive' } {
  if (process.env.VERCEL) return { contains: value, mode: 'insensitive' };
  const dbUrl = process.env.DATABASE_URL || '';
  // Local dev defaults to SQLite (file:./dev.db) when DATABASE_URL is unset.
  if (dbUrl.startsWith('file:') || dbUrl === '') return { contains: value };
  return { contains: value, mode: 'insensitive' };
}

/** Wrap a value in { data } envelope. */
export function ok<T>(res: Response, data: T, status = 200) {
  return res.status(status).json({ success: true, data });
}
