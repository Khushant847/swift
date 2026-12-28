# Phase 12 — Employee Profile Expansion & Private Documents

Status: **implemented (code + migration + tests + UI)**, production activation tracked in the rollout report.

## 1. Scope delivered

Employee onboarding and profile now support the extra HR information requested:

- **Identity & contact:** father's name, Aadhaar number, PAN, address, phone, emergency contact, blood group.
- **Qualification:** free-text qualification plus proof documents.
- **Photo & documents:** profile photo, qualification proof, ID proof, other document (private storage, max 10 MiB each).
- **Departments & designations:** management UI on `/admin` (HR_ADMIN and SUPER_ADMIN with MFA). Production data is **not** auto-seeded; the Owner/HR creates departments and designations in the UI. `/admin` loads departments/designations independently from the MFA-gated audit log and grants, shows a direct **Enable MFA** notice when MFA is missing, and `/employees` onboarding includes quick-add department/designation controls that select the newly created option.
- **Profile view:** masked sensitive fields by default, change history, documents list with short-lived signed links, edit form.

## 2. Data model & migration

Additive Prisma migration: `hrms/prisma/migrations/20261227120000_phase12_employee_profile_documents/migration.sql`.

`Employee` new columns:

| Column | Purpose |
| --- | --- |
| `fatherNameEnc` | AES-256-GCM encrypted father's name |
| `aadhaarEnc`, `aadhaarLast4`, `aadhaarHash` | Encrypted Aadhaar, last 4 for masking, keyed HMAC for duplicate detection (`@unique`) |
| `panEnc`, `panLast4`, `panHash` | Encrypted PAN, last 4 for masking, keyed HMAC for duplicate detection (`@unique`) |
| `addressEnc` | AES-256-GCM encrypted address |
| `qualification`, `bloodGroup` | Non-sensitive display fields (blood group validated against A+, A-, B+, B-, AB+, AB-, O+, O-) |

`Document` new columns / indexes:

- `storageProvider` (default `s3` for legacy rows; new uploads record `vercel_blob` or `s3`).
- `originalName` (display filename only; never used as storage key).
- Index `(employeeId, kind)`.

No existing columns/tables were dropped or rewritten. Legacy `Document.s3Key` keeps the storage key/pathname for both providers.

## 3. Security controls

- **Encryption at rest:** `fatherName`, `aadhaar`, `pan`, `address` (and existing `emergencyContact`) use AES-256-GCM via the existing `FIELD_ENCRYPTION_KEY`. Aadhaar is stored in full encrypted form, never plaintext.
- **Duplicate detection without plaintext:** Aadhaar/PAN are normalized and hashed with keyed HMAC-SHA256 (`hmacField`, same `FIELD_ENCRYPTION_KEY` material). Unique indexes block duplicates and surface as `409 Record already exists`.
- **Validation:** Aadhaar requires 12 digits, first digit 2–9, and a valid Verhoeff checksum. PAN must match `ABCDE1234F`. Phone accepts 10–15 digits with optional `+`.
- **Masked by default:** list/profile responses expose only `XXXX XXXX 1234` (Aadhaar), `XXXXXX1234` (PAN), or `••••••` placeholders for father's name/address. Decrypted values are **not** included in profile responses.
- **Audited reveal:** `POST /api/v1/employees/:id/reveal-sensitive` requires HR_ADMIN/SUPER_ADMIN, MFA, and `employee:read:all`. It decrypts only requested fields and writes `employee_sensitive_revealed` with field names only (no values).
- **Audit redaction:** `redactAuditValue` now redacts Aadhaar/PAN (plain, encrypted, hash, last4), father's name, address, phone, and emergency contact keys recursively. Update history stores `[PROTECTED]` placeholders for protected fields.
- **Private documents:** default provider is private **Vercel Blob** (`swift-workforce-docs`, separate from the website's Blob store) with **S3** as fallback (`DOCUMENT_STORAGE_PROVIDER` can pin one). Files are never public.
- **Key binding:** generated storage keys use `employees/<employeeId>/<uuid>.<ext>`. Before download/metadata/delete, keys are validated against the exact employee prefix and expected MIME extension; `..` and backslashes are rejected. Blob `head()`/`pathname` and S3 `HeadObject` verify key, size, and content-type after upload.
- **Short-lived downloads:** signed URLs are capped at **300 seconds** (`MAX_SIGNED_URL_SECONDS`); Blob uses `issueSignedToken` + `presignUrl` scoped to the exact pathname with a max expiry. `GET /employees/:id/documents` issues fresh links and audits `employee_documents_listed`.
- **RBAC/MFA:** every employee create/patch/status/deactivate/reveal/document route requires MFA for privileged actors and server-side permissions (`employee:write` or `employee:read:all`). Managers and employees cannot reveal sensitive fields or access private documents.
- **Profile photo replacement:** uploading a new `PROFILE_PHOTO` best-effort deletes the previous photo object and metadata row (cleanup failure is logged and does not block the upload).
- **Input / MIME limits:** profile photos accept JPEG/PNG only; other documents accept PDF/JPEG/PNG/DOCX, max 10 MiB. Client sends only original filename as metadata; it is never used in storage paths. Browser Blob client uploads use a server-generated constrained client token (`allowedContentTypes`, `maximumSizeInBytes`, `allowOverwrite: false`, 120s expiry) bound to the employee + pathname + payload.

## 4. API summary (all under `/workforce/api/v1`)

| Method & path | Permission | MFA | Notes |
| --- | --- | --- | --- |
| `POST /employees` | `employee:write` | yes | Accepts new fields; encrypted/masked response; idempotent |
| `GET /employees/:id` | scoped (`employee:read:all` or self/manager) | — | Masked profile only |
| `PATCH /employees/:id` | `employee:write` | yes | Partial update; sensitive fields only changed when supplied; history + audit |
| `POST /employees/:id/reveal-sensitive` | `employee:read:all` | yes | Audited `employee_sensitive_revealed` (fields only) |
| `POST /employees/:id/documents/presign` | `employee:write` | yes | Returns storage key; Blob upload route or S3 presigned PUT |
| `POST /employees/:id/documents/blob-upload` | `employee:write` | yes | Vercel Blob client-upload token handler (CSRF header required) |
| `POST /employees/:id/documents` | `employee:write` | yes | Verifies uploaded object then stores metadata; idempotent |
| `GET /employees/:id/documents` | `employee:read:all` | yes | Lists metadata + ≤300s signed download URLs |
| `DELETE /employees/:id/documents/:docId` | `employee:write` | yes | Deletes object (best effort) + metadata; audited |

## 5. Storage configuration

- Preferred: private Vercel Blob store `swift-workforce-docs` connected to `swift-workforce` (env names `BLOB_STORE_ID`, `BLOB_READ_WRITE_TOKEN`, `BLOB_WEBHOOK_PUBLIC_KEY`). The website's existing `swift-uploads` store is untouched.
- Fallback: existing S3 env (`S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`).
- Selection order with `DOCUMENT_STORAGE_PROVIDER` empty: `vercel_blob` when configured, else `s3`. Setting `DOCUMENT_STORAGE_PROVIDER=vercel_blob` or `s3` pins the provider.
- Report exports (Phase 8) still use S3 (`reports/` prefix) and are unchanged by document storage selection.

## 6. Verification performed

- `npm run db:validate` and `npm run db:generate` pass.
- `npm run typecheck` passes (API + web).
- `npm test` passes: 58 pass, 1 skipped (DB/Redis integration suite skipped without `RUN`). Includes `tests/phase12.test.ts` covering Verhoeff Aadhaar, PAN/phone/blood-group validation, masks, audit redaction of new keys, keyed HMAC determinism, document kind/MIME policy, storage key binding against prefix traversal/MIME mismatch, and source-level checks that sensitive routes carry MFA + permission + key-binding guards. `tests/uxOrganization.test.ts` covers `isMfaError`, field-specific unique-conflict messages, inline onboarding/quick-add errors, independent Admin loaders, quick-add onboarding POSTs with idempotency keys, and direct Enable MFA links.
- `node scripts/preflight.mjs` passes 8/8.
- `npm run build` passes (API `tsc` + Next.js production build, `/employees` and `/admin` routes compile).

## 7. Operational notes, risks & pending items

- **Production migration:** apply `20261227120000_phase12_employee_profile_documents` after taking/verifying a backup; it is additive. Then deploy `swift-workforce` production and verify health + login + MFA before using upload/reveal features.
- **MFA dependency:** Owner (and any HR_ADMIN) must complete MFA enrollment at `/workforce/security/mfa` and enter the latest authenticator code; until then employee writes, document uploads/downloads, reveal, and department/designation creation return `403 MFA_SETUP_REQUIRED`. The UI surfaces a direct **Enable MFA** link on these errors; do not refresh the MFA setup page while enrolling because each `/mfa/setup` call generates a new secret.
- **Department setup:** production has zero departments by design; after enabling MFA, Owner can create departments/designations either on `/workforce/admin` or with the quick-add controls in `/workforce/employees` onboarding before onboarding the first employee.
- **Duplicate unique fields:** employee code, email, Aadhaar and PAN are unique across employees. Create/edit conflicts return a field-specific message (e.g. `PAN is already linked to another employee.`) instead of the generic `Record already exists`; onboarding errors appear inline next to the submit button. No existing employee data is exposed in the conflict message.
- **No seed script was run:** avoid accidental production data insertion; onboarding is via UI/API.
- **Residual risk — file content scanning:** uploads are validated by declared/verified MIME type, extension, size, and private storage, but there is no antivirus/DLP scanning. Do not treat uploaded documents as trusted executable content; serve only via short-lived signed links.
- **Residual risk — backup coverage:** DB backups cover employee metadata; confirm a retention/backup policy for the private Vercel Blob store (`swift-workforce-docs`) and S3 fallback objects. Deleting an employee/document removes metadata and best-effort storage object; retention/legal-hold rules still require Owner/CA sign-off.
- **Aadhaar handling:** full Aadhaar is encrypted at rest and masked in normal UI, with audited reveal only for MFA-verified HR/Owner. Regulatory masking/consent/retention obligations under applicable Indian law (e.g., DPDP Act and Aadhaar-related guidance) should be confirmed by the Owner/legal advisor before storing real employee Aadhaar data in production.
- **Production deploy scope:** only the independent `swift-workforce` project is deployed for this phase; the public website project `swift` and its `/workforce` rewrite config are unchanged.
