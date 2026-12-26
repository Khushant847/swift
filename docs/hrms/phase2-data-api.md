# Phase 2 — HRMS Database Design & API Specification

## 1. Database principles

- **Separate PostgreSQL database/instance** from CMS; separate Prisma schema (`hrms/prisma/schema.prisma`), separate migrations, separate credentials and pool. No foreign keys or joins to CMS tables.
- All timestamps stored UTC (`DateTime`), converted to `Asia/Kolkata` at the application boundary; attendance/payroll period dates stored as `Date` in IST business terms.
- Money uses `Decimal(12,2)` (never Float); all calculations in integer paise or Decimal with documented rounding.
- Referential integrity via FKs; uniqueness constraints for deduplication; soft deletion (`deletedAt`) where historical retention is required; explicit history/snapshot tables.
- Row ownership: only the owning module writes its tables (see `phase2-architecture.md`).
- Indexes on all high-frequency filters (`employeeId + date`, `status + dueDate`, `payrollRunId`, `createdAt`, `actorId`).

## 2. Core Prisma schema (design-level)

```prisma
// Enums
enum HrmsRole { SUPER_ADMIN HR_ADMIN MANAGER EMPLOYEE }
enum EmploymentStatus { ONBOARDING ACTIVE ON_LEAVE SUSPENDED OFFBOARDED }
enum AttendanceStatus { PRESENT ABSENT HALF_DAY LATE EARLY_DEPARTURE WEEKLY_OFF HOLIDAY MISSING_PUNCH }
enum TaskStatus { TODO IN_PROGRESS SUBMITTED_FOR_REVIEW COMPLETED REJECTED }
enum Recurrence { NONE DAILY WEEKLY MONTHLY }
enum LeaveStatus { PENDING MANAGER_APPROVED HR_APPROVED REJECTED CANCELLED }
enum PayrollStatus { DRAFT HR_VERIFIED HR_APPROVED OWNER_APPROVED LOCKED REVERSED }

// Auth & RBAC (module 1)
model User {
  id String @id @default(cuid())
  email String @unique
  passwordHash String?          // Argon2id; null if SSO-only
  fullName String
  isActive Boolean @default(true)
  mfaEnabled Boolean @default(false)
  mfaSecretEnc String?          // encrypted at rest
  failedLogins Int @default(0)
  lockedUntil DateTime?
  lastLoginAt DateTime?
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  employee Employee?
  grants RoleGrant[]
  sessions Session[]
  ssoLinks SsoLink[]
}
model RoleGrant {
  id String @id @default(cuid())
  userId String
  role HrmsRole
  scopeDepartmentId String?     // MANAGER scope; null = full for HR/Owner
  grantedBy String
  grantedAt DateTime @default(now())
  revokedAt DateTime?
  @@index([userId, revokedAt])
}
model Session {
  id String @id @default(cuid())
  userId String
  jti String @unique
  csrfTokenHash String
  expiresAt DateTime
  revokedAt DateTime?
  ipAddress String?
  userAgent String?
  createdAt DateTime @default(now())
  @@index([userId, revokedAt])
}
model SsoLink {
  id String @id @default(cuid())
  userId String
  cmsAdminId String @unique     // mapping only; no CMS DB FK
  linkedAt DateTime @default(now())
}

// Employee (module 2)
model Department { id String @id @default(cuid()); name String @unique; headUserId String? }
model Designation { id String @id @default(cuid()); title String @unique; departmentId String? }
model Employee {
  id String @id @default(cuid())
  employeeCode String @unique
  userId String? @unique
  fullName String
  email String @unique
  phone String?
  departmentId String
  designationId String?
  reportingManagerId String?
  joiningDate Date
  exitDate Date?
  status EmploymentStatus @default(ACTIVE)
  shiftId String?
  emergencyContactEnc String?
  documents Document[]
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  deletedAt DateTime?
  @@index([departmentId, status])
  @@index([reportingManagerId])
}
model EmployeeHistory {
  id String @id @default(cuid())
  employeeId String
  field String
  oldValue String?
  newValue String?
  changedBy String
  effectiveAt DateTime
  @@index([employeeId, effectiveAt])
}
model Document {
  id String @id @default(cuid())
  employeeId String
  kind String                   // aadhaar, pan, bank, offer_letter...
  s3Key String @unique
  mimeType String
  sizeBytes Int
  uploadedBy String
  uploadedAt DateTime @default(now())
  @@index([employeeId])
}

// Attendance + Biometric (modules 3 & 4)
model Shift {
  id String @id @default(cuid())
  name String @unique
  startTime String               // "09:00" IST
  endTime String
  graceMinutes Int @default(15)
  breakMinutes Int @default(0)
  weeklyOffDays Int[]            // 0=Sunday..6=Saturday
  alternateSaturdayPattern String? // HR-configurable, never hardcoded
  effectiveFrom Date
  isActive Boolean @default(true)
}
model Holiday { id String @id @default(cuid()); name String; date Date @unique; isPaid Boolean @default(true) }
model Device { id String @id @default(cuid()); name String; model String?; firmware String?; lanHost String?; lastSyncAt DateTime?; status String }
model BiometricRawEvent {
  id String @id @default(cuid())
  deviceId String
  deviceUserId String
  punchTsUtc DateTime
  punchType String?
  rawHash String                 // dedupe key
  syncedAt DateTime @default(now())
  @@unique([deviceId, rawHash])
  @@index([deviceUserId, punchTsUtc])
}
model AttendanceDay {
  id String @id @default(cuid())
  employeeId String
  workDate Date
  firstInUtc DateTime?
  lastOutUtc DateTime?
  workedMinutes Int @default(0)
  overtimeMinutes Int @default(0)
  status AttendanceStatus
  source String                  // biometric | manual
  isCorrected Boolean @default(false)
  finalizedAt DateTime?
  @@unique([employeeId, workDate])
  @@index([workDate, status])
}
model AttendanceCorrection {
  id String @id @default(cuid())
  attendanceDayId String
  requestedBy String
  reason String
  proposedJson Json
  approvedBy String?
  status String @default("PENDING")
  decidedAt DateTime?
}

// Tasks (module 5)
model TaskTemplate {
  id String @id @default(cuid())
  title String
  description String?
  recurrence Recurrence @default(NONE)
  priority String @default("MEDIUM")
  assignedToDepartmentId String?
  createdBy String
  isActive Boolean @default(true)
}
model Task {
  id String @id @default(cuid())
  templateId String?
  scheduledDate Date?
  title String
  description String?
  priority String
  status TaskStatus @default(TODO)
  dueAt DateTime?
  createdBy String
  assignedToEmployeeId String?
  assignedToDepartmentId String?
  submittedAt DateTime?
  completedAt DateTime?
  createdAt DateTime @default(now())
  @@unique([templateId, scheduledDate])   // prevents duplicate recurring tasks
  @@index([assignedToEmployeeId, status, dueAt])
  @@index([status, dueAt])
}
model TaskComment { id String @id @default(cuid()); taskId String; authorId String; body String; createdAt DateTime @default(now()) }
model TaskReview { id String @id @default(cuid()); taskId String; reviewerId String; decision String; note String?; decidedAt DateTime @default(now()) }

// Leave (module 6)
model LeaveType { id String @id @default(cuid()); name String @unique; isPaid Boolean; annualQuota Int; carryForwardMax Int @default(0) }
model LeaveBalance { id String @id @default(cuid()); employeeId String; leaveTypeId String; year Int; opening Int; used Int @default(0); @@unique([employeeId, leaveTypeId, year]) }
model LeaveRequest {
  id String @id @default(cuid())
  employeeId String
  leaveTypeId String
  fromDate Date
  toDate Date
  days Decimal(5,1)
  reason String
  status LeaveStatus @default(PENDING)
  managerApprovedBy String?
  hrApprovedBy String?
  createdAt DateTime @default(now())
  @@index([employeeId, status])
  @@index([status, fromDate])
}

// Payroll (module 7)
model SalaryStructure {
  id String @id @default(cuid())
  employeeId String
  effectiveFrom Date
  effectiveTo Date?
  basic Decimal(12,2)
  hra Decimal(12,2)
  allowances Decimal(12,2)
  incentiveRateJson Json?
  approvedBy String
  createdAt DateTime @default(now())
  @@index([employeeId, effectiveFrom])
}
model StatutoryRule {
  id String @id @default(cuid())
  code String                   // PF, ESI, PT, TDS...
  version Int
  effectiveFrom Date
  effectiveTo Date?
  configJson Json
  approvedBy String
  createdAt DateTime @default(now())
  @@unique([code, version])
}
model PayrollRun {
  id String @id @default(cuid())
  periodMonth String            // YYYY-MM
  status PayrollStatus @default(DRAFT)
  generatedBy String?
  verifiedBy String?
  hrApprovedBy String?
  ownerApprovedBy String?
  lockedAt DateTime?
  totalAmount Decimal(14,2)
  createdAt DateTime @default(now())
  @@unique([periodMonth])
}
model PayrollItem {
  id String @id @default(cuid())
  payrollRunId String
  employeeId String
  salarySnapshotJson Json       // immutable snapshot of structure + rules
  basic Decimal(12,2)
  hra Decimal(12,2)
  allowances Decimal(12,2)
  incentives Decimal(12,2)
  overtime Decimal(12,2)
  deductions Decimal(12,2)
  advances Decimal(12,2)
  unpaidLeave Decimal(12,2)
  statutory Decimal(12,2)
  netPay Decimal(12,2)
  @@unique([payrollRunId, employeeId])
  @@index([employeeId, payrollRunId])
}
model SalaryAdvance { id String @id @default(cuid()); employeeId String; amount Decimal(12,2); reason String; approvedBy String; createdAt DateTime @default(now()) }

// Notifications, Reports, Audit (modules 8-10)
model Notification { id String @id @default(cuid()); userId String; title String; body String; kind String; readAt DateTime?; createdAt DateTime @default(now()); @@index([userId, readAt]) }
model ReportExport { id String @id @default(cuid()); requestedBy String; kind String; format String; s3Key String?; status String; expiresAt DateTime?; createdAt DateTime @default(now()) }
model AuditLog {
  id BigInt @id @default(autoincrement())
  actorUserId String?
  actorRole String
  action String
  entityType String
  entityId String?
  beforeJson Json?
  afterJson Json?
  ipAddress String?
  userAgent String?
  requestId String?
  createdAt DateTime @default(now())
  @@index([createdAt, actorUserId])
  @@index([entityType, entityId])
}
model IdempotencyKey { key String @id; route String; responseHash String; createdAt DateTime @default(now()) }
```

> Exact columns/types are finalized in Phase 3 with migrations + `EXPLAIN ANALYZE` review. No destructive migrations without verified backup and rollback plan.

## 3. Business state machines

- **Task:** `TODO → IN_PROGRESS → SUBMITTED_FOR_REVIEW → COMPLETED` (or `REJECTED → IN_PROGRESS`). Recurring generation uses unique `(templateId, scheduledDate)`.
- **Leave:** `PENDING → MANAGER_APPROVED → HR_APPROVED` (or `REJECTED` / `CANCELLED`). Approval atomically decrements `LeaveBalance` and syncs with attendance status.
- **Payroll:** `DRAFT → HR_VERIFIED → HR_APPROVED → OWNER_APPROVED → LOCKED` (or `REVERSED` via controlled, audited reversal). Only `SUPER_ADMIN/OWNER` can execute `HR_APPROVED → OWNER_APPROVED → LOCKED`; locked records are immutable for employees/managers/HR.
- **Attendance correction:** `PENDING → APPROVED | REJECTED`; approved correction updates `AttendanceDay` in a transaction + audit; raw biometric events never edited.

## 4. API specification (design-level, `/api/v1`)

Common: JSON, Zod-validated, cursor pagination (`limit` ≤100), `Idempotency-Key` on sensitive writes, `Cache-Control: private, no-store` on all authenticated routes, errors `{ success: false, error, details? }`.

| Area | Endpoints | Minimum role / scope |
| --- | --- | --- |
| Auth | `POST /auth/login`, `POST /auth/mfa/verify`, `POST /auth/logout`, `POST /auth/password/reset-request`, `POST /auth/password/reset`, `POST /auth/bridge/exchange`, `GET /auth/me` | Public (login/reset/bridge) / any authenticated (`me`, `logout`) |
| Employees | `GET/POST /employees`, `GET/PATCH /employees/:id`, `POST /employees/:id/deactivate`, `GET /employees/:id/history`, `GET/POST /departments`, `GET/POST /designations`, `GET/POST /employees/:id/documents` | Owner/HR full; Manager read scoped; Employee own only |
| Attendance | `GET /attendance`, `GET /attendance/:employeeId/:date`, `POST /attendance/corrections`, `POST /attendance/corrections/:id/decision`, `GET/POST /shifts`, `GET/POST /holidays` | Owner/HR full; Manager team-scoped; Employee own + request correction |
| Biometric | `GET /devices`, `GET /devices/:id/sync-runs`, `POST /devices/:id/sync` (worker auth) | Owner/HR read; Device/worker scoped service token for sync |
| Tasks | `GET/POST /tasks`, `GET/PATCH /tasks/:id`, `POST /tasks/:id/submit`, `POST /tasks/:id/review`, `GET/POST /task-templates`, `GET /tasks/:id/comments` | Owner/HR full; Manager team; Employee own |
| Leave | `GET/POST /leave/requests`, `POST /leave/requests/:id/manager-decision`, `POST /leave/requests/:id/hr-decision`, `GET /leave/balances`, `GET/POST /leave-types` | Employee own apply/view; Manager team decision; HR/Owner full |
| Payroll | `GET/POST /salary-structures`, `GET /statutory-rules`, `POST /payroll/runs`, `POST /payroll/runs/:id/verify`, `POST /payroll/runs/:id/hr-approve`, `POST /payroll/runs/:id/owner-approve`, `POST /payroll/runs/:id/lock`, `GET /payslips/:itemId`, `GET /payslips/:itemId/download` | Salary/Payroll: HR prepare/verify/approve; **Owner only** for final approval/lock; Employee own payslip only; Manager denied |
| Notifications | `GET /notifications`, `POST /notifications/:id/read`, `PUT /notifications/preferences` | Own only |
| Reports | `POST /reports/exports`, `GET /reports/exports/:id`, `GET /reports/exports/:id/download` | Role-scoped report types; signed URL ≤5 min; export audited |
| Audit & Admin | `GET /audit-logs`, `GET /system/settings`, `PUT /system/settings`, `GET /health/*` | Owner full; HR read-restricted; health unauthenticated minimal |

**Rate limits (Redis-backed):** login 5/15min per IP+account, MFA 5/10min, SSO bridge 10/15min per admin, API 600/min per user/IP, exports 10/hour per user.

## 5. Migration & backup policy

- Migrations are versioned Prisma SQL files, reviewed and tested in staging with realistic data volume before production.
- Production migration checklist: verified encrypted backup → maintenance note → `prisma migrate deploy` with separate migration role → health check + query smoke test → rollback script ready.
- Destructive changes (drop column/table, backfill > threshold) always require explicit approval and staged expand→migrate→contract.
- Backups: daily encrypted PostgreSQL dump to private storage, PITR where supported, monthly documented restore drill, retention documented and approved by Owner.
