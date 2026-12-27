# Swift Workforce HRMS — Design & Implementation Docs

Independent HRMS for M/S Swift Instruments. The public website (`apps/web`), admin panel (`apps/admin`), and CMS API (`apps/backend`) remain untouched and independently deployable.

## Phase status

| Phase | Scope | Status |
| --- | --- | --- |
| 1 | Existing system audit | Complete (read-only; report delivered) |
| 2 | Architecture & security design | Complete — documents below |
| 3 | Independent foundation + `/workforce` path routing (Option A) | Complete (local verification; no HRMS prod deploy) |
| 4 | Foundation modules: auth hardening, Owner bootstrap, MFA gate, Organization + Employee CRUD, history, private S3 docs, Admin grants/audit | Complete (local Postgres/Redis verified; no HRMS prod deploy) |
| 5 | Attendance (IST policy, shifts/holidays, corrections) + isolated biometric adapter interface | Complete (local Postgres/Redis verified; no HRMS prod deploy) |
| 6 | Tasks (state machine, templates, reminders, overdue) + Leave (two-stage approval, balances, IST working-day count, attendance sync) | Complete (local Postgres/Redis verified; no HRMS prod deploy) |
| 7 | Payroll (versioned Owner-approved statutory rules, Decimal calculation in worker, pro-rata LOP, overtime/task incentives, advance recovery, approvals/lock/reversal, payslip authorization) | Complete (local Postgres/Redis verified; no HRMS prod deploy) |
| 8 | Reports (role-scoped CSV, private S3, ≤300s signed URLs, 10/hour) + Notifications (idempotent in-app/SMTP delivery, preferences, graceful email degradation) | Complete (local Postgres/Redis verified; no HRMS prod deploy) |
| 9 | Single gated "Swift Workforce" admin menu item + isolated asymmetric SSO bridge + HRMS callback page | Complete (local tests; bridge disabled by default, no HRMS prod deploy) |
| 10 | Independent HRMS prod rollout kit: separate `swift-workforce` Vercel project (Services `web`/`api` containers + `workers` Daemon, `bom1`), fixed container entrypoints, preflight script, ordered activation/rollback runbook | Deployment kit Complete + preview verified; production activation pending secrets set by owner |
| 11 | Post-launch hardening (monitoring, backups/retention, load baseline, policy inputs) | Pre-launch hardening complete (code + docs + tests); production verification pending go-live |
| 12 | Employee profile expansion (father's name, Aadhaar, PAN, address, qualification, blood group, photo) + encrypted/masked sensitive fields + private document storage (Vercel Blob preferred, S3 fallback) + Department/Designation UI | Implemented (code + additive migration + tests + build); production activation pending |

## Phase 2 documents

1. [`phase2-architecture.md`](./phase2-architecture.md) — system architecture diagram, module boundaries, workers, fault isolation, deployment plan, performance strategy.
2. [`phase2-security.md`](./phase2-security.md) — authentication & single-plugin SSO bridge, 4-role RBAC matrix, threat model, security controls, audit design, secure SDLC gates.
3. [`phase2-data-api.md`](./phase2-data-api.md) — PostgreSQL/Prisma data model, state machines, API specification, migration & backup strategy.

## Key design decisions (need explicit approval)

- **Independent HRMS stack:** separate repo/folder (`hrms/`), separate PostgreSQL database & credentials, separate deployment, separate workers. Zero writes to the CMS database; zero synchronous public-website ↔ HRMS calls.
- **Option A routing (approved):** HRMS is served at `swiftinstruments.co.in/workforce` through a conditional same-origin rewrite to the independent HRMS deployment; cookies are scoped to `Path=/workforce` and SSO callbacks locked to `/workforce/`. See [`phase3-workforce-routing.md`](./phase3-workforce-routing.md).
- **SSO bridge instead of native OIDC:** existing admin has custom HS256 JWT auth and a static sidebar with no plugin architecture. We will not rewrite public admin auth. A short-lived asymmetric-signed, single-use server-side bridge provides equivalent security guarantees now, with a documented path to OIDC Authorization Code + PKCE later.
- **Modular monolith + separate workers:** appropriate for 30–100 employees; no microservices sprawl.
- **ZKTeco adapter interface only in Phase 5 (implemented):** exact device model/firmware is still unconfirmed; default adapter is `none` (fail-closed), and no vendor protocol/SDK is assumed. A vendor adapter can be registered in the isolated worker once model/firmware/connectivity are confirmed.

## Phase 7 — operational notes

- **No statutory rates are hardcoded or guessed.** Payroll processing fails closed until an Owner creates versioned, effective-dated `StatutoryRule` configs (`RATE` or `SLAB`, wage ceiling, employee share, flat amount) via `POST /api/v1/statutory-rules`.
- HTTP `POST /api/v1/payroll/runs` only creates a `DRAFT` run and enqueues `payroll-process`; the worker computes `PayrollItem` rows in a transaction using Decimal paise rounding, finalized attendance, approved paid leave, overtime, completed-task incentives, and unrecovered `SalaryAdvance` rows (tracked by `recoveredInRunId`).
- Approval chain: `DRAFT → HR_VERIFIED → HR_APPROVED → OWNER_APPROVED → LOCKED`, or Owner-only `REVERSED` with a ≥10-character audited reason. Managers cannot read any salary data; Employees can read only their own payslips. Audit entries never contain monetary amounts.

## 30-employee startup profile

Code capacity remains sized for 100 employees; setup, defaults and 2026 statutory compliance guidance for the 30-employee startup are in [`startup-30-profile.md`](./startup-30-profile.md). No statutory rates are hardcoded.

## Phase 8 — operational notes

- `POST /api/v1/reports/exports` only queues a `report-generate` job (idempotent by `Idempotency-Key` and deterministic BullMQ job ID). The worker builds role-scoped CSV from read-only module views, writes to **private S3** (`AES256`, no public-read), and creates a **≤300s signed URL**. Export records expire after 24h; downloads are own-only and audited without salary amounts.
- Until private S3 is configured, export requests fail closed with `503`. Without SMTP, `notification-deliver` marks the email channel `UNAVAILABLE`/`FAILED` while in-app delivery still succeeds; business transactions are never rolled back.
- `DeliveryLog(eventId, channel)` uniqueness and `Notification.eventId` uniqueness make retries safe; notification previews are capped and reject salary/PII markers. CSV cells starting with `=`, `+`, `-`, `@`, TAB or CR are escaped against spreadsheet formula injection.

## Phase 9 — operational notes

- See [`phase9-sso-bridge.md`](./phase9-sso-bridge.md) for the exact token contract and activation env vars. The bridge stays disabled (`HRMS_BRIDGE_ENABLED` unset) until the independent HRMS deployment is live, so production never shows a dead menu item.
- CMS admin gains **one** `Swift Workforce` item (super_admin only), gated by `GET /api/v1/admin/workforce/bridge/status`. `POST /api/v1/admin/workforce/bridge` signs a 45s RS256 token with a dedicated keypair and redirects to `/workforce/auth/bridge`; HRMS validates, claims single-use `jti`, and issues its own `Path=/workforce` session.
- HRMS `/auth/bridge` uses a StrictMode-safe single-attempt guard and clears `code`/`state` from browser history after exchange.

## Phase 10 — operational notes

- See [`phase10-rollout.md`](./phase10-rollout.md) for the exact ordered runbook (keypair/secrets generation → migrations → `owner:bootstrap` → HRMS prod deploy → health gates → `sso_link` → CMS bridge + `HRMS_ORIGIN` activation → end-to-end checks → instant rollback switches).
- Separate Vercel project `swift-workforce` (`prj_WKo72hkIH2oOGzjiYZQXpvMPxCJL`) uses Vercel Services (Beta): `web` (`Dockerfile.web`, Next.js standalone `web/server.cjs`) and `api` (`Dockerfile.api`, `dist/api/src/api/server.js`), plus a production-only Vercel Daemon (Beta) `workers` (`Dockerfile.workers`, `dist/workers/src/workers/index.js`, 1 × `2Gi` in `bom1`).
- Preview proof: `/workforce/login` serves HRMS HTML with `/workforce/_next/static/...`; `/workforce/health/live` is routed to the `api` service as `/health/live` and fails closed without production secrets (expected guard). Run `cd hrms && node scripts/preflight.mjs` before every rollout.
- Production activation is intentionally **not** performed until the owner sets the HRMS secrets in the separate Vercel project; website `swift` remains unchanged (`HRMS_ORIGIN` unset).

## Phase 11 — operational notes

- See [`phase11-hardening.md`](./phase11-hardening.md) for the pre-launch audit table, monitoring/alerting matrix, backup/restore & retention runbook (draft RPO ≤15 min / RTO ≤4h — Owner sign-off pending), dependency triage (`npm audit --omit=dev`: 6 high / 4 moderate, fixes are breaking majors deferred to post-launch), load-smoke plan/thresholds, and post-activation checklist.
- API now emits one structured Pino `http request` line per request with sanitized `x-request-id`, method, route pattern, status and duration; query strings, bodies, cookies and tokens are never logged.
- Production boots fail closed if `FIELD_ENCRYPTION_KEY` is not strict 32-byte base64 (44-char padded); workers register an `error` listener so transient Redis errors cannot crash the daemon.
- `hrms/scripts/load-smoke.mjs` is a zero-dependency, GET-only load smoke (localhost-only unless `--allow-remote`, remote requires HTTPS, token via env never printed).
- **Do not rely on the `backup-schedule` queue:** its handler is log-only. Use provider-managed PITR/backups and the monthly restore drill until a real backup job exists.

## Phase 12 — operational notes

- See [`phase12-employee-documents.md`](./phase12-employee-documents.md) for the full scope, API summary, security controls, storage provider selection and pending items.
- Sensitive fields (`fatherNameEnc`, `aadhaarEnc`, `panEnc`, `addressEnc`) are AES-256-GCM encrypted with `FIELD_ENCRYPTION_KEY`; Aadhaar/PAN duplicates are detected by keyed HMAC. Responses stay masked (`XXXX XXXX 1234` / `XXXXXX1234` / `••••••`); full reveal is HR/Owner + MFA + audited (`employee_sensitive_revealed`, fields only).
- Private employee documents use a **separate** Vercel Blob store (`swift-workforce-docs`) by default with S3 fallback (`DOCUMENT_STORAGE_PROVIDER` optional). Keys are bound to `employees/<employeeId>/<uuid>.<ext>`; uploads verified (pathname, size, MIME); downloads use signed URLs capped at 300s.
- HR_ADMIN/SUPER_ADMIN (MFA) manage departments and designations on `/workforce/admin`; no production seed was applied. `/workforce/employees` has full onboarding, profile/detail, reveal, edit, photo/document upload/delete and history UI.
- Additive migration: `20261227120000_phase12_employee_profile_documents`.

## Phase 2 — 7-point report

1. **Implemented:** Phase 2 design documents only (architecture, module boundaries, SSO/security, threat model, data model, API spec, performance & deployment plans). No application code, no DB changes, no deploy.
2. **Why this approach:** Full isolation protects the live `swiftinstruments.co.in` website; a modular monolith with separate workers keeps operations simple while satisfying performance and fault-isolation requirements; an isolated SSO bridge avoids risky changes to the working CMS auth.
3. **Files changed:** `docs/hrms/README.md`, `docs/hrms/phase2-architecture.md`, `docs/hrms/phase2-security.md`, `docs/hrms/phase2-data-api.md` (additive documentation only).
4. **Security considerations:** Argon2id, MFA for privileged roles, 4-role server-side RBAC + resource-level authorization, asymmetric short-lived single-use SSO bridge tokens, private document storage, append-only audit, no biometric templates in HRMS, no secrets in frontend.
5. **Performance considerations:** Independent infra, no shared CPU/DB with website, paginated indexed queries, no N+1, heavy jobs in BullMQ workers, documented p50/p95/p99 baseline and regression gates.
6. **Tests performed:** Phase 2 is design-only; security/load/failure tests are specified in the documents and scheduled for Phase 3–10. Phase 1 read-only inspection remains the evidence base.
7. **Remaining risks & dependencies:** ZKTeco model/firmware/connectivity, hosting & budget approval, email/SMS provider, exact shift/holiday/leave policy, statutory payroll rules, retention policy, brand palette confirmation, and approval to start Phase 3.
