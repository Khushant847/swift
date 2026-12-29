import test from 'node:test';
import assert from 'node:assert/strict';
import { passwordPolicyError, isPasswordReused } from '../src/shared/passwordPolicy.js';
import { generateTemporaryPassword, hashPassword } from '../src/shared/crypto.js';

test('password policy rejects weak and common passwords', () => {
  assert.ok(passwordPolicyError('short1A'));
  assert.ok(passwordPolicyError('alllowercase123456'));
  assert.ok(passwordPolicyError('ALLUPPERCASE123456'));
  assert.ok(passwordPolicyError('NoDigitsAtAllHere'));
  assert.ok(passwordPolicyError('password123456'));
  assert.equal(passwordPolicyError('Strong-Passphrase-2026!'), null);
});

test('generated temporary passwords satisfy policy and are unique', () => {
  const first = generateTemporaryPassword();
  const second = generateTemporaryPassword();
  assert.equal(passwordPolicyError(first), null);
  assert.equal(passwordPolicyError(second), null);
  assert.notEqual(first, second);
});

test('rejects reuse of last 5 passwords', async () => {
  const old = await hashPassword('Old-Strong-Password-2026!');
  const newer = await hashPassword('New-Strong-Password-2026!');
  assert.equal(await isPasswordReused('Old-Strong-Password-2026!', [old, newer]), true);
  assert.equal(await isPasswordReused('Fresh-Strong-Password-2026!', [old, newer]), false);
});
