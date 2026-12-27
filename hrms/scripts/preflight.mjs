#!/usr/bin/env node
/**
 * Phase 10 deployment preflight — static config + optional required env NAME check.
 *
 * Usage:
 *   node scripts/preflight.mjs                 # static deploy-config checks only
 *   node scripts/preflight.mjs --strict-env    # also require production env names
 *
 * Never prints, logs or inspects env VALUES (secrets stay in the secret store).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const results = [];
const check = (name, condition, hint = '') => results.push({ name, ok: Boolean(condition), hint });

try {
  const cfg = JSON.parse(read('vercel.json'));
  check('region is bom1 (India)', cfg.regions?.includes('bom1'));
  check('services web + api are containers',
    cfg.services?.web?.runtime === 'container' && cfg.services?.api?.runtime === 'container');
  check('Dockerfiles for web/api/workers exist',
    ['Dockerfile.web', 'Dockerfile.api', 'Dockerfile.workers'].every((f) => existsSync(join(root, f))));
  check('daemon workers configured with 1 bom1 instance', cfg.daemons?.workers?.instances?.bom1 === 1);
  const sources = cfg.rewrites?.map((r) => (typeof r.destination === 'object' ? r.destination.service : '')) ?? [];
  check('rewrite order routes /workforce/api before /workforce web fallback',
    sources[0] === 'api' && sources[1] === 'api' && sources[2] === 'web');

  // Verify Docker CMD targets the real compiled output path (tsconfig rootDir/outDir).
  const apiTs = JSON.parse(read('tsconfig.api.json'));
  const workersTs = JSON.parse(read('tsconfig.workers.json'));
  const apiEntry = join(apiTs.compilerOptions.outDir, 'src/api/server.js').replace(/\\/g, '/');
  const workersEntry = join(workersTs.compilerOptions.outDir, 'src/workers/index.js').replace(/\\/g, '/');
  check('Dockerfile.api CMD matches compiled entrypoint', read('Dockerfile.api').includes(apiEntry), apiEntry);
  check('Dockerfile.workers CMD matches compiled entrypoint', read('Dockerfile.workers').includes(workersEntry), workersEntry);
  check('Dockerfile.web uses standalone .cjs entrypoint',
    read('Dockerfile.web').includes('server.cjs') && read('Dockerfile.web').includes('/app/web/.next/standalone'));

  if (process.argv.includes('--strict-env')) {
    const required = [
      'DATABASE_URL', 'REDIS_URL', 'FIELD_ENCRYPTION_KEY', 'INTERNAL_METRICS_TOKEN',
      'BRIDGE_PUBLIC_KEY_PEM', 'BRIDGE_ISSUER', 'BRIDGE_ALLOWED_ORIGINS', 'BRIDGE_REQUIRED_PATH_PREFIX',
      'WEB_ORIGIN', 'API_ORIGIN', 'PUBLIC_BASE_URL', 'COOKIE_PATH', 'TRUST_PROXY',
      'S3_BUCKET', 'S3_ENDPOINT', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY',
      'HRMS_BOOTSTRAP_EMAIL', 'HRMS_BOOTSTRAP_PASSWORD',
    ];
    for (const name of required) check(`env ${name} present`, Boolean(process.env[name]));
  }
} catch (err) {
  check('preflight executed', false, err instanceof Error ? err.message : String(err));
}

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.hint ? ` (${r.hint})` : ''}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`Preflight: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
