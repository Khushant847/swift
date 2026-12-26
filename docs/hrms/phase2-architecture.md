# Phase 2 — HRMS Architecture, Deployment & Performance

## 1. System architecture

```mermaid
flowchart TB
  subgraph Existing["Existing Swift Instruments (unchanged / Vercel project 'swift')"]
    direction LR
    Browser["Admin Browser"] --> AdminSPA["apps/admin (React+Vite SPA at /admin)"]
    AdminSPA -->|"1. Click 'Swift Workforce'"| BridgeEP["CMS Backend /api/v1/admin/workforce/bridge (short-lived signed token)"]
    Public["Public Visitors"] --> Web["apps/web (Next.js SSR)"]
    Web --> CMSAPI["apps/backend (Express CMS API)"]
    CMSAPI --> CMSDB[("CMS PostgreSQL + Prisma")]
    CMSAPI --> Media[("Vercel Blob / S3 public media")]
  end

  subgraph HRMS["Independent Swift Workforce HRMS (separate project / host / secrets)"]
    direction LR
    HRUI["HRMS Web (Next.js + TS)"] -->|"HTTPS, HttpOnly cookie"| HRAPI["HRMS API (Node + TS modular monolith)"]
    HRAPI --> HRDB[("HRMS PostgreSQL (private)")]
    HRAPI --> Redis[("Redis (private): cache + BullMQ")]
    HRAPI --> PrivS3[("Private S3-compatible docs")]
    Workers["Separate Workers (Docker)"] --> Redis
    Workers --> HRDB
    Workers --> PrivS3
    DeviceWorker["ZKTeco Sync Worker (company LAN/VPN)"] -->|"isolated adapter"| ZK["ZKTeco Biometric Device"]
    DeviceWorker --> Redis
    DeviceWorker --> HRDB
    NotifWorker["Notification Worker"] --> SMTP["SMTP / Email Provider"]
    ReportWorker["Report Worker"] --> PrivS3
  end

  BridgeEP -->|"2. Top-level redirect + signed 60s token"| HRUI
  HRAPI -.->|"Verify token signature/JWKS, iss/aud/exp/nonce/jti"| BridgeEP
  HRAPI -.->|"NO synchronous public website calls, NO CMS DB access"| CMSDB
```

**Hard boundaries**
- Existing site and HRMS have separate deployments, databases, credentials, secrets, and domains.
- No synchronous calls from `apps/web` to HRMS, and no HRMS dependency on CMS runtime.
- CMS admin's only HRMS-related code: one sidebar entry and one bridge endpoint (Phase 9).
- HRMS never stores biometric templates; only punch events/timestamps from the device.

## 2. Module boundaries & ownership

Modular monolith: one API codebase with enforced module directories, interface-only cross-module calls, and **table ownership** (only owning module writes its tables; cross-module reads via read-only services/events).

| # | Module | Owns (tables) | Exposes | May read |
| --- | --- | --- | --- | --- |
| 1 | Auth & RBAC | `users`, `sessions`, `sso_links`, `mfa_secrets`, `role_grants`, `login_attempts` | `authenticate`, `authorize`, `getActor` | Audit |
| 2 | Employee | `employees`, `employee_history`, `departments`, `designations`, `documents` | `getEmployee`, `getReportingLine` | Auth, Attendance |
| 3 | Attendance | `shifts`, `holidays`, `attendance_raw_events`, `attendance_days`, `attendance_corrections` | `getAttendanceSummary` | Employee, Config |
| 4 | Biometric Adapter | `device_connections`, `device_sync_runs`, `employee_device_maps` | normalized punch events (outbox) | Employee |
| 5 | Tasks | `task_templates`, `tasks`, `task_assignments`, `task_comments`, `task_attachments`, `task_reviews` | `getTaskMetrics` | Employee, Auth |
| 6 | Leave | `leave_types`, `leave_balances`, `leave_requests`, `leave_approvals` | `getApprovedLeaveDays` | Employee, Attendance |
| 7 | Payroll | `salary_structures`, `salary_snapshots`, `payroll_runs`, `payroll_items`, `statutory_rules`, `salary_advances` | `getPayslip` | Employee, Attendance, Leave, Tasks (incentives) |
| 8 | Notifications | `notifications`, `notification_preferences`, `delivery_logs` | `enqueueNotification` | Auth (contact info) |
| 9 | Reports | `report_jobs`, `report_exports` | `requestExport` | Read-only views of owned modules |
| 10 | Audit & Admin | `audit_logs`, `system_settings`, `idempotency_keys` | `recordAudit`, `getSettings` | All (read-only append) |

**Cross-module rules:** no module writes another module's tables; transactional outbox emits domain events (`employee.onboarded`, `attendance.finalized`, `leave.approved`, `payroll.locked`) consumed asynchronously.

## 3. Background workers & queues (BullMQ + Redis)

| Queue / job | Schedule / trigger | Idempotency & failure policy |
| --- | --- | --- |
| `biometric-sync` | polling or device push, every 1–5 min | unique `(deviceId, punchHash)`; retry 5× backoff; device outage does not affect login |
| `attendance-finalize` | daily 00:30 IST (Asia/Kolkata) | unique `(employeeId, date)`; recompute late/half-day/OT/missing punch |
| `missing-punch-detect` | daily 19:00 IST | unique `(employeeId, date)`; notifies employee + HR |
| `recurring-task-generate` | daily 00:15 IST | unique `(templateId, scheduledDate)`; no duplicate tasks |
| `task-reminders` / `overdue-detect` | hourly / daily 10:00 IST | unique `(taskId, reminderType, date)` |
| `payroll-process` | HR trigger | unique `(payrollRunId, employeeId)`; transactional; failure locks nothing |
| `report-generate` | user request / weekly schedule | job id → private S3 file + short-lived signed URL |
| `notification-deliver` | outbox consumer | unique `(eventId, channel)`; provider failure never rolls back business tx |
| `backup-schedule` | daily encrypted DB dump | verified restore test monthly |

Workers are separate Docker processes with independent health checks, memory limits, and restart policies. Dead-letter queue after max retries; alerts on backlog growth.

## 4. Fault isolation & reliability

- Timeouts on every external call (device, SMTP, S3); circuit breaker on failing device/email provider.
- Retry with exponential backoff + jitter for transient errors only; permanent errors (validation, forbidden, unknown employee mapping) go straight to DLQ.
- Idempotency key `Idempotency-Key` header on sensitive POST/PUT (payroll, approvals, attendance corrections, leave).
- Transactions for atomic operations (payroll run, leave approval + balance decrement, attendance correction + audit).
- Status endpoints: `/health/live`, `/health/ready` (DB + Redis), `/health/workers` (queue depths, DLQ, last heartbeat).
- Graceful degradation: device offline → manual attendance with approval; email down → in-app notification only; report failure → attendance/payroll unaffected.

## 5. Performance strategy

**Targets (engineering targets under documented representative load test, not hosting guarantees):**
- Authenticated API reads p95 < 300 ms; writes p95 < 500 ms (excluding external device ops); common dashboard p95 < 1 s.
- Initial visible content on common pages < 2 s on representative network/device.
- No unbounded queries; no long payroll/report/biometric work in request-response cycle.

**Implementation rules**
- Postgres indexes on all filter/join keys; `EXPLAIN ANALYZE` on top 20 queries before Phase 10.
- Cursor/offset pagination default 25, max 100; sparse field sets (never return password hashes, full salary structures to unauthorized roles).
- Prisma `select` everywhere, batched `include`/DataLoader-style batching to avoid N+1; connection pool sized separately from CMS.
- Redis cache only for authorization-neutral, frequently-read config (shifts, holiday calendar, leave types) with explicit invalidation; **never cache employee/payslip responses in shared or public caches**; `Cache-Control: private, no-store` on sensitive endpoints.
- Frontend: Next.js App Router code splitting, lazy-loaded heavy tables/charts, debounced search (250 ms), minimal dependencies, mobile-first responsive CSS without heavy animation.
- Vercel/CDN caching for HRMS static assets only; all API responses private/no-store.

**Baseline & regression gates**
1. Before integration: record public website baseline (p50/p95/p99, error rate, CPU, memory, DB connections) over a 30-min representative load run.
2. During HRMS load (concurrent logins, dashboard reads, biometric sync, payroll/report jobs): re-run the exact website load.
3. Gate: no statistically meaningful regression in public website p95/error rate; HRMS p95 targets met; queue backlog drains within documented SLA.

## 6. Deployment & infrastructure plan

| Area | Design |
| --- | --- |
| Public website | Existing Vercel project `swift` untouched; no new dependencies or shared DB with HRMS |
| HRMS web | Separate Vercel project (or separate host), served at `swiftinstruments.co.in/workforce` via the website's conditional path rewrite (`HRMS_ORIGIN`), HTTPS; `basePath: '/workforce'` |
| HRMS API + workers | Docker images on a private VM/managed container host (India region preferred), Nginx/reverse proxy, TLS, firewall allowing only HTTPS + private DB/Redis + device LAN port |
| Database | Managed PostgreSQL, private network only, encrypted at rest, restricted app role (no DDL in prod), separate backup role |
| Redis | Private, auth + TLS, no public exposure |
| Storage | Private S3-compatible bucket (R2/S3), server-side encryption, short-lived signed download URLs (≤5 min), no public bucket policy |
| Secrets | Managed secret store/env per environment; separate keys for HRMS and CMS; rotation runbook; no secrets in repo/frontend |
| Monitoring | Centralized logs (PII/token redaction), metrics (API latency, DB pool, queue depth, CPU/mem), error alerts, uptime checks, daily health-check alerts |
| Kubernetes | **Not used** — not justified for 30–100 employees |

**Environments:** `dev` (local Docker Compose), `staging` (full stack, masked/synthetic test data only), `production` (real data after Phase 10 gates). No direct prod deploys during development.

## 7. UI / UX direction

Prompt brand palette: Navy `#0B2D4D`, Medical Blue `#1976D2`, White, Light Blue `#EAF4FB`. Note: current `apps/admin/tailwind.config.js` uses a slightly different blue scale (`brand` 50–950); HRMS will follow the prompt palette as primary tokens, with a shared typography/spacing language so it feels like the same company. Confirm exact preference before Phase 3.

Role-specific dashboards: Owner/Super Admin (approvals, payroll lock, audit, system health), HR Admin (employees, attendance exceptions, leave, payroll prep), Manager (team attendance/tasks/leave approvals, no salary), Employee (own attendance, tasks, leave, own payslip only).
