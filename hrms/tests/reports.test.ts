import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/shared/errors.js';
import type { Actor } from '../src/shared/rbac.js';
import { assertSafeNotificationText, notificationEventSchema } from '../src/shared/notifications.js';
import { REPORT_SIGNED_URL_SECONDS, buildReportKey, reportStorage, selectReportStorageProvider, setReportStorageAdapter } from '../src/shared/reportStorage.js';
import { REPORT_DISPLAY_NAMES, REPORT_KINDS, assertReportAccess, csvCell, csvDocument, exportRequestSchema, reportKindsForActor, snapshotForActor } from '../src/shared/reports.js';

const actor = (role: Actor['grants'][number]['role'], employeeId: string | null = null, scopeDepartmentId: string | null = null): Actor => ({
  userId: `u-${role}`,
  email: 'test@swift.test',
  fullName: 'Test',
  employeeId,
  mfaEnabled: true,
  grants: [{ role, scopeDepartmentId }],
});

test('Phase 8: report catalog is role-scoped and payroll is HR/Owner only', () => {
  const owner = actor('SUPER_ADMIN');
  const hr = actor('HR_ADMIN');
  const manager = actor('MANAGER', 'emp-mgr', 'dept-1');
  const employee = actor('EMPLOYEE', 'emp-1');

  assert(reportKindsForActor(owner).includes('payroll'));
  assert(reportKindsForActor(hr).includes('payroll'));
  assert.equal(reportKindsForActor(manager).includes('payroll'), false);
  assert.equal(reportKindsForActor(employee).includes('payroll'), false);
  assert(reportKindsForActor(manager).includes('team-attendance'));
  assert.equal(reportKindsForActor(employee).includes('team-attendance'), false);
  assert(reportKindsForActor(employee).includes('own-attendance'));

  assert.doesNotThrow(() => assertReportAccess(hr, 'payroll'));
  assert.throws(() => assertReportAccess(manager, 'payroll'), (err) => err instanceof AppError && err.status === 403);
  assert.throws(() => assertReportAccess(employee, 'team-leave'), (err) => err instanceof AppError && err.status === 403);
  assert.deepEqual(exportRequestSchema.parse({ kind: 'own-attendance', format: 'CSV' }), { kind: 'own-attendance', format: 'CSV' });
  assert.equal(exportRequestSchema.safeParse({ kind: 'unknown', format: 'CSV' }).success, false);
  assert.equal(exportRequestSchema.safeParse({ kind: 'payroll', format: 'XLSX' }).success, false);
});

test('Phase 8: CSV escaping neutralizes spreadsheet formula injection', () => {
  assert.equal(csvCell('=HYPERLINK("http://evil")'), '"\'=HYPERLINK(""http://evil"")"');
  assert.equal(csvCell('+SUM(A1:A9)'), '"\'+SUM(A1:A9)"');
  assert.equal(csvCell('-12.50'), '"\'-12.50"');
  assert.equal(csvCell('@cmd'), '"\'@cmd"');
  assert.equal(csvCell('normal, "quoted"'), '"normal, ""quoted"""');
  assert.equal(csvCell(null), '""');
  assert.equal(csvDocument(['A', 'B'], [['=1+1', 'ok']]), '"A","B"\r\n"\'=1+1","ok"\r\n');
});

test('Phase 8: notification previews reject salary/PII and control characters', () => {
  assert.doesNotThrow(() => assertSafeNotificationText('Report ready'));
  assert.doesNotThrow(() => assertSafeNotificationText('Your attendance CSV export is ready.'));
  assert.throws(() => assertSafeNotificationText('Net pay is ₹50000'), /salary or personal financial data/);
  assert.throws(() => assertSafeNotificationText('Bank account ending 1234'), /salary or personal financial data/);
  assert.throws(() => assertSafeNotificationText('Aadhaar update'), /salary or personal financial data/);
  assert.throws(() => assertSafeNotificationText('Hello\r\nBcc: evil@x.com'), /invalid control characters/);
  assert.equal(notificationEventSchema.safeParse({
    eventId: 'report-ready:abc1', userId: 'u-1', title: 'Report ready',
    body: 'Your CSV export is ready.', kind: 'REPORT_READY',
  }).success, true);
});

test('Phase 8: report keys are sanitized, signed URL cap is 300s, production blocks adapter override', () => {
  assert.equal(buildReportKey('cmt123_abc', 'own-attendance'), 'reports/cmt123_abc/own-attendance.csv');
  const traversalKey = buildReportKey('../../etc', 'own-attendance');
  assert.equal(traversalKey.includes('..'), false);
  assert.equal(traversalKey.split('/').length, 3);
  assert.equal(REPORT_SIGNED_URL_SECONDS, 300);
  assert.deepEqual(snapshotForActor(actor('MANAGER', 'emp-mgr', 'dept-1')), {
    actorUserId: 'u-MANAGER', actorRole: 'MANAGER', scopeDepartmentId: 'dept-1', employeeId: 'emp-mgr',
  });
  // Non-prod adapter override must be reversible; production refuses override at runtime.
  const original = reportStorage();
  setReportStorageAdapter(original);
  assert.equal(reportStorage(), original);
  setReportStorageAdapter(null);
});

test('Reports: storage provider selection matches document storage (private Vercel Blob preferred, S3 fallback)', () => {
  // Production has Blob configured and no S3 credentials: default must pick Vercel Blob, not fail.
  assert.equal(selectReportStorageProvider('', true, false), 'vercel_blob');
  assert.equal(selectReportStorageProvider('', false, true), 's3');
  assert.equal(selectReportStorageProvider('', true, true), 'vercel_blob');
  assert.equal(selectReportStorageProvider('', false, false), null);
  // Explicit preference is honoured only when that provider is configured.
  assert.equal(selectReportStorageProvider('s3', true, false), null);
  assert.equal(selectReportStorageProvider('s3', true, true), 's3');
  assert.equal(selectReportStorageProvider('vercel_blob', false, true), null);
  assert.equal(selectReportStorageProvider('vercel_blob', true, true), 'vercel_blob');
  // Every selectable report kind has a friendly display label for notifications/UI.
  for (const kind of REPORT_KINDS) {
    assert(REPORT_DISPLAY_NAMES[kind] && REPORT_DISPLAY_NAMES[kind] !== kind, `missing display label for ${kind}`);
  }
});
