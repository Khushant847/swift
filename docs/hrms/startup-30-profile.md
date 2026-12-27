# Swift Workforce — 30-Employee Startup Profile (Phase 8)

This profile tailors **setup, defaults and compliance guidance** for M/S Swift Instruments' 30-person startup. **The HRMS code itself remains sized for up to 100 employees** (single modular monolith, single worker process, 10 BullMQ queues at concurrency 1–2, `take: 100`/`500` bounded queries, Postgres connection pool 10). Nothing was downsized or rewritten for 30 employees.

## 1. Capacity & sizing (unchanged)

| Dimension | Existing 100-employee design | Practical use at 30 employees |
| --- | --- | --- |
| App + workers | 1 API process + 1 worker process, 10 queues | Same; plenty of headroom |
| DB pool | `connection_limit=10` | Same; ~3 active connections typical |
| Report CSV rows | 500 rows/export, 5 MiB object cap | 30 employees × 31 days ≈ 930 attendance rows → use date-filtered/weekly exports or raise cap only if needed |
| Export rate limit | 10/hour per user | Same; ample for 30 people |
| Signed download URL | 300 seconds (5 min), export record 24h | Same |

## 2. 2026 statutory checklist (informational — no rates hardcoded)

The HRMS **fails closed** until the Owner creates versioned, effective-dated `StatutoryRule` rows via `POST /api/v1/statutory-rules`. Verify every rate and applicability with your Chartered Accountant and the exact operating state before entering values.

| Item | 30-employee startup relevance (2026) | Source |
| --- | --- | --- |
| **EPF / Provident Fund** | Mandatory for establishments with **20+ employees**. Statutory wage ceiling raised from ₹15,000 to **₹25,000/month effective 17 Sep 2026** (S.O. 5109(E)); employee share 12% on ceiling-capped wages (employer share separate, typically 12%, plus EPF administrative charges). | [PIB](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2314111&lang=1&reg=3), [EPFO FAQs](https://pmvbry-cdn.epfindia.gov.in/wp-content/uploads/2026/09/EPFO_Wage_Ceiling_FAQs.pdf) |
| **ESI** | Generally **10+ employees**; **20+ in Maharashtra/Chandigarh** for shops/establishments. Wage ceiling **₹21,000/month** (₹25,000 for persons with disability); employee **0.75%**, employer **3.25%** on gross wages. | [PIB](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2149347&reg=48&lang=2), [ESI rates FY 2026-27](https://indianhrm.com/payroll-compliance-updates/esi-ceiling-holds-21000) |
| **Professional Tax (PT)** | State-specific. Constitutional ceiling **₹2,500/year** (generally max ₹200/month); Karnataka ₹200/month (₹300 in February) for wages ≥₹25,000 from 1 Apr 2025. Confirm your state's slab and registration threshold. | [Karnataka PT 2026](https://indianhrm.com/guides/professional-tax-karnataka), [State-wise PT](https://www.zoho.com/in/payroll/academy/taxes-and-compliance/professional-tax-rules.html) |
| **TDS u/s 192** | Deduct based on the employee's chosen tax regime and annual declaration / Form 16; regime-dependent, so **do not hardcode** — maintain as versioned rule plus manual declaration review. | Income-tax Act, 1961 |
| **POSH Internal Committee** | Mandatory at **10+ employees**: written order constituting an Internal Committee (woman Presiding Officer, ≥2 employees, 1 external member, ≥50% women), policy + awareness. | [POSH Act 2013, s.4](https://ireniclegal.com/insights/posh-act-applicability) |
| **Shops & Establishments / Labour registrations** | State-specific registration, wage register, leave records, appointment letters. HRMS stores history and audit logs but does not file statutory returns. | State labour department |

### Illustrative `StatutoryRule` payloads (examples only — confirm with CA)

These show the **format** expected by `POST /api/v1/statutory-rules`; they are **not** approved rates for Swift Instruments. Owner must supply actual codes, effective dates and amounts after CA sign-off.

```json
{
  "code": "EPF_EMPLOYEE",
  "effectiveFrom": "2026-09-17",
  "configJson": {
    "mode": "RATE", "base": "BASIC", "ratePercent": 12,
    "wageCeiling": 25000, "employeeSharePercent": 100
  }
}
```

```json
{
  "code": "PT_STATE_EXAMPLE",
  "effectiveFrom": "2026-04-01",
  "configJson": {
    "mode": "SLAB", "base": "GROSS",
    "slabs": [{ "upTo": 25000, "ratePercent": 0 }, { "upTo": null, "ratePercent": 0 }],
    "flatAmount": 200
  }
}
```

Payroll will refuse to process (`No approved statutory rules`) while zero active rules exist — this is intentional fail-closed behavior, not a defect.

## 3. Phase 8 — Reports & Notifications operating guide

**Reports (`/workforce/reports`, `/api/v1/reports`):**

- CSV format only in Phase 8 (no heavy PDF/XLSX dependency added to the website or HRMS).
- Role-scoped catalog:
  - **Employee:** `own-attendance`, `own-tasks`, `own-leave`
  - **Manager:** own + `team-attendance`, `team-tasks`, `team-leave` (own department + own employee ID)
  - **HR Admin / Owner:** all of the above + `employee-directory`, `attendance`, `tasks`, `leave`, `payroll` (salary columns)
- Generation happens in `report-generate` worker → private S3 (`AES256`, non-public) → signed download URL valid **≤300 seconds**; export record expires after **24 hours**.
- **10 exports/hour per user** (Redis-backed). All requests and downloads are written to append-only `AuditLog` **without salary amounts**.
- CSV formula injection (`=`, `+`, `-`, `@`, TAB, CR) is neutralized with a leading `'` before quoting.
- Download is **own-only** (`requestedBy === actor.userId`); another user's export returns `404`.

**Notifications (`/workforce/notifications`, `/api/v1/notifications`):**

- `enqueueNotification` enqueues a deterministic BullMQ `notification-deliver` job; `DeliveryLog(eventId, channel)` unique key makes delivery idempotent.
- Channels: `in_app` (always attempted first) + `email` (SMTP optional). If SMTP is not configured or fails, the email channel is marked `UNAVAILABLE`/`FAILED` and **in-app delivery still succeeds**; business transactions are never rolled back.
- Per-user preferences (`inAppEnabled`, `emailEnabled`) are honored.
- Previews are capped and blocked if they contain salary/PII markers (`₹`, net pay, salary amount, bank account, Aadhaar, PAN, etc.).

**Required production config before Phase 8 works live:**

1. Private S3 bucket + credentials (`S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`). Until set, `POST /api/v1/reports/exports` returns `503`.
2. Optional SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`) — without it, email degrades to in-app only.
3. HRMS deployment + workers + managed private Postgres/Redis + `HRMS_ORIGIN` on the main Vercel project for `/workforce` routing.

## 4. Still needed from you before Phase 9 (single admin menu item + rollout)

- Exact operating **state** (for PT slab and Shops & Establishments rules).
- EPF/ESI applicability and whether registrations already exist; CA-approved `StatutoryRule` effective dates and amounts.
- Approved shift timings, weekly off day, holiday list, and leave policy.
- Staging/production Postgres + Redis + HRMS hosting/region, private S3 bucket, email provider.
- Brand palette confirmation (`#0B2D4D/#1976D2` vs existing admin blue) and ZKTeco exact model/firmware/connectivity.
- Backup/retention policy.
