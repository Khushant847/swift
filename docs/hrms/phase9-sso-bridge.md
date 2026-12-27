# Phase 9 — Single Admin Menu Item & Isolated SSO Bridge

This phase adds **one** lightweight `Swift Workforce` entry to the CMS admin sidebar and the isolated server-side SSO bridge that hands an authenticated CMS super admin to the independent HRMS. No public website routes, CMS auth, or CMS DB schema are changed.

## 1. Flow (matches `phase2-security.md` §1.2)

1. Super admin signs in to `/admin` using the **existing** CMS HS256 HttpOnly cookie auth + MFA.
2. Sidebar calls `GET /api/v1/admin/workforce/bridge/status`. The single `Swift Workforce` item renders only when `enabled === true` **and** `admin.role === 'super_admin'`.
3. On click, `POST /api/v1/admin/workforce/bridge` (cookie auth, `originGuard`, `super_admin` role, 10/15 min rate limit) signs a **45s RS256** token with a HRMS-dedicated private key and sets a short-lived `HttpOnly; SameSite=Strict` state cookie.
4. SPA performs a top-level navigation to `${PUBLIC_BASE_URL}/workforce/auth/bridge?code=...&state=...`.
5. HRMS web `/auth/bridge` calls `POST /workforce/api/v1/auth/bridge/exchange` with `{ code, state }` (no session or CSRF cookie exists yet).
6. HRMS verifies signature (pinned public key), `iss`/`aud`, `exp - iat <= 60`, `purpose: sso-bridge`, `nonce === state`, `redirect_uri` allow-list + `/workforce/` path prefix, claims single-use `jti` in Redis, and resolves the HRMS user/role from `sso_link` + `role_grants` (never from CMS role claims). Privileged HRMS roles require HRMS MFA.
7. HRMS sets its own `Path=/workforce` HttpOnly session + CSRF cookies and redirects to `/workforce/dashboard`.

## 2. Token contract

| Field | Value |
| --- | --- |
| Algorithm | `RS256` (dedicated keypair, **never** `JWT_SECRET`) |
| `iss` | CMS backend `HRMS_BRIDGE_ISSUER` (defaults to `PUBLIC_BASE_URL`); must equal HRMS `BRIDGE_ISSUER` |
| `aud` | `swift-workforce` |
| `sub` / `email` | CMS admin id / email |
| `purpose` | `sso-bridge` |
| `nonce` | 32-char random `state`, bound to browser state cookie and echoed as `?state=` |
| `jti` | random UUIDv4, single-use in HRMS Redis (TTL 300s) |
| `redirect_uri` | exactly `${PUBLIC_BASE_URL}/workforce/auth/bridge` |
| `iat` / `exp` | 45s lifetime (HRMS max 60s) |

No token, state value, or key material is ever written to audit logs, frontend storage, or the CMS database.

## 3. Configuration (Phase 10 activation only — do NOT set until HRMS is live)

Generate a dedicated keypair **locally** (do not paste the private key into chat or commit it):

```bash
node apps/backend/scripts/generate-bridge-keypair.mjs
```

Set these values directly in the respective Vercel projects:

| Project | Variable | Notes |
| --- | --- | --- |
| CMS `swift` (backend) | `HRMS_BRIDGE_ENABLED=1` | Off by default; keeps menu item hidden until HRMS is live |
| CMS `swift` (backend) | `HRMS_BRIDGE_PRIVATE_KEY_PEM` | **Secret**, RS256 PKCS#8 PEM (one-line `\n` escapes accepted) |
| CMS `swift` (backend) | `HRMS_BRIDGE_ISSUER` | e.g. `https://swiftinstruments.co.in` (must match HRMS `BRIDGE_ISSUER`) |
| HRMS (separate project) | `BRIDGE_PUBLIC_KEY_PEM` | Matching SPKI public key (non-secret) |
| HRMS (separate project) | `BRIDGE_ISSUER` | Same value as CMS `HRMS_BRIDGE_ISSUER` |
| HRMS (separate project) | `BRIDGE_AUDIENCE` | `swift-workforce` |
| HRMS (separate project) | `BRIDGE_ALLOWED_ORIGINS` | `https://swiftinstruments.co.in` |
| HRMS (separate project) | `BRIDGE_REQUIRED_PATH_PREFIX` | `/workforce/` |
| HRMS (separate project) | `sso_link` row | Links `cmsAdminId` → active HRMS user with `role_grants` |

`PUBLIC_BASE_URL` on the CMS backend must be `https://swiftinstruments.co.in` so the callback stays same-origin under Option A.

## 4. Failure isolation

- With `HRMS_BRIDGE_ENABLED` unset (current live state), `GET /admin/workforce/bridge/status` returns `{ enabled: false }`, `POST /admin/workforce/bridge` returns `503`, and the admin sidebar shows **zero** new items — no dead `/workforce` link.
- The bridge is a one-way handoff: no synchronous website ← HRMS calls, no shared DB, no shared secrets.

## 5. Verification performed locally

- `npm run test -w @swift/backend` — RS256 signature, HRMS claim contract, ≤60s expiry, strict origin matching, unique `jti`/`state`, and rejection of invalid key/lifetime/origin.
- `node --test apps/admin/tests/layout.test.mjs` — exactly one `Swift Workforce` menu item, `super_admin` + server capability gating, no frontend token storage.
- `npm run typecheck` and `npm run build` for root workspaces; `hrms` unit + real Postgres/Redis integration tests and builds.
