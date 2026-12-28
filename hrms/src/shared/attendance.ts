import type { AttendanceStatus } from '@prisma/client';
import { diffMinutes, istWeekday, shiftWindowUtc } from './time.js';

export const SUBMISSION_WINDOW_HOURS = 48;
export const APPROACHING_DEADLINE_HOURS = 12;

export interface ShiftLike {
  startTime: string;
  endTime: string;
  graceMinutes: number;
  breakMinutes: number;
  weeklyOffDays: number[];
}

export interface RequestedAttendanceInput {
  dateKey: string;
  checkInUtc: Date;
  checkOutUtc: Date;
  shift: ShiftLike;
  isHoliday: boolean;
}

export interface AttendanceResult {
  status: AttendanceStatus;
  workedMinutes: number;
  overtimeMinutes: number;
}

export interface SubmissionWindow {
  attendanceDate: string;
  deadlineUtc: Date;
  remainingSeconds: number;
  approaching: boolean;
}

/**
 * Submission deadline for an attendance date: applicable shift start + exact 48 hours.
 * The deadline governs submission only; a submitted request stays eligible for approval.
 */
export function submissionDeadlineUtc(shift: Pick<ShiftLike, 'startTime' | 'endTime'>, dateKey: string): Date {
  const window = shiftWindowUtc(shift, dateKey);
  return new Date(window.startUtc.getTime() + SUBMISSION_WINDOW_HOURS * 3600_000);
}

export function isWithinSubmissionWindow(deadlineUtc: Date, now: Date): boolean {
  return now.getTime() < deadlineUtc.getTime();
}

export function submissionWindowInfo(
  attendanceDate: string,
  deadlineUtc: Date,
  now: Date,
): SubmissionWindow {
  const remainingMs = deadlineUtc.getTime() - now.getTime();
  return {
    attendanceDate,
    deadlineUtc,
    remainingSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
    approaching: remainingMs > 0 && remainingMs <= APPROACHING_DEADLINE_HOURS * 3600_000,
  };
}

/**
 * Deterministic, pure attendance calculation for employee-submitted times.
 * Policy priority: Holiday > Weekly Off > Half-day (< 50% scheduled) >
 * Late (> shift start + grace) > Early Departure (< shift end) > Present.
 * Holiday/weekly-off recorded work is counted as overtime. No IO, no device input.
 */
export function computeAttendanceFromTimes(input: RequestedAttendanceInput): AttendanceResult {
  const { dateKey, checkInUtc, checkOutUtc, shift, isHoliday } = input;
  if (checkOutUtc.getTime() <= checkInUtc.getTime()) {
    throw new RangeError('checkOut must be after checkIn');
  }
  const window = shiftWindowUtc(shift, dateKey);
  const scheduledMinutes = Math.max(1, window.durationMinutes - shift.breakMinutes);
  const weeklyOff = shift.weeklyOffDays.includes(istWeekday(dateKey));
  const rawWorked = Math.max(0, diffMinutes(checkOutUtc, checkInUtc) - shift.breakMinutes);
  const workedMinutes = Math.round(rawWorked);

  if (isHoliday || weeklyOff) {
    return {
      status: isHoliday ? 'HOLIDAY' : 'WEEKLY_OFF',
      workedMinutes,
      overtimeMinutes: workedMinutes,
    };
  }

  const late = diffMinutes(checkInUtc, window.startUtc) - shift.graceMinutes > 0;
  const early = diffMinutes(window.endUtc, checkOutUtc) > 0;
  const overtimeMinutes = Math.max(0, workedMinutes - scheduledMinutes);

  let status: AttendanceStatus;
  if (workedMinutes < scheduledMinutes / 2) status = 'HALF_DAY';
  else if (late) status = 'LATE';
  else if (early) status = 'EARLY_DEPARTURE';
  else status = 'PRESENT';

  return { status, workedMinutes, overtimeMinutes };
}
