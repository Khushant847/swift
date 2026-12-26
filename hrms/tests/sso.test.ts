import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { env } from '../src/shared/config.js';
import { BRIDGE_MAX_LIFETIME_SECONDS, isAllowedRedirect, verifyBridgeToken } from '../src/shared/sso.js';

const { privateKey, publicKey } = await generateKeyPair('RS256');
const publicPem = await exportSPKI(publicKey, 'PEM');
const validRedirect = 'http://localhost:5173/auth/bridge';

env.BRIDGE_PUBLIC_KEY_PEM = publicPem;
env.BRIDGE_ISSUER = 'https://cms.example.test';
env.BRIDGE_AUDIENCE = 'swift-workforce';
env.BRIDGE_ALLOWED_ORIGINS = 'http://localhost:5173,https://swiftinstruments.co.in';

async function makeToken(overrides: Record<string, unknown> = {}, opts: { lifetimeSec?: number } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + (opts.lifetimeSec ?? 45);
  const claims = {
    sub: 'cms-admin-1',
    purpose: 'sso-bridge',
    nonce: 'state-1234567890',
    jti: 'jti-abcdef-123456',
    redirect_uri: validRedirect,
    ...overrides,
  };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(overrides.iss ?? env.BRIDGE_ISSUER)
    .setAudience(overrides.aud ?? env.BRIDGE_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(privateKey);
}

test('valid bridge token verifies with state binding', async () => {
  const token = await makeToken();
  const claims = await verifyBridgeToken(token, publicPem, 'state-1234567890');
  assert.equal(claims.sub, 'cms-admin-1');
  assert.equal(claims.purpose, 'sso-bridge');
});

test('rejects tampered signature, wrong issuer/audience, expired, long-lived, mismatched state and bad redirect', async () => {
  const valid = await makeToken();
  const badSig = valid.slice(0, -4) + 'AAAA';
  await assert.rejects(() => verifyBridgeToken(badSig, publicPem, 'state-1234567890'), /Invalid or expired/);
  await assert.rejects(async () => verifyBridgeToken(await makeToken({ iss: 'https://evil.test' }), publicPem, 'state-1234567890'), /Invalid or expired/);
  await assert.rejects(async () => verifyBridgeToken(await makeToken({ aud: 'other-app' }), publicPem, 'state-1234567890'), /Invalid or expired/);
  await assert.rejects(async () => verifyBridgeToken(await makeToken({}, { lifetimeSec: -10 }), publicPem, 'state-1234567890'), /Invalid or expired/);
  await assert.rejects(async () => verifyBridgeToken(await makeToken({}, { lifetimeSec: BRIDGE_MAX_LIFETIME_SECONDS + 30 }), publicPem, 'state-1234567890'), /lifetime exceeds/);
  await assert.rejects(() => verifyBridgeToken(valid, publicPem, 'different-state-1234'), /state mismatch/);
  await assert.rejects(async () => verifyBridgeToken(await makeToken({ redirect_uri: 'https://evil.test/cb' }), publicPem, 'state-1234567890'), /redirect URI/);
  assert.equal(isAllowedRedirect(validRedirect), true);
  assert.equal(isAllowedRedirect('https://evil.test/cb'), false);

  // Same-domain Option A: callback must stay inside /workforce/
  env.BRIDGE_REQUIRED_PATH_PREFIX = '/workforce/';
  assert.equal(isAllowedRedirect('https://swiftinstruments.co.in/workforce/auth/bridge'), true);
  assert.equal(isAllowedRedirect('https://swiftinstruments.co.in/admin/bridge'), false);
  env.BRIDGE_REQUIRED_PATH_PREFIX = '';
});

test('rejects tokens without purpose/jti/nonce', async () => {
  await assert.rejects(
    async () => verifyBridgeToken(await makeToken({ purpose: 'access-token' }), publicPem, 'state-1234567890'),
    /Malformed/,
  );
  await assert.rejects(
    async () => verifyBridgeToken(await makeToken({ jti: undefined }), publicPem, 'state-1234567890'),
    /Malformed/,
  );
});
