-- Phase 7: idempotent advance recovery, audited reversal metadata and payslip breakdown snapshot.
ALTER TABLE "PayrollRun" ADD COLUMN "reversalReason" TEXT;
ALTER TABLE "PayrollRun" ADD COLUMN "reversedAt" TIMESTAMP(3);

ALTER TABLE "PayrollItem" ADD COLUMN "breakdownJson" JSONB;

ALTER TABLE "SalaryAdvance" ADD COLUMN "recoveredInRunId" TEXT;
CREATE INDEX "SalaryAdvance_employeeId_recoveredInRunId_idx" ON "SalaryAdvance"("employeeId", "recoveredInRunId");
ALTER TABLE "SalaryAdvance" ADD CONSTRAINT "SalaryAdvance_recoveredInRunId_fkey" FOREIGN KEY ("recoveredInRunId") REFERENCES "PayrollRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
