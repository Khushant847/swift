-- Phase 5: map device punch user IDs to HRMS employees without storing biometric templates.
ALTER TABLE "Employee" ADD COLUMN "deviceUserId" TEXT;
CREATE UNIQUE INDEX "Employee_deviceUserId_key" ON "Employee"("deviceUserId");
