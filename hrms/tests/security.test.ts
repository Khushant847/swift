import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { redactAuditValue, hashIdentifier } from '../src/shared/audit.js';
import { originGuard, noSensitiveCaching } from '../src/api/middleware/security.js';
import { renderMetrics, inc } from '../src/shared/metrics.js';

test('audit redaction removes secrets recursively', () => {
  const redacted = redactAuditValue({
    role: 'HR_ADMIN',
    passwordHash: '$argon2id...',
    nested: { token: 'abc', csrfToken: 'xyz', salary: 50000, safeField: 'ok' },
  }) as Record<string, unknown>;
  assert.equal(redacted.passwordHash, '[REDACTED]');
  assert.equal(redacted.role, 'HR_ADMIN');
  assert.equal((redacted.nested as Record<string, unknown>).token, '[REDACTED]');
  assert.equal((redacted.nested as Record<string, unknown>).salary, '[REDACTED]');
  assert.equal((redacted.nested as Record<string, unknown>).safeField, 'ok');
  assert.equal(hashIdentifier('User@Example.com'), hashIdentifier('user@example.com'));
});

test('originGuard rejects disallowed origins on writes', () => {
  let nextErr: unknown = null;
  const req = { method: 'POST', header: (h: string) => (h === 'origin' ? 'https://evil.test' : undefined) } as unknown as Request;
  originGuard(req, {} as Response, (err?: unknown) => { nextErr = err; });
  assert.ok(nextErr instanceof Error);
  assert.match((nextErr as Error).message, /origin not allowed/i);

  let ok = false;
  const req2 = { method: 'POST', header: (h: string) => (h === 'origin' ? 'http://localhost:5173' : undefined) } as unknown as Request;
  originGuard(req2, {} as Response, (err?: unknown) => { ok = err === undefined; });
  assert.equal(ok, true);
});

test('noSensitiveCaching sets private no-store', () => {
  const headers: Record<string, string> = {};
  noSensitiveCaching({} as Request, { setHeader: (k: string, v: string) => { headers[k] = v; } } as unknown as Response, () => {});
  assert.match(headers['Cache-Control'] ?? '', /private, no-store/);
});

test('metrics expose counters with no PII', () => {
  inc('hrms_test_counter', { result: 'ok' }, 2);
  const text = renderMetrics();
  assert.match(text, /hrms_test_counter\{result="ok"\} 2/);
});
