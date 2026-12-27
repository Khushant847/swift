import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BLOOD_GROUPS,
  isBloodGroup,
  isValidAadhaar,
  isValidPan,
  isValidPhone,
  maskAadhaar,
  maskPan,
  maskProtected,
  normalizeAadhaar,
  normalizePan,
  normalizePhone,
} from '../src/shared/employeeProfile.js';
import { redactAuditValue } from '../src/shared/audit.js';
import { hmacField } from '../src/shared/crypto.js';
import {
  DOCUMENT_KINDS,
  MAX_SIGNED_URL_SECONDS,
  allowedMimeTypesForKind,
  assertDocumentKeyForEmployee,
  buildStorageKey,
  isAllowedMimeForKind,
} from '../src/shared/documentStorage.js';

test('Phase 12: Aadhaar Verhoeff validation and normalization', () => {
  assert.equal(normalizeAadhaar('4991 1866 5246'), '499118665246');
  assert.equal(normalizeAadhaar('499118665246'), '499118665246');
  assert.equal(isValidAadhaar('499118665246'), true);
  assert.equal(isValidAadhaar('999999990019'), true);
  assert.equal(isValidAadhaar('234567890123'), false, 'checksum mismatch must be rejected');
  assert.equal(isValidAadhaar('123456789012'), false);
  assert.equal(isValidAadhaar('099118665246'), false, 'Aadhaar cannot start with 0');
  assert.equal(isValidAadhaar('49911866524'), false, 'must be 12 digits');
  assert.throws(() => normalizeAadhaar('234567890123'), /valid 12-digit Aadhaar/);
});

test('Phase 12: PAN, phone, blood group and masking helpers', () => {
  assert.equal(normalizePan('abcde1234f'), 'ABCDE1234F');
  assert.equal(isValidPan('ABCDE1234F'), true);
  assert.equal(isValidPan('ABCDE12345'), false);
  assert.throws(() => normalizePan('INVALID'), /valid PAN/);

  assert.equal(normalizePhone('+91 98765 43210'), '+919876543210');
  assert.equal(normalizePhone('(022) 1234-5678'), '02212345678');
  assert.equal(isValidPhone('9876543210'), true);
  assert.equal(isValidPhone('12345'), false);

  for (const group of BLOOD_GROUPS) assert.equal(isBloodGroup(group), true);
  assert.equal(isBloodGroup('Z+'), false);

  assert.equal(maskAadhaar('5246'), 'XXXX XXXX 5246');
  assert.equal(maskAadhaar(null), null);
  assert.equal(maskPan('1234'), 'XXXXXX1234');
  assert.equal(maskPan(null), null);
  assert.equal(maskProtected(true), '••••••');
  assert.equal(maskProtected(false), null);
});

test('Phase 12: audit redaction covers new sensitive profile fields', () => {
  const redacted = redactAuditValue({
    aadhaarEnc: 'v1:secret',
    aadhaarHash: 'hash',
    aadhaarLast4: '5246',
    panEnc: 'v1:secret',
    panHash: 'hash',
    panLast4: '1234',
    fatherNameEnc: 'v1:secret',
    fatherName: 'Someone',
    addressEnc: 'v1:secret',
    address: 'Somewhere',
    phone: '+919876543210',
    emergencyContactEnc: 'v1:secret',
    qualification: 'B.Tech',
    bloodGroup: 'O+',
    fields: ['aadhaar', 'pan'],
  }) as Record<string, unknown>;
  for (const key of [
    'aadhaarEnc', 'aadhaarHash', 'aadhaarLast4', 'panEnc', 'panHash', 'panLast4',
    'fatherNameEnc', 'fatherName', 'addressEnc', 'address', 'phone', 'emergencyContactEnc',
  ]) {
    assert.equal(redacted[key], '[REDACTED]', `${key} must be redacted`);
  }
  assert.equal(redacted.qualification, 'B.Tech');
  assert.equal(redacted.bloodGroup, 'O+');
  assert.deepEqual(redacted.fields, ['aadhaar', 'pan']);
});

test('Phase 12: keyed field hashes are deterministic and keyed', () => {
  const a = hmacField('499118665246');
  const b = hmacField('499118665246');
  assert.equal(a, b);
  assert.notEqual(a, hmacField('499118665247'));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a.includes('499118665246'), false);
});

test('Phase 12: document kinds and MIME policy', () => {
  assert.deepEqual([...DOCUMENT_KINDS], ['PROFILE_PHOTO', 'QUALIFICATION_PROOF', 'ID_PROOF', 'OTHER']);
  assert.deepEqual(allowedMimeTypesForKind('PROFILE_PHOTO').sort(), ['image/jpeg', 'image/png']);
  assert.equal(isAllowedMimeForKind('PROFILE_PHOTO', 'application/pdf'), false);
  assert.equal(isAllowedMimeForKind('QUALIFICATION_PROOF', 'application/pdf'), true);
  assert.equal(isAllowedMimeForKind('QUALIFICATION_PROOF', 'application/x-msdownload'), false);
  assert.equal(MAX_SIGNED_URL_SECONDS, 300);
});

test('Phase 12: storage keys are bound to employee id and exact MIME extension', () => {
  const key = buildStorageKey('emp_123', 'application/pdf');
  assert.match(key, /^employees\/emp_123\/[0-9a-f-]{36}\.pdf$/);
  assert.doesNotThrow(() => assertDocumentKeyForEmployee(key, 'emp_123', 'application/pdf'));
  assert.throws(() => assertDocumentKeyForEmployee(key, 'emp_999', 'application/pdf'), /Invalid document key/);
  assert.throws(() => assertDocumentKeyForEmployee(key, 'emp_123', 'image/png'), /does not match document type/);
  assert.throws(() => assertDocumentKeyForEmployee('employees/emp_123/../emp_999/x.pdf', 'emp_123'), /Invalid document key/);
  assert.throws(() => assertDocumentKeyForEmployee('reports/emp_123/x.pdf', 'emp_123'), /Invalid document key/);
  assert.throws(() => buildStorageKey('emp_123', 'application/x-msdownload'), /Unsupported document type/);
  assert.equal(/employees\/emp_123\/[0-9a-f-]{36}\.jpg/.test(buildStorageKey('emp_123', 'image/jpeg')), true);
});

test('Phase 12: employee profile and document routes enforce MFA, permission and key binding', () => {
  const src = readFileSync(new URL('../src/api/routes/employees.routes.ts', import.meta.url), 'utf8');
  const blockFor = (marker: string) => {
    const idx = src.indexOf(marker);
    assert.notEqual(idx, -1, `route marker not found: ${marker}`);
    const next = src.indexOf('employeesRouter.', idx + marker.length);
    return src.slice(idx, next === -1 ? undefined : next);
  };

  const writeRoutes: Array<[string, string]> = [
    ["'/',\n  requireMfaForPrivileged,", "employee:write"],
    ["'/:id/reveal-sensitive'", "employee:read:all"],
    ["'/:id/status'", "employee:write"],
    ["'/:id',\n  requireMfaForPrivileged,", "employee:write"],
    ["'/:id/deactivate'", "employee:write"],
    ["'/:id/documents/presign'", "employee:write"],
    ["'/:id/documents/blob-upload'", "employee:write"],
    ["'/:id/documents',\n  requireMfaForPrivileged,\n  requirePermission('employee:write'),", "employee:write"],
    ["'/:id/documents',\n  requireMfaForPrivileged,\n  requirePermission('employee:read:all'),", "employee:read:all"],
    ["'/:id/documents/:docId'", "employee:write"],
  ];
  for (const [marker, permission] of writeRoutes) {
    const block = blockFor(marker);
    assert.match(block, /requireMfaForPrivileged/, `${marker} must require MFA`);
    assert.ok(block.includes(`requirePermission('${permission}')`), `${marker} must require ${permission}`);
  }
  assert.match(src, /assertDocumentKeyForEmployee\(storageKey, employee\.id, mimeType\)/);
  assert.match(src, /verifyUploadedStorageDocument\(provider, body\.storageKey, employee\.id, body\.sizeBytes, body\.mimeType\)/);
  assert.match(src, /action: 'employee_sensitive_revealed'/);
});
