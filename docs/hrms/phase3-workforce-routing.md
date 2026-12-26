# Option A — Same-domain `/workforce` Routing (Independent HRMS)

Approved routing choice: `https://swiftinstruments.co.in/workforce` serves the **independent** Swift Workforce HRMS via a path rewrite to a **separate deployment**. This is *not* a merge into the website project.

## Topology

```
Browser (swiftinstruments.co.in)
  ├── /, /products, /admin, /api/*     → existing Vercel `swift` project (unchanged)
  └── /workforce/*                     → apps/web Next.js rewrite (HRMS_ORIGIN)
                                          → independent HRMS deployment (own Vercel project / container)
                                              ├── /workforce/*       → HRMS Next.js web (basePath '/workforce')
                                              └── /workforce/api/*   → HRMS Express API (own Postgres + Redis)
                                                                        └── BullMQ workers (separate process)
```

- **Separate deployment, DB, secrets, Redis, workers** — HRMS build/downtime cannot break the public site or `/admin`.
- **Zero coupling** — no HRMS dependency is added to the root `package.json`, no CMS DB credentials or tables are shared, no synchronous website ↔ HRMS calls.
- Website `vercel.json` Services config is **untouched**; only `apps/web/next.config.mjs` gains one conditional rewrite.

## Configuration

### Website project (`swift` Vercel project)
Set one environment variable (no secret, safe to expose):

| Variable | Value |
| --- | --- |
| `HRMS_ORIGIN` | Origin of the independent HRMS deployment, e.g. `https://<hrms-deployment>.vercel.app` (no trailing slash) |

Until `HRMS_ORIGIN` is set, the `/workforce` rewrite is inactive and the website behaves exactly as before.

### HRMS deployment
| Variable | Production value |
| --- | --- |
| `WEB_ORIGIN` | `https://swiftinstruments.co.in` |
| `API_ORIGIN` | `https://swiftinstruments.co.in/workforce` |
| `PUBLIC_BASE_URL` | `https://swiftinstruments.co.in/workforce` |
| `COOKIE_PATH` | `/workforce` |
| `BRIDGE_ALLOWED_ORIGINS` | `https://swiftinstruments.co.in` (add localhost dev origins only if needed) |
| `BRIDGE_REQUIRED_PATH_PREFIX` | `/workforce/` |
| `HRMS_ORIGIN` in website env | the HRMS deployment's own origin |

All HRMS secrets (`DATABASE_URL`, `FIELD_ENCRYPTION_KEY`, `BRIDGE_PUBLIC_KEY_PEM`, `INTERNAL_METRICS_TOKEN`, S3/SMTP) live **only** in the HRMS project.

## Security properties of Option A

1. **Cookie isolation:** session cookie `HttpOnly; Secure; SameSite=Lax; Path=/workforce`. The browser never sends HRMS cookies to `/`, `/products`, `/admin` or `/api/*`. CSRF double-submit cookie uses the same path and is checked against the DB hash on every write.
2. **Origin & CORS:** `corsPolicy` and `originGuard` allow `https://swiftinstruments.co.in`; other origins are rejected with 403.
3. **SSO bridge path lock:** `BRIDGE_REQUIRED_PATH_PREFIX=/workforce/` ensures a valid bridge token can only be exchanged for a `/workforce/...` destination, never an arbitrary path on the shared domain.
4. **CSP:** HRMS sets its own Helmet/Next CSP; `frame-ancestors 'none'`, `no-store` on `/api`, HSTS in production.
5. **Secrets never cross:** no HRMS token, password hash, salary, or employee data is written to the CMS DB, logs, or website bundles.

## Failure isolation

- If the HRMS deployment is down, `/workforce/*` returns a proxy error while `/`, `/products`, `/admin`, `/api/*` and `/uploads/*` continue normally.
- If the website deploys, HRMS sessions stay alive because cookies are scoped to `/workforce` and the HRMS deployment is independent.

## Deployment order (later phase, not executed now)

1. Provision HRMS private Postgres + Redis + secrets; run `prisma migrate deploy`.
2. Deploy HRMS API, web, workers as an independent deployment; verify `/workforce/health/ready`.
3. Set `HRMS_ORIGIN` on the website project; deploy website (`/workforce/*` becomes live).
4. Verify `https://swiftinstruments.co.in/workforce/login` and `/workforce/health/live` via the main domain.
5. Add the single "Swift Workforce" admin menu item pointing to `/workforce` (Phase 9).

## Local verification (without production deploy)

```bash
# Terminal 1 — HRMS API
cd hrms && npm run dev:api
# Terminal 2 — HRMS web (serves /workforce/*, proxies /workforce/api/* to :4100)
cd hrms && npm run dev:web
```

With `HRMS_ORIGIN=http://localhost:3000` on the website dev server, `http://localhost:3000/workforce/login` proxies to the local HRMS web.
