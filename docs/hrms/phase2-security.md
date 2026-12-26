# Phase 2 — Authentication, SSO Bridge, RBAC & Security Design

## 1. Authentication & Single-Plugin SSO Design

### 1.1 Compatibility conflict (audited)

The existing admin (`apps/admin`) is a React+Vite SPA with a static menu (`Layout.tsx` `GROUPS`) and custom **HS256 JWT** auth (`apps/backend/src/lib/auth.ts`, `issuer: swift-instruments`, `audience: swift-admin`) in an HttpOnly `SameSite=Strict` cookie. It has **no OIDC provider, no client registry, no plugin architecture**, and only 2 roles. Converting it into an OIDC Identity Provider would require rewriting working public admin auth — unacceptable risk to the live website.

**Decision:** implement an **isolated, documented SSO bridge** now; keep an upgrade path to OIDC Authorization Code + PKCE if/when the admin auth is modernized.

### 1.2 Bridge flow (Phase 9)

```mermaid
sequenceDiagram
  actor A as Admin (browser)
  participant AS as CMS Admin SPA (/admin)
  participant CB as CMS Backend (bridge endpoint)
  participant HU as HRMS Web (workforce.*)
  participant HA as HRMS API
  participant DB as HRMS DB / Redis

  A->>AS: Login (existing CMS auth + optional MFA)
  A->>AS: Click single menu item "Swift Workforce"
  AS->>CB: POST /api/v1/admin/workforce/bridge (cookie auth, originGuard)
  CB->>CB: requireAuth + DB role check + rate limit + audit
  CB->>CB: Sign short-lived asymmetric bridge JWT (RS256/EdDSA)
  CB-->>AS: { redirectUrl: https://workforce.../auth/bridge?code=...&state=... }
  AS->>HU: Top-level navigation to redirectUrl
  HU->>HA: POST /api/v1/auth/bridge/exchange { code, state } (same-site cookie origin)
  HA->>HA: Verify JWKS signature, iss, aud, exp (<=60s), nbf, nonce, jti, redirect allow-list
  HA->>DB: Check jti replay cache (atomic SET NX), upsert sso_link by cmsAdminId
  HA->>HA: Resolve HRMS role from HRMS DB (never trust frontend/CMS role claim for authorization)
  HA-->>HU: Set HRMS HttpOnly session cookie + CSRF token; 302 to dashboard
  HU->>HA: All subsequent API calls with HRMS cookie + CSRF header
```

### 1.3 Bridge token specification

| Property | Requirement |
| --- | --- |
| Signing | Asymmetric RS256/EdDSA with **HRMS-dedicated keypair**; CMS signs with private key, HRMS verifies via pinned JWKS/public key. Never reuse CMS `JWT_SECRET`. Private key lives only in CMS backend env/secrets; **never in frontend**. |
| Lifetime | ≤ 60 seconds (`exp`), `nbf` allowed ≤ 5 s skew |
| Claims | `iss` (CMS origin), `aud` (`swift-workforce`), `sub` (CMS admin id), `email`, `jti` (UUIDv4), `nonce`, `purpose: "sso-bridge"`, `iat`, `exp` |
| Replay protection | One-time `jti` stored in Redis with TTL > `exp`; atomic `SET NX`; reuse rejected and audited |
| Redirect validation | Exact allow-list of HRMS origins/callback paths (env), no wildcards, no open redirects; `state` bound to browser session against CSRF |
| Authorization | CMS bridge endpoint requires `requireAuth`, active admin DB row, `originGuard`; only `super_admin` eligible for bridge initiation unless explicitly allow-listed; HRMS role derived server-side from `role_grants` table |
| Session | Independent HRMS session (HttpOnly, `Secure`, `SameSite=Lax` for cross-subdomain top-level bridge, `Max-Age` ≤ 8h idle / 12h absolute); CSRF double-submit or synchronizer token on all state-changing requests; session `jti` in DB for revocation |
| Logout / revocation | HRMS logout revokes HRMS session in DB + clears cookie; CMS logout revokes CMS cookie; revoked/deactivated employee sessions blocked on every request via DB check |
| Independent login | `/auth/login` with Argon2id + MFA for Owner/HR Admin + rate limiting; works even if CMS is offline |

### 1.4 Future OIDC path

Replace bridge exchange with OIDC Authorization Code + PKCE (`code_challenge` S256, `nonce`, `state`, JWKS rotation, `id_token`/`userinfo` validation). The single **Swift Workforce** menu item and HRMS role mapping remain unchanged.

## 2. Password, MFA & session policy (HRMS)

- **Argon2id** (memory-hard, tuned params documented in code; e.g. 64 MiB / 3 iterations / 2 parallelism, re-evaluated on target hardware) or bcrypt ≥ cost 12 only if Argon2id unavailable.
- Strong password policy: ≥ 12 chars, breach-list check (k-anonymity or local hash set), no reuse of last 5 passwords.
- **Mandatory MFA** (TOTP/WebAuthn) for `SUPER_ADMIN` and `HR_ADMIN`; optional for `MANAGER`/`EMPLOYEE`.
- Login rate limiting: Redis-backed per-IP **and** per-account (e.g. 5 failures / 15 min with exponential lockout), plus suspicious-login logging/alerts.
- Secure password reset: single-use, hashed, ≤ 15 min token sent via verified email; invalidates all active sessions; never enumerate accounts in response.
- No tokens in `localStorage`; HttpOnly cookies + CSRF protection; short access sessions with server-side revocation list; secure logout.

## 3. RBAC matrix (4 roles, server-side enforced)

Authorization is computed on the server from `role_grants` + resource scope (`employeeId`, `departmentId`, `teamId`). Frontend route hiding is UX only, never a security control.

| Resource / Action | SUPER_ADMIN / OWNER | HR_ADMIN | MANAGER | EMPLOYEE |
| --- | --- | --- | --- | --- |
| Employee profiles (all) | Full CRUD | Full CRUD | Read (assigned scope only) | Read own profile only |
| Salary structure / snapshots | Full | Prepare / view | **Deny** | Read own payslip only |
| Attendance view | All | All | Assigned team | Own only |
| Manual attendance / corrections | Approve | Create + approve | Request (approval by HR) | Request (approval by HR) |
| Shift / holiday config | Full | Configure | Read | Read |
| Tasks | Full | Full | Create/assign/review team | Create self, work own, submit |
| Leave requests | Full | Approve (HR stage) | Approve (team stage) | Apply / view own |
| Payroll generate / verify / HR approve | Full | Generate + verify + HR approve | **Deny** | **Deny** |
| **Final payroll approval + lock** | **Owner only** | **Deny** | **Deny** | **Deny** |
| Payslip download | All (audited) | Authorized (audited) | **Deny** | Own only (signed URL) |
| Reports / exports | All | HR/attendance/payroll exports | Team exports | Own attendance/tasks/leave |
| Role & permission changes | Full | **Deny** | **Deny** | **Deny** |
| Audit logs | Read (append-only) | Read (restricted) | **Deny** | **Deny** |
| System settings / statutory rules | Versioned updates (approval) | Read | **Deny** | **Deny** |

**IDOR / scope defense:** every query by `id` is constrained by an authorization predicate (e.g. `where: { id, ...(role === 'EMPLOYEE' ? { employeeId: actor.employeeId } : {}) }`); returning `404` for out-of-scope objects to avoid existence leaks. Managers cannot widen scope by manipulating `departmentId`/`employeeId` query parameters.

## 4. Cybersecurity threat model

| ID | Threat (OWASP / API risk) | Impact | Mitigation |
| --- | --- | --- | --- |
| T1 | SSO bridge token theft / replay / open redirect | Account takeover | 60s asymmetric token, `jti` single-use, nonce/state, strict redirect allow-list, HTTPS only |
| T2 | Broken access control / IDOR on employee or payslip IDs | Confidential HR data leak | Server-side RBAC + resource-level scope on every endpoint, deny-by-default, automated authZ tests |
| T3 | Privilege escalation (Employee/Manager → HR/Owner; HR bypasses Owner payroll approval) | Unauthorized payroll release | 4-role server enforcement, immutable approval state machine, DB constraints + locks |
| T4 | Biometric template exposure | Irreversible PII/biometric breach | Never store raw templates in HRMS; device retains templates; only punch events; isolated LAN/VPN |
| T5 | Credential stuffing / brute force | Account takeover | Argon2id, Redis per-IP+account limits, MFA for privileged roles, anomaly logging |
| T6 | SQL injection / XSS / mass assignment | Data corruption / session theft | Prisma parameterized queries, Zod strict schemas (`.strict()`), output encoding, CSP + sanitized rich text |
| T7 | CSRF on cookie auth | Forced state changes | SameSite=Lax + synchronizer/double-submit CSRF token + strict `Origin`/`Referer` check |
| T8 | Sensitive data in cache / CDN / logs / notifications | Privacy breach | `Cache-Control: private, no-store`, redaction middleware, notification previews without salary/PII |
| T9 | Unsafe file upload / private document traversal | Malware / document leak | MIME+magic-byte check, size limit, random S3 keys, private bucket, short-lived signed URLs |
| T10 | Audit log tampering / insider deletion | Loss of accountability | Append-only table, restricted DB role, hash-chain optional, no UPDATE/DELETE API |
| T11 | Multi-instance rate-limit bypass | Brute force at scale | Redis-backed shared counters (not in-memory like existing CMS) |
| T12 | Dependency / supply-chain / container vulnerabilities | RCE / data breach | `npm audit`, SAST (Semgrep/ESLint security), secret scanning (gitleaks), DAST (OWASP ZAP), image scan, patch SLA |
| T13 | Backup exposure / untested restore | Data loss or leak | Encrypted backups, private storage, monthly restore drill, documented RPO/RTO |
| T14 | HRMS outage / load affecting public website | Business/revenue impact | Fully separate deployment/DB/secrets, no sync coupling, baseline regression gate |

## 5. API & data security controls

- Zod input validation on every route; strict schemas; output validation on sensitive responses.
- Helmet-equivalent security headers: CSP (no unsafe-inline except nonce), HSTS, `X-Content-Type-Options`, `Referrer-Policy`, frame denial; CORS allow-list only (no `*` with credentials).
- Request size limits, `express-rate-limit` with Redis store, `Idempotency-Key` on sensitive writes.
- Errors: generic safe messages in prod, no stack traces, no DB errors, no file paths, no employee data in errors (existing CMS error handler pattern is a good base).
- Encryption: TLS 1.2+ everywhere; Postgres encryption at rest; field-level encryption for sensitive identifiers/docs metadata; separate restricted DB roles (`app_rw` no DDL, `audit_append`, `backup_read`).
- Data minimization: collect only needed employee fields; configurable retention & deletion/anonymization policy; soft-delete + history for employment changes.

## 6. Audit trail specification

Append-only `audit_logs`: `id`, `actor_user_id`, `actor_role`, `action`, `entity_type`, `entity_id`, `before_json` (redacted), `after_json` (redacted), `ip_address`, `user_agent`, `request_id`, `created_at` (UTC). Indexed on `(created_at, actor_user_id)`, `(entity_type, entity_id)`.

**Must-log events:** login/logout/failed login, MFA changes, SSO bridge exchange & failures, employee create/edit/deactivate, role/permission grants, attendance corrections, leave approvals/rejections, task changes/reviews, salary structure changes, payroll generate/verify/approve/lock/reverse, payslip access/downloads, exports, admin/settings changes. No passwords, tokens, or unnecessary PII in audit payloads.

## 7. Secure development gates (before each production release)

- [ ] SAST + secret scanning + dependency audit: zero critical/high unresolved
- [ ] Container image scan clean; infra firewall/private-network review
- [ ] DAST (OWASP ZAP) against staging
- [ ] AuthZ test suite: all 4 roles × all protected endpoints (IDOR, manager scope, HR cannot bypass Owner approval)
- [ ] SSO token tests: expiry, wrong issuer/audience, tampered signature, replay, bad redirect
- [ ] Upload tests: unsafe MIME/magic bytes, oversized files, signed URL expiry
- [ ] External pentest before first production release and after major security changes
