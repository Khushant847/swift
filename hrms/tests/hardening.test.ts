import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeRequestId } from '../src/api/middleware/security.js';
import { isValidFieldEncryptionKey, normalizePem } from '../src/shared/config.js';
// @ts-expect-error plain ESM script without type declarations
import { summarize, percentile } from '../scripts/load-smoke.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('request ids are sanitized before header echo and access logging', () => {
  assert.equal(sanitizeRequestId('req_123-abc.XYZ'), 'req_123-abc.XYZ');
  const unsafe = sanitizeRequestId('bad id\r\ninjected=1');
  assert.match(unsafe, /^[A-Za-z0-9._-]+$/);
  assert.notEqual(unsafe, 'bad id\r\ninjected=1');
  assert.ok(sanitizeRequestId('a'.repeat(65)).length <= 64);
  assert.ok(sanitizeRequestId(undefined).length >= 8);
  const securitySource = readFileSync(join(root, 'src/api/middleware/security.ts'), 'utf8');
  assert.match(securitySource, /sanitizeRequestId\(req\.header\('x-request-id'\)\)/);
  assert.match(securitySource, /logger\.info\(\{ requestId: req\.id, method: req\.method, route, status: res\.statusCode, durationMs \}, 'http request'\)/);
  assert.doesNotMatch(securitySource, /req\.originalUrl|req\.query/);
});

test('production field encryption key guard requires a 32-byte base64 key', () => {
  assert.equal(isValidFieldEncryptionKey(randomBytes(32).toString('base64')), true);
  assert.equal(isValidFieldEncryptionKey(randomBytes(16).toString('base64')), false);
  assert.equal(isValidFieldEncryptionKey(''), false);
  assert.equal(isValidFieldEncryptionKey('not-base64!'), false);
  assert.equal(isValidFieldEncryptionKey('A'.repeat(44)), false); // not valid 44-char base64 padding form
  const configSource = readFileSync(join(root, 'src/shared/config.ts'), 'utf8');
  assert.match(configSource, /if \(!isValidFieldEncryptionKey\(env\.FIELD_ENCRYPTION_KEY\)\)/);
});

test('PEM env values accept one-line escaped newlines from the keypair generator', () => {
  assert.equal(normalizePem('-----BEGIN PUBLIC KEY-----\\nABC\\n-----END PUBLIC KEY-----'), '-----BEGIN PUBLIC KEY-----\nABC\n-----END PUBLIC KEY-----');
  assert.equal(normalizePem('  -----BEGIN PUBLIC KEY-----\nABC\n-----END PUBLIC KEY-----\n'), '-----BEGIN PUBLIC KEY-----\nABC\n-----END PUBLIC KEY-----');
  assert.equal(normalizePem(''), '');
  const configSource = readFileSync(join(root, 'src/shared/config.ts'), 'utf8');
  assert.match(configSource, /BRIDGE_PUBLIC_KEY_PEM:\s*pemString\(\)/);
});

test('Prisma runtime prefers the provider pooled URL while migrations keep direct DATABASE_URL', () => {
  const prismaSource = readFileSync(join(root, 'src/shared/prisma.ts'), 'utf8');
  assert.match(prismaSource, /env\.DATABASE_URL_POOLED \|\| env\.DATABASE_URL/);
  assert.match(prismaSource, /connect_timeout', '15'/);
  const configSource = readFileSync(join(root, 'src/shared/config.ts'), 'utf8');
  assert.match(configSource, /DATABASE_URL_POOLED: z\.string\(\)\.default\(''\)/);
});

test('workers register an error listener so Redis/connection errors cannot crash the daemon', () => {
  const workersSource = readFileSync(join(root, 'src/workers/index.ts'), 'utf8');
  assert.match(workersSource, /worker\.on\('error'/);
  assert.match(workersSource, /clearInterval\(heartbeat\)/);
  assert.match(workersSource, /maxRetriesPerRequest: null/);
  assert.doesNotMatch(workersSource, /getRedis\(\)/);
});

test('pre-auth web API calls do not fail when no CSRF cookie exists yet', () => {
  const apiSource = readFileSync(join(root, 'web/lib/api.ts'), 'utf8');
  assert.doesNotMatch(apiSource, /CSRF_MISSING/);
  assert.doesNotMatch(apiSource, /if \(!token\) throw/);
  assert.match(apiSource, /if \(token\) headers\.set\('x-csrf-token', token\)/);
});

test('load-smoke summarize computes percentiles, error rate and status histogram', () => {
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  const samples = [
    ...Array.from({ length: 9 }, (_, i) => ({ ms: (i + 1) * 10, ok: true, status: 200 })),
    { ms: 5000, ok: false, status: 503 },
  ];
  const summary = summarize(samples, { wallMs: 2000 });
  assert.equal(summary.requests, 10);
  assert.equal(summary.ok, 9);
  assert.equal(summary.errors, 1);
  assert.equal(summary.errorRate, 0.1);
  assert.equal(summary.rps, 5);
  assert.deepEqual(summary.statuses, { '200': 9, '503': 1 });
  assert.equal(summary.latencyMs.max, 90);
  assert.ok(summary.latencyMs.p50 <= summary.latencyMs.p95 && summary.latencyMs.p95 <= summary.latencyMs.p99);
});
