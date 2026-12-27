#!/usr/bin/env node
/**
 * Generates a dedicated RS256 keypair for the CMS → HRMS SSO bridge.
 *
 * Run locally and store the outputs directly in your secret manager:
 *   - CMS backend env: HRMS_BRIDGE_PRIVATE_KEY_PEM (private key, SECRET)
 *   - HRMS API env:    BRIDGE_PUBLIC_KEY_PEM       (public key, non-secret)
 *
 * Never reuse the CMS JWT_SECRET and never commit or share the private key.
 * Newlines are printed as literal \n so the PEM can be pasted as a single env value.
 */
import { generateKeyPairSync } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const oneLine = (pem) => pem.trim().replace(/\n/g, '\\n');
console.log('HRMS_BRIDGE_PRIVATE_KEY_PEM=' + oneLine(privateKey));
console.log('BRIDGE_PUBLIC_KEY_PEM=' + oneLine(publicKey));
