import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  BRIDGE_AUDIENCE,
  BRIDGE_CALLBACK_PATH,
  BRIDGE_LIFETIME_SECONDS,
  BRIDGE_PURPOSE,
  buildBridgeToken,
} from '../src/lib/workforceBridge';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const issuer = 'https://swiftinstruments.co.in';
const redirectOrigin = 'https://swiftinstruments.co.in';

test('bridge token matches HRMS verifyBridgeToken contract (RS256, <=60s, claims, single-use fields)', () => {
  const issued = buildBridgeToken({
    adminId: 'cms-admin-42',
    email: 'owner@swiftinstruments.co.in',
    privateKeyPem: privateKey.replace(/\n/g, '\\n'), // escaped env form
    issuer: issuer + '/',
    redirectOrigin: redirectOrigin + '/',
  });

  assert.equal(issued.expiresInSeconds, BRIDGE_LIFETIME_SECONDS);
  assert.ok(issued.expiresInSeconds <= 60);
  assert.match(issued.state, /^[A-Za-z0-9_-]{16,}$/);
  assert.match(issued.jti, /^[0-9a-f-]{36}$/i);

  const decodedHeader = jwt.decode(issued.code, { complete: true });
  assert.equal(decodedHeader?.header.alg, 'RS256');

  // Same verification options as hrms/src/shared/sso.ts verifyBridgeToken().
  const claims = jwt.verify(issued.code, publicKey, {
    algorithms: ['RS256'],
    issuer,
    audience: BRIDGE_AUDIENCE,
  }) as jwt.JwtPayload;

  assert.equal(claims.sub, 'cms-admin-42');
  assert.equal(claims.email, 'owner@swiftinstruments.co.in');
  assert.equal(claims.purpose, BRIDGE_PURPOSE);
  assert.equal(claims.nonce, issued.state);
  assert.equal(claims.jti, issued.jti);
  assert.equal(claims.redirect_uri, `${redirectOrigin}${BRIDGE_CALLBACK_PATH}`);
  assert.ok(claims.exp && claims.iat && claims.exp - claims.iat <= 60);

  const url = new URL(issued.redirectUrl);
  assert.equal(url.origin, redirectOrigin);
  assert.equal(url.pathname, BRIDGE_CALLBACK_PATH);
  assert.equal(url.searchParams.get('code'), issued.code);
  assert.equal(url.searchParams.get('state'), issued.state);
  assert.equal([...url.searchParams.keys()].length, 2);
});

test('rejects long lifetime, mismatched issuer/redirect origin and missing signing key', () => {
  const base = { adminId: 'a', email: 'a@b.test', privateKeyPem: privateKey, issuer, redirectOrigin };
  assert.throws(() => buildBridgeToken({ ...base, lifetimeSeconds: 61 }), /<= 60 seconds/);
  assert.throws(() => buildBridgeToken({ ...base, redirectOrigin: 'https://evil.test' }), /must match/);
  assert.throws(() => buildBridgeToken({ ...base, privateKeyPem: '' }), /signing key not configured/);
});

test('issues distinct jti and state on every call (no token reuse across clicks)', () => {
  const base = { adminId: 'a', email: 'a@b.test', privateKeyPem: privateKey, issuer, redirectOrigin };
  const first = buildBridgeToken(base);
  const second = buildBridgeToken(base);
  assert.notEqual(first.jti, second.jti);
  assert.notEqual(first.state, second.state);
  assert.notEqual(first.code, second.code);
});
