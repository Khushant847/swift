import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/shared/errors.js';
import type { Actor } from '../src/shared/rbac.js';
import { assertSafeNotificationText, notificationEventSchema } from '../src/shared/notifications.js';
import { REPORT_SIGNED_URL_SECONDS, buildReportKey, reportStorage, selectReportStorageProvider, setReportStorageAdapter } from '../src/shared/reportStorage.js';
import { REPORT_DISPLAY_NAMES, REPORT_FORMATS, REPORT_FORMAT_META, REPORT_KINDS, assertReportAccess, csvCell, csvDocument, exportRequestSchema, reportKindsForActor, snapshotForActor } from '../src/shared/reports.js';
import {
  renderReportHtml, renderReportJson, renderReportPdf, renderReportXlsx, serializeReport,
} from '../src/shared/reportFormats.js';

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
  assert.equal(exportRequestSchema.safeParse({ kind: 'payroll', format: 'XLSX' }).success, true);
  for (const format of REPORT_FORMATS) {
    assert.equal(exportRequestSchema.safeParse({ kind: 'payroll', format }).success, true, `expected ${format} to be accepted`);
  }
  assert.equal(exportRequestSchema.safeParse({ kind: 'payroll', format: 'XML' }).success, false);
  assert.equal(exportRequestSchema.safeParse({ kind: 'payroll', format: 'CSV', extra: true }).success, false);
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
  assert.equal(buildReportKey('cmt123_abc', 'own-attendance', 'XLSX'), 'reports/cmt123_abc/own-attendance.xlsx');
  assert.equal(buildReportKey('cmt123_abc', 'payroll', 'PDF'), 'reports/cmt123_abc/payroll.pdf');
  assert.equal(buildReportKey('cmt123_abc', 'payroll', 'JSON'), 'reports/cmt123_abc/payroll.json');
  assert.equal(buildReportKey('cmt123_abc', 'payroll', 'HTML'), 'reports/cmt123_abc/payroll.html');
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

test('Reports: every format renders the same table safely (CSV, XLSX, PDF, JSON, HTML)', () => {
  const table = {
    columns: ['Employee Code', 'Full Name', 'Note', 'Worked Minutes'],
    rows: [
      ['SW-001', '=HYPERLINK("http://evil")', '<script>alert(1)</script>', 480],
      ['SW-002', 'Asha (Test) & Co', 'Line one\nLine two', 470],
    ],
  };
  const options = { kind: 'attendance', title: 'All attendance', generatedAt: new Date('2026-12-30T05:30:00Z') };

  // CSV keeps formula neutralization and quotes.
  const csv = serializeReport('CSV', table, options);
  assert.equal(csv.contentType, REPORT_FORMAT_META.CSV.contentType);
  assert.equal(csv.extension, 'csv');
  assert.match(csv.content.toString('utf8'), /'=HYPERLINK/);

  // JSON is valid, typed and keeps row objects keyed by column name.
  const json = JSON.parse(renderReportJson(table, options));
  assert.equal(json.report, 'attendance');
  assert.equal(json.rowCount, 2);
  assert.equal(json.rows[0]['Employee Code'], 'SW-001');
  assert.equal(json.rows[0]['Worked Minutes'], 480);
  assert.equal(json.generatedAt, '2026-12-30T05:30:00.000Z');

  // HTML escapes every cell and contains the neat printable table shell.
  const html = renderReportHtml(table, options);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('<table>'));
  assert.ok(html.includes('@media print'));
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('=HYPERLINK(&quot;http://evil&quot;)'));
  assert.equal(table.rows[0]?.[1], '=HYPERLINK("http://evil")', 'renderer must not mutate source rows');

  // XLSX is a valid zip package with required OOXML parts and inline strings.
  const xlsx = renderReportXlsx(table, options);
  assert.equal(xlsx.subarray(0, 2).toString('latin1'), 'PK');
  const xlsxText = xlsx.toString('latin1');
  for (const part of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']) {
    assert.ok(xlsxText.includes(part), `missing xlsx part ${part}`);
  }
  assert.ok(xlsxText.includes('&apos;=HYPERLINK(&quot;http://evil&quot;)'));
  assert.ok(xlsxText.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(xlsxText.includes('<v>480</v>'));

  // PDF is a multi-page landscape document with correct header/EOF and valid xref pointers.
  const manyRows = Array.from({ length: 80 }, (_v, i) => [`SW-${i}`, `Employee ${i} (Test)`, 'PRESENT', 480]);
  const pdf = renderReportPdf({ columns: table.columns, rows: manyRows }, options).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.trimEnd().endsWith('%%EOF'));
  assert.match(pdf, /\/MediaBox \[0 0 842 595\]/);
  const pageCount = (pdf.match(/\/Type \/Page\b/g) ?? []).length;
  assert.ok(pageCount >= 2, `expected multiple PDF pages, got ${pageCount}`);
  assert.match(pdf, /Page 1 of \d+/);
  const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(pdf)?.[1]);
  assert.ok(startxref > 0);
  assert.equal(pdf.slice(startxref, startxref + 4), 'xref');
  const xrefBody = pdf.slice(startxref).split('\n');
  const offsets = xrefBody.slice(3, 3 + pageCount + 5).filter((line) => /^\d{10} 00000 n/.test(line));
  assert.ok(offsets.length >= 5);
  for (const line of offsets) {
    const objOffset = Number(line.slice(0, 10));
    assert.match(pdf.slice(objOffset, objOffset + 20), /^\d+ 0 obj/);
  }
});
