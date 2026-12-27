#!/usr/bin/env node
/**
 * Phase 11 zero-dependency load smoke test.
 *
 * Safe by default: only localhost targets are allowed unless --allow-remote is
 * passed, and remote targets must use HTTPS. Uses GET only; never logs headers,
 * cookies or tokens. Compare the summary against docs/hrms/phase11-hardening.md
 * acceptance thresholds.
 *
 * Examples:
 *   node scripts/load-smoke.mjs --url http://127.0.0.1:4100/health/live --requests 500 --concurrency 20
 *   node scripts/load-smoke.mjs --url http://localhost:3100/workforce/login --requests 300
 *   node scripts/load-smoke.mjs --url https://example.vercel.app/workforce/health/live --allow-remote
 *   node scripts/load-smoke.mjs --url http://127.0.0.1:4100/health/metrics --token-env INTERNAL_METRICS_TOKEN
 */
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const MAX_REQUESTS = 5000;
const MAX_CONCURRENCY = 100;

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

export function summarize(samples, { wallMs = 0 } = {}) {
  const total = samples.length;
  const latencies = samples.filter((s) => s.ok).map((s) => s.ms);
  const errors = samples.filter((s) => !s.ok).length;
  const statuses = {};
  for (const s of samples) statuses[String(s.status)] = (statuses[String(s.status)] ?? 0) + 1;
  const sorted = [...latencies].sort((a, b) => a - b);
  const rps = wallMs > 0 ? Math.round((total / (wallMs / 1000)) * 10) / 10 : 0;
  return {
    requests: total,
    ok: latencies.length,
    errors,
    errorRate: total ? Math.round((errors / total) * 10000) / 10000 : 0,
    rps,
    latencyMs: {
      min: sorted.length ? Math.round(sorted[0] * 10) / 10 : 0,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      max: sorted.length ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
    },
    statuses,
  };
}

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:4100/health/live',
    requests: 200,
    concurrency: 10,
    timeoutMs: 10000,
    allowRemote: false,
    tokenEnv: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--allow-remote') { opts.allowRemote = true; continue; }
    const next = argv[i + 1];
    if (a === '--url' && next) { opts.url = next; i++; }
    else if (a === '--requests' && next) { opts.requests = Number(next); i++; }
    else if (a === '--concurrency' && next) { opts.concurrency = Number(next); i++; }
    else if (a === '--timeout-ms' && next) { opts.timeoutMs = Number(next); i++; }
    else if (a === '--token-env' && next) { opts.tokenEnv = next; i++; }
    else { throw new Error(`Unknown or incomplete argument: ${a}`); }
  }
  if (!Number.isInteger(opts.requests) || opts.requests < 1 || opts.requests > MAX_REQUESTS) {
    throw new Error(`--requests must be an integer 1..${MAX_REQUESTS}`);
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > MAX_CONCURRENCY) {
    throw new Error(`--concurrency must be an integer 1..${MAX_CONCURRENCY}`);
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 100) throw new Error('--timeout-ms must be >= 100');
  return opts;
}

function assertSafeTarget(rawUrl, allowRemote) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('Invalid --url'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http(s) URLs are allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (!isLocal && !allowRemote) {
    throw new Error('Refusing non-local target without --allow-remote (prevents accidental production load)');
  }
  if (!isLocal && url.protocol !== 'https:') throw new Error('Remote targets must use HTTPS');
  return url;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const url = assertSafeTarget(opts.url, opts.allowRemote);
  const headers = {};
  if (opts.tokenEnv) {
    const token = process.env[opts.tokenEnv];
    if (!token) throw new Error(`Environment variable ${opts.tokenEnv} is not set`);
    headers['x-internal-metrics-token'] = token;
  }

  const samples = [];
  let cursor = 0;
  const started = performance.now();

  async function worker() {
    while (cursor < opts.requests) {
      const current = cursor++;
      const t0 = performance.now();
      let status = 0;
      try {
        const res = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(opts.timeoutMs) });
        status = res.status;
        await res.arrayBuffer();
      } catch {
        status = 0;
      }
      samples[current] = { ms: performance.now() - t0, ok: status >= 200 && status < 400, status };
    }
  }

  await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
  const wallMs = performance.now() - started;
  const summary = summarize(samples, { wallMs });
  console.log(JSON.stringify({ target: `${url.origin}${url.pathname}`, concurrency: opts.concurrency, wallMs: Math.round(wallMs), ...summary }, null, 2));
  if (summary.errors > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
