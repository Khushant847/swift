# Phase 10 — Independent HRMS Production Rollout Runbook

Topology (approved Option A, **separate Vercel project**):

```
Browser (swiftinstruments.co.in)
  ├── /, /products, /admin, /api/*   → Vercel project `swift` (UNCHANGED)
  └── /workforce/*                   → `apps/web` rewrite gated by HRMS_ORIGIN
                                        → Vercel project `swift-workforce` (bom1)
                                            ├── /workforce/*       → `web` container (Next.js, basePath '/workforce')
                                            ├── /workforce/api/*   → `api` container (Express, own Postgres + Redis)
                                            ├── /workforce/health/*→ `api` container
                                            └── workers            → Daemon (BullMQ, production-only)
```

Vercel **Services** and **Daemons** are in Beta. Daemons run in production only (not previews) and cannot receive inbound traffic. On Hobby, daemon instances are limited to 1–2 GiB; this config uses 1 × `2Gi` in `bom1`.

## 1. One-time local keypair + secret generation (NEVER paste into chat)

```bash
# RS256 dedicated CMS → HRMS SSO bridge keypair
node apps/backend/scripts/generate-bridge-keypair.mjs
# 32-byte base64 AES-256-GCM field encryption key
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
# 32-byte base64 internal metrics token
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Store all values directly in the respective Vercel project settings / secret store. Never reuse the CMS `JWT_SECRET`, never commit, never share the CMS bridge private key.

## 2. Set secrets in `swift-workforce` (separate Vercel project `prj_WKo72hkIH2oOGzjiYZQXpvMPxCJL`)

| Variable | Scope | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Production | Private managed Postgres, **not** 127.0.0.1/localhost (prod guard rejects loopback) |
| `REDIS_URL` | Production | Private managed Redis (BullMQ + rate limit + single-use `jti`) |
| `FIELD_ENCRYPTION_KEY` | Production | 32-byte base64, AES-256-GCM |
| `INTERNAL_METRICS_TOKEN` | Production | Random secret for `/metrics` scrape auth |
| `BRIDGE_PUBLIC_KEY_PEM` | Production | Matching SPKI public key from step 1 (non-secret) |
| `BRIDGE_ISSUER` | Production | Must equal CMS `HRMS_BRIDGE_ISSUER`, e.g. `https://swiftinstruments.co.in` |
| `BRIDGE_AUDIENCE` | Production | `swift-workforce` |
| `BRIDGE_ALLOWED_ORIGINS` | Production | `https://swiftinstruments.co.in` |
| `BRIDGE_REQUIRED_PATH_PREFIX` | Production | `/workforce/` |
| `WEB_ORIGIN` | Production | `https://swiftinstruments.co.in` |
| `API_ORIGIN` | Production | `https://swiftinstruments.co.in/workforce` |
| `PUBLIC_BASE_URL` | Production | `https://swiftinstruments.co.in/workforce` |
| `COOKIE_PATH` | Production | `/workforce` |
| `TRUST_PROXY` | Production | `1` |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Production | Private S3 bucket (`AES256`), signed URLs ≤300s |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Production | Optional; email failure degrades to in-app only |
| `HRMS_BOOTSTRAP_EMAIL`, `HRMS_BOOTSTRAP_PASSWORD` | one-time CLI only | Owner bootstrap; unset after running (never in web/api runtime env) |

`hrms/src/shared/config.ts` **fails closed** in `NODE_ENV=production` if `FIELD_ENCRYPTION_KEY`, `BRIDGE_PUBLIC_KEY_PEM`, `INTERNAL_METRICS_TOKEN` are missing or `DATABASE_URL` points to loopback. This was verified live on a preview build where the API container logged the exact refusal.

## 3. Ordered activation (do NOT reorder)

1. **Preflight (no secrets printed):**
   ```bash
   cd hrms && node scripts/preflight.mjs
   ```
2. **Apply HRMS DB migrations** against the private managed Postgres (from a trusted machine/network with DB access):
   ```bash
   cd hrms && DATABASE_URL='<private-postgres-url>' npm run db:deploy
   ```
3. **Provision HRMS Owner (SUPER_ADMIN)** once (credentials from env only, never argv):
   ```bash
   cd hrms && DATABASE_URL='<private-postgres-url>' \
     HRMS_BOOTSTRAP_EMAIL='<owner-email>' HRMS_BOOTSTRAP_PASSWORD='<strong-password>' \
     npm run owner:bootstrap
   ```
   Complete Owner MFA enrollment immediately after first login.
4. **Deploy HRMS to production** (separate project only):
   ```bash
   cd hrms && vercel deploy --prod --yes --project swift-workforce --scope khushant847
   ```
5. **Verify HRMS before touching the website:**
   ```bash
   # Web renders under /workforce with basePath assets
   vercel curl "https://swift-workforce-b1tu2fxj4-khushant847.vercel.app/workforce/login" --scope khushant847
   # OR on the real domain once aliased / routed:
   curl -sS https://swiftinstruments.co.in/workforce/login | grep -o '/workforce/_next/static'
   curl -sS https://swiftinstruments.co.in/workforce/health/live
   curl -sS https://swiftinstruments.co.in/workforce/health/ready   # {"status":"ok","db":"up","redis":"up"}
   curl -sS https://swiftinstruments.co.in/workforce/health/workers # BullMQ queues + heartbeat
   ```
   `health/workers` proves the production-only Daemon is running.
6. **Create `sso_link`** (CMS super admin id → active HRMS user id) plus `role_grants` in HRMS DB. Privileged HRMS roles still require HRMS MFA.
7. **Activate CMS bridge + `/workforce` routing** on project `swift` (`prj_x6EHXH2xiZkR6E48JMPcLqAQIJXs`) — **only after step 5 passes**:
   | Variable | Project | Value |
   | --- | --- | --- |
   | `HRMS_ORIGIN` | `swift` | HRMS deployment origin (e.g. `https://swift-workforce-...vercel.app` or HRMS custom domain) |
   | `HRMS_BRIDGE_ENABLED` | `swift` | `1` |
   | `HRMS_BRIDGE_PRIVATE_KEY_PEM` | `swift` | Secret RS256 private key from step 1 |
   | `HRMS_BRIDGE_ISSUER` | `swift` | Same as HRMS `BRIDGE_ISSUER` |
   | `PUBLIC_BASE_URL` | `swift` | `https://swiftinstruments.co.in` (already set — verify) |
   Then production deploy `swift`:
   ```bash
   vercel deploy --prod --yes --scope khushant847
   ```
8. **End-to-end verification:**
   - `GET /api/health` → `200`, `db:up`, `productImages.ok:true`
   - `/admin` → single `Swift Workforce` item for super_admin only
   - click item → `/workforce/auth/bridge?code=...&state=...` → `/workforce/dashboard` with `Path=/workforce` session cookie
   - replay same `code` → rejected (single-use `jti`)
   - `/`, `/products`, `/admin`, `/api/v1/products` → all `200`, unchanged

## 4. Instant rollback (no code revert needed)

| Switch | Effect |
| --- | --- |
| Unset `HRMS_BRIDGE_ENABLED` on `swift` + redeploy `swift` | Single menu item disappears; `POST /admin/workforce/bridge` returns `503`; no dead link |
| Unset `HRMS_ORIGIN` on `swift` + redeploy `swift` | `/workforce/*` rewrite deactivates; website behaves exactly as before Phase 10 |
| `vercel rollback` on `swift-workforce` | Rolls back HRMS deployment; website remains live |
| Set `instances: { "bom1": 0 }` for `daemons.workers` | Stops background workers without touching web/api |

All rollback steps are independent: HRMS downtime cannot take down the public website.

## 5. Evidence captured before production secrets exist

- Preview `dpl_7GixVExMvQnTEnWWvoGvM5PtZBF6` READY (`bom1`, Services + Daemons config accepted by Vercel).
- `/workforce/login` → full HRMS login HTML with `/workforce/_next/static/...` asset paths (Next.js `basePath` + container web service verified).
- `/workforce/health/live` → routed by top-level rewrite into `api` service as `/health/live`; container boots and **fails closed** with `Refusing to start production HRMS without: FIELD_ENCRYPTION_KEY, BRIDGE_PUBLIC_KEY_PEM, INTERNAL_METRICS_TOKEN, DATABASE_URL (must point to private production Postgres)` — proves entrypoint fix and production secret guard.
- Earlier failed previews isolated and fixed three real packaging bugs: `Dockerfile.web` standalone path (`/app/web/.next/standalone`), CommonJS `server.js` under ESM root (`server.cjs`), and Docker CMD compiled paths (`dist/api/src/api/server.js`, `dist/workers/src/workers/index.js`).

## 6. Still-pending business inputs (do not hardcode statutory rates)

- Haryana PT slab; PF/ESI applicability & registered status; CA-approved versioned `StatutoryRule.configJson` with effective dates.
- Exact shift timings / weekly off / holiday list / leave policy.
- Email/SMS provider, brand palette, ZKTeco exact model/firmware/connectivity, backup/retention policy.
