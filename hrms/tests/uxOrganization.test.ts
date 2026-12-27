import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HrmsApiError, isMfaError } from '../web/lib/api.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function blockBetween(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `marker not found: ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `end marker not found after ${startMarker}: ${endMarker}`);
  return src.slice(start, end);
}

test('isMfaError recognises MFA_SETUP_REQUIRED and never broad errors', () => {
  assert.equal(isMfaError(new HrmsApiError(403, 'Complete MFA setup before privileged actions', 'MFA_SETUP_REQUIRED')), true);
  assert.equal(isMfaError(new HrmsApiError(400, 'MFA code invalid', 'VALIDATION_ERROR')), true);
  assert.equal(isMfaError(new HrmsApiError(403, 'Forbidden', 'FORBIDDEN')), false);
  assert.equal(isMfaError(new HrmsApiError(500, 'Internal error')), false);
  assert.equal(isMfaError(new Error('Complete MFA setup before privileged actions')), false);
  assert.equal(isMfaError(null), false);
});

test('Admin page loads organization data independently from MFA-gated audit logs and grants', () => {
  const src = read('web/app/admin/page.tsx');
  const loadOrg = blockBetween(src, 'const loadOrg = useCallback', 'const loadAudit = useCallback');
  const loadAudit = blockBetween(src, 'const loadAudit = useCallback', 'const loadGrants = useCallback');
  const loadGrants = blockBetween(src, 'const loadGrants = useCallback', 'const reloadAll = useCallback');
  const reloadAll = blockBetween(src, 'const reloadAll = useCallback', 'useEffect(');

  assert.match(loadOrg, /apiFetch<Department\[\]>\('\/departments'\)/);
  assert.match(loadOrg, /apiFetch<Designation\[\]>\('\/designations'\)/);
  assert.equal(loadOrg.includes('/admin/audit-logs'), false);
  assert.equal(loadOrg.includes('/admin/grants'), false);

  assert.match(loadAudit, /apiFetch<AuditRow\[\]>/);
  assert.equal(loadAudit.includes('/departments'), false);
  assert.equal(loadAudit.includes('/designations'), false);

  assert.match(loadGrants, /apiFetch<GrantRow\[\]>\('\/admin\/grants'\)/);
  assert.equal(loadGrants.includes('/audit-logs'), false);

  assert.match(reloadAll, /Promise\.all\(\[loadOrg\(\), loadAudit\(filter\), loadGrants\(\)\]\)/);
  assert.match(src, /mfaRequired/);
  assert.match(src, /href="\/security\/mfa"/);
  assert.match(src, /Enable MFA/);
});

test('Employees onboarding offers quick-add department/designation with CSRF-safe idempotent POSTs and MFA guidance', () => {
  const src = read('web/app/employees/page.tsx');

  const addDept = blockBetween(src, 'async function onQuickAddDepartment()', 'async function onQuickAddDesignation()');
  assert.match(addDept, /apiFetch<Department>\('\/departments', \{[\s\S]*?method: 'POST'[\s\S]*?'Idempotency-Key': crypto\.randomUUID\(\)/);
  assert.match(addDept, /setForm\(\(f\) => \(\{ \.\.\.f, departmentId: dept\.id, designationId: '' \}\)\)/);

  const addDesig = blockBetween(src, 'async function onQuickAddDesignation()', 'async function onDeactivate');
  assert.match(addDesig, /apiFetch<Designation>\('\/designations', \{[\s\S]*?method: 'POST'[\s\S]*?'Idempotency-Key': crypto\.randomUUID\(\)/);
  assert.match(addDesig, /departmentId: form\.departmentId \|\| null/);
  assert.match(addDesig, /setForm\(\(f\) => \(\{ \.\.\.f, designationId: created\.id \}\)\)/);

  assert.ok(src.includes('Quick add department or designation'));
  assert.ok(src.includes('aria-label="New department name"'));
  assert.ok(src.includes('aria-label="New designation title"'));
  assert.match(src, /<ErrorNotice message=\{error\.message\} mfa=\{error\.mfa\} \/>/);
  assert.ok(src.includes('href="/security/mfa"'));
  assert.match(src, /docsError\.mfa/);
});

test('ErrorNotice links MFA failures directly to /security/mfa', () => {
  const src = read('web/components/ErrorNotice.tsx');
  assert.match(src, /href="\/security\/mfa"/);
  assert.ok(src.includes('Enable MFA'));
  assert.match(src, /mfa = false/);
});
