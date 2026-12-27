# Phase 11 — Pre-Launch Hardening Runbook

Status: **pre-launch hardening complete** (code + docs + tests). Production verification items run **after** Phase 10 activation, once `swift-workforce` has production secrets.

## 1. Audit summary (what already existed vs gaps)

| Area | Already present | Gap found | Pre-launch action |
| --- | --- | --- | --- |
| Health | `/health/live`, `/health/ready` (DB + Redis), `/health/workers` (queue counts + 30s heartbeat), `/health/metrics` (token-gated in prod) | Metrics are per-container in-memory; no external scrape/alert wiring | Documented alert matrix + scrape plan (§3); load-smoke script for metrics endpoint |
| Logging | Pino JSON logs with secret/PII redaction paths; `x-request-id` response header; errors log `requestId` | No structured access log per request; unsanitized client `x-request-id` accepted | Sanitized request IDs (`[A-Za-z0-9._-]{1,64}`) + one structured `http request` log line per request (method, route pattern, status, durationMs; **no** query strings/body/cookies) |
| Worker reliability | Idempotent job IDs, retries 5× exponential backoff, failed jobs retained, graceful SIGTERM shutdown, heartbeat | No `worker.on('error')` listener — transient Redis/connection errors could become uncaught exceptions | Added `error` listener logging queue + error, daemon stays alive |
| Secrets/config | Prod fail-closed guard for missing `FIELD_ENCRYPTION_KEY`, `BRIDGE_PUBLIC_KEY_PEM`, `INTERNAL_METRICS_TOKEN`, loopback `DATABASE_URL` | `FIELD_ENCRYPTION_KEY` only checked non-empty at boot (bad key failed later at first use) | Boot-time format check: strict 32-byte base64 (44-char, padded); invalid key refuses startup in production |
| Backups/retention | Design intent in `phase2-data-api.md`; `backup-schedule` queue exists | No concrete provider runbook, restore drill, S3 lifecycle or retention table; `backup-schedule` handler is a **log-only placeholder** | Added backup/restore & retention runbook (§4). Do **not** rely on the `backup-schedule` queue until a real handler is built and restore-tested |
| Dependencies | `npm audit` baseline | 10 advisories (6 high, 4 moderate, 0 critical); every fix is a breaking major upgrade | Triaged in §5; runtime mitigations documented; major upgrades deferred to a dedicated post-launch PR |
| Load testing | Acceptance gates sketched in `phase2-architecture.md` | No runnable tool | Added zero-dependency `hrms/scripts/load-smoke.mjs` (localhost-only by default, GET-only, no secret printing) + thresholds (§6) |

## 2. Files changed in this phase

- `hrms/src/api/middleware/security.ts` — `sanitizeRequestId()` export, safe request-id handling, structured access log on response finish.
- `hrms/src/shared/config.ts` — `isValidFieldEncryptionKey()` export + production boot check.
- `hrms/src/workers/index.ts` — `worker.on('error')` logging listener.
- `hrms/scripts/load-smoke.mjs` — load smoke utility (`summarize()` / `percentile()` exported for tests).
- `hrms/tests/hardening.test.ts` — tests for request-id sanitization, key validation, worker error listener, load-smoke summary.
- This runbook.

Nothing in the public website (`apps/web`, `apps/admin`, `apps/backend`) or existing HRMS business logic/DB schema was changed.

## 3. Monitoring & alerting (wire in Vercel/monitoring after activation)

Every endpoint is under `/workforce/health/*` on the main domain (routed to the `api` service as `/health/*`).

| Signal | Check | Suggested alert |
| --- | --- | --- |
| Liveness | `GET /workforce/health/live` → 200, `status: ok` | 2 consecutive failures over 2 min (external uptime check, 60s period) |
| Readiness | `GET /workforce/health/ready` → 200 with `db: up`, `redis: up` | 2 consecutive non-200 or any `503` |
| Workers Daemon | `GET /workforce/health/workers` → `status: ok` and `workerHeartbeat` age < 30s (Redis TTL 30s, refreshed every 10s) | `status: degraded` or heartbeat age > 45s for 2 checks |
| Queue depth | `/health/workers` `waiting` / `failed` per queue | `failed` increases on any queue; `waiting > 50` for 10 min |
| HTTP 5xx | `/health/metrics` `hrms_http_requests_total{status=~"5.."}` | 5xx ratio > 1% over 5 min |
| Latency | `hrms_http_request_duration_ms_p95` / `_p99` | p95 > 500ms (API) or p99 > 1500ms sustained 10 min |
| Rate limiting | `hrms_rate_limit_rejected_total`, `hrms_rate_limit_error_total` | `rate_limit_error_total > 0` (Redis degraded); spike in `login`/`mfa`/`bridge` rejects = possible brute force |
| Error logs | Structured Pino logs: `http request` (`status >= 500`), `Unhandled HRMS error`, `Worker job failed`, `Worker error` | Notify on any `Unhandled HRMS error`; correlate with `requestId` returned in `x-request-id` |
| Protection bypass | `swift-workforce` preview automation-bypass secret created by `vercel curl` during Phase 10 | Revoke in project **Deployment Protection** settings once preview verification is done |

Notes:
- `/workforce/health/metrics` in production requires header `x-internal-metrics-token: $INTERNAL_METRICS_TOKEN` and returns `404` otherwise (avoid probing via public URL; use a private monitor).
- Metrics are **per container instance** in memory (counters/histograms reset on cold start). Treat them as lightweight instance diagnostics; use Vercel Logs / an external uptime monitor as the source of truth until a shared metrics backend is added post-launch.
- Access log line shape: `{"requestId":"…","method":"GET","route":"/api/v1/employees","status":200,"durationMs":12}` — never includes query strings, bodies, cookies or tokens.

## 4. Backup, restore & retention runbook

Targets (draft — require Owner sign-off): **RPO ≤ 15 minutes**, **RTO ≤ 4 hours**. With 30–100 employees, provider-managed PITR is sufficient; no custom backup worker is required for launch.

### 4.1 Backups (managed private Postgres)
1. Enable the provider's automated backups **and** point-in-time recovery (WAL archiving) on the HRMS Postgres instance; ensure encryption at rest and private networking only.
2. Keep the application role (`hrms_app`) DDL-restricted; migrations run with `DATABASE_MIGRATE_URL` / migrate role.
3. Take a daily logical dump to private encrypted storage from a trusted host/network with a read-only backup role (never commit or log connection strings):
   - Example: `pg_dump --format=custom --no-owner --no-privileges -f hrms-$(date +%F).dump` using a secret-managed connection env var; encrypt at rest in a private bucket with its own credentials.
4. Redis is **ephemeral** (sessions, rate limits, BullMQ queues, replay cache). No long-term HR data lives only in Redis; queue durability during Redis loss is best-effort by design. Redis persistence is optional for queue continuity.
5. **`backup-schedule` queue warning:** the `backup-schedule` handler currently only logs the job — it does **not** create or verify backups. Rely on provider-managed backups until a real signed/encrypted backup job is implemented and restore-tested.

### 4.2 Monthly restore drill (must be recorded)
1. Restore the latest daily dump (and one PITR point) into a **scratch** Postgres database — never over production.
2. Verify: `prisma migrate status` clean; row counts for `Employee`, `User`, `AttendanceDay`, `LeaveRequest`, `PayrollRun`, `AuditLog` match pre-restore expectations; spot-check audit append-only behavior.
3. Point a temporary local API at the scratch DB only; verify `/health/ready` and a read-only login/employee-list query.
4. Record date, backup timestamp restored, RTO achieved, anomalies, and sign-off. Fix any gap before the next month.
5. Repeat additionally before any production schema migration (take/verify backup → migrate → health/smoke check).

### 4.3 Retention (defaults — Owner approval pending)

| Data | Default retention | Mechanism |
| --- | --- | --- |
| Generated report CSVs (`reports/` prefix) | 24 hours (matches export `expiresAt` 24h) | S3 bucket lifecycle rule: expire `reports/` objects after 1 day; keep bucket private |
| Report export metadata rows | Keep until housekeeping approved | Downloads already reject expired rows; add periodic purge post-launch if required |
| Employee documents (`employees/` prefix) | Follow employment/HR retention policy (pending) | Private bucket; deletion via admin workflow; no public access |
| Audit logs | Append-only; retention period pending Owner/CA input | No automatic deletion |
| Notifications / delivery logs | Operational; purge window pending | Scheduled cleanup post-launch |
| S3 objects | Encrypted (`AES256`), private, no public-read; signed URLs ≤300s | Bucket policy + lifecycle rules |

## 5. Dependency audit (2026-12-27, `npm audit --omit=dev`)

Summary: **10 vulnerabilities — 6 high, 4 moderate, 0 critical.** All available fixes require breaking major version jumps, so they are intentionally **not** applied blindly before launch:

| Package | Severity | Fix requires | Practical exposure / mitigation |
| --- | --- | --- | --- |
| `zod` < 4.6.6 | high | `zod@4.6.7` (major) | Memory exhaustion via oversized constrained collections; JSON bodies capped at **256 kb** (`jsonBodyParser`), rate-limited. Track dedicated upgrade PR with full test suite |
| `prisma`, `@prisma/config`, `effect`, `deepmerge-ts` | high | `prisma@8.0.1` (major) | CLI/build tooling; not in HTTP runtime path. No untrusted schema merges at runtime |
| `postcss` (bundled under `next`) | high/moderate | `next@16.5.3` (major) | Build-time CSS processing; no user-supplied CSS. Defer Next 16 upgrade to post-launch regression PR |
| `bullmq` via `cron-parser`, `semver` | moderate | `bullmq@6.9.3` (major) | Cron parsing only applies to repeatable jobs; HRMS does not create repeatable/cron jobs (no `repeat`/`JobScheduler` usage). Upgrading BullMQ majors before launch risks worker behavior |
| `next` direct (postcss) | moderate | `next@16.5.3` | Same as postcss above |

Post-launch action: upgrade one major at a time (`zod` → `bullmq` → `next`/`prisma`), running `npm run typecheck`, unit + integration tests (`RUN_INTEGRATION=1 npm test`) and container builds after each.

### Other security checklist items
- **SSO bridge keypair:** dedicated RS256 keypair only; rotate by generating a new pair, setting `BRIDGE_PUBLIC_KEY_PEM` on HRMS and redeploying **first**, then `HRMS_BRIDGE_PRIVATE_KEY_PEM` on CMS and redeploying.
- **`FIELD_ENCRYPTION_KEY`:** validate/keep backed up in secret manager; rotating it requires re-encrypting MFA secrets and sensitive fields — do not rotate casually.
- **Deployment protection:** preview deployments remain behind Vercel Authentication. Revoke the automation-bypass secret created for `vercel curl` when no longer needed.
- **Headers:** API sends Helmet CSP/HSTS/Referrer-Policy/X-Frame-Options/DENY etc.; Next.js web sends `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy`. Full Next CSP is deferred to avoid breaking Next inline runtime scripts.
- **No PII in logs/metrics:** checked; audit redaction + Pino redaction + access log route-only.

## 6. Load-test plan & thresholds

Tool: `hrms/scripts/load-smoke.mjs` (Node 22+, no dependencies, GET only, localhost-only unless `--allow-remote`, remote requires HTTPS, never prints tokens).

```bash
# Local API liveness baseline (while HRMS dev stack is running)
node hrms/scripts/load-smoke.mjs --url http://127.0.0.1:4100/health/live --requests 500 --concurrency 20

# Local HRMS login page (Next.js web on 3100)
node hrms/scripts/load-smoke.mjs --url http://localhost:3100/workforce/login --requests 300 --concurrency 20

# Metrics endpoint using env token (token value never printed)
node hrms/scripts/load-smoke.mjs --url http://127.0.0.1:4100/health/metrics --token-env INTERNAL_METRICS_TOKEN --requests 100

# Public website baseline (local dev or after approval against prod)
node hrms/scripts/load-smoke.mjs --url http://localhost:3000/ --requests 300 --concurrency 20
```

Plan:
1. **Pre-activation baseline (website `swift`):** capture `/` and `/api/v1/products?limit=1` p50/p95/p99 + error rate before enabling `HRMS_ORIGIN`; confirm after activation there is no regression (HRMS code is not in the website bundle, so expectation is zero change).
2. **HRMS activation smoke (prod):** `--requests 200 --concurrency 10` on `/workforce/health/live` and `/workforce/login` (authenticated write paths are NOT load-tested; avoid triggering auth lockouts/rate limits).
3. **Peak simulation (staging/local first, then approved prod window):** up to `--concurrency 50` read-only for 100-employee headroom; pause if 5xx appears.
4. **Record results** (date, target, requests, concurrency, rps, p50/p95/p99, errorRate, statuses) in the operations log; re-run before each major release.

Draft acceptance thresholds (confirm with Owner):

| Target | p95 | p99 | Error rate |
| --- | --- | --- | --- |
| `/workforce/health/live` | < 200 ms (local) / < 500 ms (prod) | < 500 ms / < 1000 ms | 0% non-2xx |
| `/workforce/login` | < 800 ms (prod) | < 1500 ms | 0% |
| Website home / products (warm CDN) | no regression vs pre-activation baseline | — | 0% 5xx |

## 7. Post-activation verification checklist (run after Phase 10 go-live)

- [ ] `/workforce/health/ready` returns `db: up`, `redis: up`
- [ ] `/workforce/health/workers` returns `status: ok` with heartbeat < 30s
- [ ] `/workforce/health/metrics` returns `404` without token and `200` with `INTERNAL_METRICS_TOKEN`
- [ ] Vercel logs show structured `http request` lines with `requestId`/`route`/`status`/`durationMs` and no PII
- [ ] External uptime monitor configured for `/workforce/health/live` + `/workforce/health/ready`
- [ ] Provider PITR/automated backups confirmed enabled; first restore drill scheduled
- [ ] S3 lifecycle rule expiring `reports/` after 1 day confirmed; bucket remains private
- [ ] `vercel curl` automation-bypass secret revoked on `swift-workforce`
- [ ] Owner signs off RPO/RTO, retention table and draft load thresholds
- [ ] Load-smoke baselines recorded for website + HRMS

## 8. Pending Owner inputs

- RPO/RTO + retention approval (audit logs, employee documents, notifications).
- Draft load threshold sign-off; production load window approval.
- Post-launch dependency major upgrades schedule.
- Remaining statutory/policy inputs listed in `phase10-rollout.md` §6.
