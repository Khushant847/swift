import type { AttendanceStatus } from '@prisma/client';
import { diffMinutes, istWeekday, shiftWindowUtc } from './time.js';

export interface ShiftLike {
  startTime: string;
  endTime: string;
  graceMinutes: number;
  breakMinutes: number;
  weeklyOffDays: number[];
}

export interface AttendanceInput {
  dateKey: string;
  punchesUtc: Date[];
  shift: ShiftLike | null;
  isHoliday: boolean;
}

export interface AttendanceResult {
  status: AttendanceStatus;
  firstInUtc: Date | null;
  lastOutUtc: Date | null;
  workedMinutes: number;
  overtimeMinutes: number;
}

/**
 * Deterministic, pure attendance computation (Asia/Kolkata business dates).
 * Policy priority: Holiday > Weekly Off > Absent/Missing Punch >
 * Half-day (< 50% scheduled) > Late > Early Departure > Present.
 * Raw device punches are never mutated; recomputation is safe and idempotent.
 */
export function computeAttendanceDay(input: AttendanceInput): AttendanceResult {
  const { dateKey, shift, isHoliday } = input;
  const punches = [...input.punchesUtc].sort((a, b) => a.getTime() - b.getTime());
  const firstInUtc = punches[0] ?? null;
  const lastOutUtc = punches.length > 1 ? punches[punches.length - 1]! : null;

  if (!shift) {
    if (isHoliday) return { status: 'HOLIDAY', firstInUtc, lastOutUtc, workedMinutes: 0, overtimeMinutes: 0 };
    if (!punches.length) return { status: 'ABSENT', firstInUtc: null, lastOutUtc: null, workedMinutes: 0, overtimeMinutes: 0 };
    if (!lastOutUtc) return { status: 'MISSING_PUNCH', firstInUtc, lastOutUtc: null, workedMinutes: 0, overtimeMinutes: 0 };
    return {
      status: 'PRESENT', firstInUtc, lastOutUtc,
      workedMinutes: Math.max(0, Math.round(diffMinutes(lastOutUtc, firstInUtc!))),
      overtimeMinutes: 0,
    };
  }

  const window = shiftWindowUtc(shift, dateKey);
  const scheduledMinutes = Math.max(1, window.durationMinutes - shift.breakMinutes);
  const weeklyOff = shift.weeklyOffDays.includes(istWeekday(dateKey));

  let workedMinutes = 0;
  let overtimeMinutes = 0;
  let late = false;
  let early = false;

  if (firstInUtc && lastOutUtc) {
    const rawWorked = Math.max(0, diffMinutes(lastOutUtc, firstInUtc) - shift.breakMinutes);
    workedMinutes = Math.round(rawWorked);
    if (isHoliday || weeklyOff) {
      // No scheduled shift on holidays/weekly-offs: recorded work is overtime.
      overtimeMinutes = workedMinutes;
    } else {
      const lateBy = diffMinutes(firstInUtc, window.startUtc) - shift.graceMinutes;
      const earlyBy = diffMinutes(window.endUtc, lastOutUtc);
      late = lateBy > 0;
      early = earlyBy > 0;
      overtimeMinutes = Math.max(0, workedMinutes - scheduledMinutes);
    }
  }

  let status: AttendanceStatus;
  if (isHoliday) status = 'HOLIDAY';
  else if (weeklyOff) status = 'WEEKLY_OFF';
  else if (!punches.length) status = 'ABSENT';
  else if (!lastOutUtc) status = 'MISSING_PUNCH';
  else if (workedMinutes < scheduledMinutes / 2) status = 'HALF_DAY';
  else if (late) status = 'LATE';
  else if (early) status = 'EARLY_DEPARTURE';
  else status = 'PRESENT';

  return { status, firstInUtc, lastOutUtc, workedMinutes, overtimeMinutes };
}
