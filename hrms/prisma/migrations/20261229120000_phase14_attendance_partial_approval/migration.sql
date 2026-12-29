-- Phase 14: HR/Owner can partially approve an attendance request by specifying
-- approved check-in/check-out wall-clock times (for example, approving only up
-- to 15:00 when the employee actually left early). Requested times remain frozen
-- and are never overwritten; the approved values drive the official AttendanceDay.

ALTER TABLE "AttendanceRequest"
  ADD COLUMN "approvedCheckInUtc" TIMESTAMP(3),
  ADD COLUMN "approvedCheckOutUtc" TIMESTAMP(3),
  ADD COLUMN "approvedStatus" "AttendanceStatus",
  ADD COLUMN "approvedWorkedMinutes" INTEGER,
  ADD COLUMN "approvedOvertimeMinutes" INTEGER,
  ADD COLUMN "isPartiallyApproved" BOOLEAN NOT NULL DEFAULT false;
