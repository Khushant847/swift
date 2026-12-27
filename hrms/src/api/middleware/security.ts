import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { corsOrigins, env, isProd } from '../../shared/config.js';
import { AppError } from '../../shared/errors.js';
import { inc, observeLatency } from '../../shared/metrics.js';
import { randomToken } from '../../shared/crypto.js';
import { logger } from '../../shared/logger.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Accept only a strictly safe client request id; otherwise generate one. Prevents header/log injection. */
export function sanitizeRequestId(raw: string | undefined): string {
  return raw && REQUEST_ID_RE.test(raw) ? raw : randomToken(8);
}

export function requestContext(req: Request, res: Response, next: NextFunction) {
  req.id = sanitizeRequestId(req.header('x-request-id'));
  res.setHeader('x-request-id', req.id);
  const start = Date.now();
  res.on('finish', () => {
    const route = req.route?.path ?? req.path.split('/').slice(0, 3).join('/');
    const labels = { method: req.method, status: String(res.statusCode), route };
    const durationMs = Date.now() - start;
    inc('hrms_http_requests_total', labels);
    observeLatency(`${req.method} ${route}`, durationMs);
    // Structured access log for Vercel/central logs: never includes query strings, bodies, cookies or tokens.
    logger.info({ requestId: req.id, method: req.method, route, status: res.statusCode, durationMs }, 'http request');
  });
  next();
}

export const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
    },
  },
  hsts: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
  referrerPolicy: { policy: 'no-referrer' },
});

export const corsPolicy = cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true); // server-to-server / curl
    if (corsOrigins.includes(origin)) return callback(null, true);
    return callback(new AppError(403, 'CORS_DENIED', 'Origin not allowed'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Idempotency-Key', 'X-Request-ID'],
  maxAge: 600,
});

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Defence in depth alongside SameSite cookies and synchronizer CSRF tokens. */
export function originGuard(req: Request, _res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method)) return next();
  const origin = req.header('origin') ?? req.header('referer');
  if (!origin) return next(); // non-browser clients (health checks, workers)
  try {
    const originUrl = new URL(origin).origin;
    if (corsOrigins.includes(originUrl)) return next();
    return next(new AppError(403, 'ORIGIN_DENIED', 'Request origin not allowed'));
  } catch {
    return next(new AppError(400, 'BAD_ORIGIN', 'Invalid request origin'));
  }
}

export function noSensitiveCaching(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  next();
}

export const jsonBodyParser = express.json({ limit: '256kb', strict: true });
export const cookieMiddleware = cookieParser();

export const trustProxy = env.TRUST_PROXY;
