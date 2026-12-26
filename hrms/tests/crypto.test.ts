import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptField, decryptField, hashPassword, verifyPassword, randomToken, sha256Hex } from '../src/shared/crypto.js';

test('Argon2id PHC hashing and constant-work verification', async () => {
  const hash = await hashPassword('Str0ng-Passphrase-2026!');
  assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(await verifyPassword('Str0ng-Passphrase-2026!', hash), true);
  assert.equal(await verifyPassword('wrong-password', hash), false);
  assert.equal(await verifyPassword('anything', null), false);
  const hash2 = await hashPassword('Str0ng-Passphrase-2026!');
  assert.notEqual(hash, hash2, 'salts must be unique');
});

test('AES-256-GCM field encryption round-trip and tamper detection', () => {
  const secret = 'JBSWY3DPEHPK3PXP';
  const encrypted = encryptField(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(decryptField(encrypted), secret);
  const parts = encrypted.split(':');
  assert.equal(parts[0], 'v1');
  parts[3] = parts[3]!.slice(0, -2) + 'AA';
  assert.throws(() => decryptField(parts.join(':')));
});

test('token helpers', () => {
  assert.notEqual(randomToken(), randomToken());
  assert.equal(sha256Hex('abc').length, 64);
});
