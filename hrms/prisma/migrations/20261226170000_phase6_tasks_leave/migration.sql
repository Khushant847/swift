-- Phase 6: approved leave attendance status + idempotent task reminders.
ALTER TYPE "AttendanceStatus" ADD VALUE 'LEAVE';

CREATE TABLE "TaskReminder" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "reminderType" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskReminder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TaskReminder_taskId_reminderType_date_key" ON "TaskReminder"("taskId", "reminderType", "date");
CREATE INDEX "TaskReminder_type_date_idx" ON "TaskReminder"("reminderType", "date");

ALTER TABLE "TaskReminder" ADD CONSTRAINT "TaskReminder_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
