-- Phase 12: employee profile sensitive fields, qualification and private document metadata (additive only).
ALTER TABLE "Employee" ADD COLUMN "fatherNameEnc" TEXT;
ALTER TABLE "Employee" ADD COLUMN "aadhaarEnc" TEXT;
ALTER TABLE "Employee" ADD COLUMN "aadhaarLast4" TEXT;
ALTER TABLE "Employee" ADD COLUMN "aadhaarHash" TEXT;
ALTER TABLE "Employee" ADD COLUMN "panEnc" TEXT;
ALTER TABLE "Employee" ADD COLUMN "panLast4" TEXT;
ALTER TABLE "Employee" ADD COLUMN "panHash" TEXT;
ALTER TABLE "Employee" ADD COLUMN "addressEnc" TEXT;
ALTER TABLE "Employee" ADD COLUMN "qualification" TEXT;
ALTER TABLE "Employee" ADD COLUMN "bloodGroup" TEXT;

CREATE UNIQUE INDEX "Employee_aadhaarHash_key" ON "Employee"("aadhaarHash");
CREATE UNIQUE INDEX "Employee_panHash_key" ON "Employee"("panHash");

ALTER TABLE "Document" ADD COLUMN "storageProvider" TEXT NOT NULL DEFAULT 's3';
ALTER TABLE "Document" ADD COLUMN "originalName" TEXT;

CREATE INDEX "Document_employeeId_kind_idx" ON "Document"("employeeId", "kind");
