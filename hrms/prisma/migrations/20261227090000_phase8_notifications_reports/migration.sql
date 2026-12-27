-- Phase 8: idempotent notification outbox events and report export job metadata (additive only).
ALTER TABLE "Notification" ADD COLUMN "eventId" TEXT;
CREATE UNIQUE INDEX "Notification_eventId_key" ON "Notification"("eventId");

ALTER TABLE "ReportExport" ADD COLUMN "paramsJson" JSONB;
ALTER TABLE "ReportExport" ADD COLUMN "fileBytes" INTEGER;
ALTER TABLE "ReportExport" ADD COLUMN "error" TEXT;
ALTER TABLE "ReportExport" ADD COLUMN "completedAt" TIMESTAMP(3);
