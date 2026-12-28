-- Phase 13: remove biometric-device attendance and introduce the approval-based
-- attendance workflow with an immutable audit trail.
--
-- Safety guard: this migration aborts if any biometric device or legacy
-- correction rows exist, or if any employee still has a device user mapping.
-- Production pre-check confirmed all of these tables/columns are empty.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Device" LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing migration: Device table contains data';
  END IF;
  IF EXISTS (SELECT 1 FROM "DeviceSyncRun" LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing migration: DeviceSyncRun table contains data';
  END IF;
  IF EXISTS (SELECT 1 FROM "BiometricRawEvent" LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing migration: BiometricRawEvent table contains data';
  END IF;
  IF EXISTS (SELECT 1 FROM "AttendanceCorrection" LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing migration: legacy AttendanceCorrection table contains data';
  END IF;
  IF EXISTS (SELECT 1 FROM "Employee" WHERE "deviceUserId" IS NOT NULL LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing migration: Employee.deviceUserId is still mapped for at least one employee';
  END IF;
END $$;

-- Extend status enum (legacy MISSING_PUNCH value is retained for historical rows).
ALTER TYPE "AttendanceStatus" ADD VALUE IF NOT EXISTS 'PENDING_CORRECTION';

CREATE TYPE "AttendanceRequestType" AS ENUM (
  'COMPLETE_ATTENDANCE',
  'MISSED_CHECK_IN',
  'MISSED_CHECK_OUT',
  'ATTENDANCE_CORRECTION'
);

CREATE TYPE "AttendanceRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- Remove biometric device integration and legacy correction workflow.
DROP TABLE "AttendanceCorrection";
DROP TABLE "BiometricRawEvent";
DROP TABLE "DeviceSyncRun";
DROP TABLE "Device";
DROP INDEX IF EXISTS "Employee_deviceUserId_key";
ALTER TABLE "Employee" DROP COLUMN "deviceUserId";

CREATE TABLE "AttendanceRequest" (
  "id" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "requestType" "AttendanceRequestType" NOT NULL,
  "attendanceDate" DATE NOT NULL,
  "requestedCheckInUtc" TIMESTAMP(3) NOT NULL,
  "requestedCheckOutUtc" TIMESTAMP(3) NOT NULL,
  "reason" TEXT NOT NULL,
  "attachmentDocumentId" TEXT,
  "status" "AttendanceRequestStatus" NOT NULL DEFAULT 'PENDING',
  "computedStatus" "AttendanceStatus" NOT NULL,
  "computedWorkedMinutes" INTEGER NOT NULL DEFAULT 0,
  "computedOvertimeMinutes" INTEGER NOT NULL DEFAULT 0,
  "windowDeadlineUtc" TIMESTAMP(3) NOT NULL,
  "submittedBy" TEXT NOT NULL,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedBy" TEXT,
  "decidedByRole" "HrmsRole",
  "decidedAt" TIMESTAMP(3),
  "decisionReason" TEXT,
  "payrollOverride" BOOLEAN NOT NULL DEFAULT false,
  "payrollOverrideReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AttendanceAuditLog" (
  "id" BIGSERIAL NOT NULL,
  "requestId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "submittedBy" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "actorRole" TEXT NOT NULL,
  "attendanceDate" DATE NOT NULL,
  "originalValuesJson" JSONB,
  "requestedTimesJson" JSONB,
  "reason" TEXT NOT NULL,
  "approverUserId" TEXT,
  "approverRole" TEXT,
  "decisionAt" TIMESTAMP(3),
  "rejectionReason" TEXT,
  "updatedValuesJson" JSONB,
  "ipAddress" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceAuditLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AttendanceRequest_employeeId_attendanceDate_idx" ON "AttendanceRequest"("employeeId", "attendanceDate");
CREATE INDEX "AttendanceRequest_status_createdAt_idx" ON "AttendanceRequest"("status", "createdAt");
CREATE INDEX "AttendanceRequest_attendanceDate_status_idx" ON "AttendanceRequest"("attendanceDate", "status");
CREATE INDEX "AttendanceRequest_employeeId_status_idx" ON "AttendanceRequest"("employeeId", "status");
CREATE INDEX "AttendanceRequest_decidedBy_decidedAt_idx" ON "AttendanceRequest"("decidedBy", "decidedAt");
CREATE INDEX "AttendanceRequest_createdAt_idx" ON "AttendanceRequest"("createdAt");
-- At most one pending request per employee per attendance date. Decided rows are kept forever.
CREATE UNIQUE INDEX "AttendanceRequest_pending_unique"
  ON "AttendanceRequest"("employeeId", "attendanceDate")
  WHERE "status" = 'PENDING';

CREATE INDEX "AttendanceAuditLog_requestId_createdAt_idx" ON "AttendanceAuditLog"("requestId", "createdAt");
CREATE INDEX "AttendanceAuditLog_employeeId_attendanceDate_idx" ON "AttendanceAuditLog"("employeeId", "attendanceDate");
CREATE INDEX "AttendanceAuditLog_createdAt_idx" ON "AttendanceAuditLog"("createdAt");

ALTER TABLE "AttendanceRequest"
  ADD CONSTRAINT "AttendanceRequest_employeeId_fkey"
  FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AttendanceRequest"
  ADD CONSTRAINT "AttendanceRequest_attachmentDocumentId_fkey"
  FOREIGN KEY ("attachmentDocumentId") REFERENCES "Document"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AttendanceRequest immutability: decided rows can never be updated, and even
-- while PENDING only decision metadata may change (core submitted values are frozen).
CREATE OR REPLACE FUNCTION "attendance_request_immutable_fn"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'AttendanceRequest % is immutable after a decision', OLD."id";
  END IF;

  IF NEW."employeeId" IS DISTINCT FROM OLD."employeeId"
     OR NEW."requestType" IS DISTINCT FROM OLD."requestType"
     OR NEW."attendanceDate" IS DISTINCT FROM OLD."attendanceDate"
     OR NEW."requestedCheckInUtc" IS DISTINCT FROM OLD."requestedCheckInUtc"
     OR NEW."requestedCheckOutUtc" IS DISTINCT FROM OLD."requestedCheckOutUtc"
     OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."attachmentDocumentId" IS DISTINCT FROM OLD."attachmentDocumentId"
     OR NEW."computedStatus" IS DISTINCT FROM OLD."computedStatus"
     OR NEW."computedWorkedMinutes" IS DISTINCT FROM OLD."computedWorkedMinutes"
     OR NEW."computedOvertimeMinutes" IS DISTINCT FROM OLD."computedOvertimeMinutes"
     OR NEW."windowDeadlineUtc" IS DISTINCT FROM OLD."windowDeadlineUtc"
     OR NEW."submittedBy" IS DISTINCT FROM OLD."submittedBy"
     OR NEW."submittedAt" IS DISTINCT FROM OLD."submittedAt"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'AttendanceRequest % submitted fields are immutable', OLD."id";
  END IF;

  IF NEW."status" = 'PENDING' THEN
    RAISE EXCEPTION 'AttendanceRequest % cannot be updated without a decision', OLD."id";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AttendanceRequest_immutable_trigger"
  BEFORE UPDATE ON "AttendanceRequest"
  FOR EACH ROW EXECUTE FUNCTION "attendance_request_immutable_fn"();

-- Attendance audit log is strictly append-only.
CREATE OR REPLACE FUNCTION "attendance_audit_log_append_only_fn"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AttendanceAuditLog is append-only; % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AttendanceAuditLog_append_only_trigger"
  BEFORE UPDATE OR DELETE ON "AttendanceAuditLog"
  FOR EACH ROW EXECUTE FUNCTION "attendance_audit_log_append_only_fn"();
