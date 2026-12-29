import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDateKey, diffMinutes, istDateAsUtcDate, istDateEndUtcExclusive,
  istDateKey, istDateStartUtc, istTimeHm, istWeekday, parseHm, shiftWindowUtc,
} from '../src/shared/time.js';
import {
  APPROACHING_DEADLINE_HOURS,
  SUBMISSION_WINDOW_HOURS,
  computeAttendanceFromTimes,
  isWithinSubmissionWindow,
  submissionDeadlineUtc,
  submissionWindowInfo,
  type ShiftLike,
} from '../src/shared/attendance.js';
import {
  attendanceDecisionSchema,
  attendanceListQuerySchema,
  computeAttendanceWindows,
  resolveRequestedTimesUtc,
  submitAttendanceRequestSchema,
} from '../src/shared/attendance/service.js';

const SHIFT: ShiftLike = {
  startTime: '09:00', endTime: '18:00', graceMinutes: 15, breakMinutes: 60, weeklyOffDays: [0],
};
const DAY = '2026-12-21'; // Monday IST
const at = (dateKey: string, hhmm: string) =>
  new Date(istDateStartUtc(dateKey).getTime() + parseHm(hhmm) * 60_000);

test('IST time helpers are deterministic with fixed UTC+05:30 offset', () => {
  assert.equal(istDateStartUtc(DAY).toISOString(), '2026-12-20T18:30:00.000Z');
  assert.equal(diffMinutes(istDateEndUtcExclusive(DAY), istDateStartUtc(DAY)), 1440);
  assert.equal(istDateKey(new Date('2026-12-20T18:30:00.000Z')), DAY);
  assert.equal(istDateKey(new Date('2026-12-20T18:29:59.999Z')), '2026-12-20');
  assert.equal(istTimeHm(new Date(istDateStartUtc(DAY).getTime() + 9 * 3600_000)), '09:00');
  assert.equal(istTimeHm(new Date(istDateStartUtc(DAY).getTime() + 15 * 3600_000)), '15:00');
  assert.equal(istWeekday(DAY), 1); // Monday
  assert.equal(istDateAsUtcDate(DAY).toISOString(), '2026-12-21T00:00:00.000Z');
  assert.throws(() => assertDateKey('2026-02-30'), RangeError);
  assert.throws(() => parseHm('24:00'), RangeError);

  const overnight = shiftWindowUtc({ startTime: '22:00', endTime: '06:00' }, DAY);
  assert.equal(overnight.durationMinutes, 480);
  assert.equal(overnight.startUtc.toISOString(), '2026-12-21T16:30:00.000Z');
  assert.equal(overnight.endUtc.toISOString(), '2026-12-22T00:30:00.000Z');
});

test('attendance policy priority: Holiday > Weekly Off > Half-day > Late > Early > Present', () => {
  const fullDay = { dateKey: DAY, checkInUtc: at(DAY, '09:00'), checkOutUtc: at(DAY, '18:00'), shift: SHIFT };
  assert.equal(computeAttendanceFromTimes({ ...fullDay, isHoliday: true }).status, 'HOLIDAY');
  assert.equal(
    computeAttendanceFromTimes({ ...fullDay, dateKey: '2026-12-20', checkInUtc: at('2026-12-20', '09:00'), checkOutUtc: at('2026-12-20', '18:00'), isHoliday: false }).status,
    'WEEKLY_OFF',
  );
  assert.equal(
    computeAttendanceFromTimes({ ...fullDay, checkOutUtc: at(DAY, '12:00'), isHoliday: false }).status,
    'HALF_DAY',
  );
  assert.equal(
    computeAttendanceFromTimes({ ...fullDay, checkInUtc: at(DAY, '09:30'), isHoliday: false }).status,
    'LATE',
  );
  // Within the 15-minute grace window is not late.
  assert.equal(
    computeAttendanceFromTimes({ ...fullDay, checkInUtc: at(DAY, '09:15'), isHoliday: false }).status,
    'PRESENT',
  );
  assert.equal(
    computeAttendanceFromTimes({ ...fullDay, checkOutUtc: at(DAY, '17:00'), isHoliday: false }).status,
    'EARLY_DEPARTURE',
  );
  const present = computeAttendanceFromTimes({ ...fullDay, isHoliday: false });
  assert.equal(present.status, 'PRESENT');
  assert.equal(present.workedMinutes, 480); // 540 min - 60 break
  assert.equal(present.overtimeMinutes, 0);
  assert.throws(
    () => computeAttendanceFromTimes({ ...fullDay, checkOutUtc: fullDay.checkInUtc, isHoliday: false }),
    RangeError,
  );
});

test('holiday/weekly-off recorded work is counted as overtime', () => {
  const result = computeAttendanceFromTimes({
    dateKey: DAY, checkInUtc: at(DAY, '09:00'), checkOutUtc: at(DAY, '13:00'), shift: SHIFT, isHoliday: true,
  });
  assert.equal(result.status, 'HOLIDAY');
  assert.equal(result.workedMinutes, 180);
  assert.equal(result.overtimeMinutes, 180);
});

test('48-hour submission deadline is anchored to shift start and exact boundary is enforced', () => {
  assert.equal(SUBMISSION_WINDOW_HOURS, 48);
  assert.equal(APPROACHING_DEADLINE_HOURS, 12);
  const deadline = submissionDeadlineUtc(SHIFT, DAY);
  // 09:00 IST Dec 21 = 03:30Z Dec 21; +48h = 03:30Z Dec 23.
  assert.equal(deadline.toISOString(), '2026-12-23T03:30:00.000Z');
  assert.equal(isWithinSubmissionWindow(deadline, new Date(deadline.getTime() - 1)), true);
  assert.equal(isWithinSubmissionWindow(deadline, deadline), false);
  assert.equal(isWithinSubmissionWindow(deadline, new Date(deadline.getTime() + 1)), false);

  const approaching = submissionWindowInfo(DAY, deadline, new Date(deadline.getTime() - 12 * 3600_000));
  assert.equal(approaching.approaching, true);
  assert.equal(approaching.remainingSeconds, 12 * 3600);
  const early = submissionWindowInfo(DAY, deadline, new Date(deadline.getTime() - 13 * 3600_000));
  assert.equal(early.approaching, false);
  const expired = submissionWindowInfo(DAY, deadline, new Date(deadline.getTime() + 60_000));
  assert.equal(expired.remainingSeconds, 0);
  assert.equal(expired.approaching, false);
});

test('requested IST wall-clock times resolve to UTC with overnight rollover and validation', () => {
  const normal = resolveRequestedTimesUtc(DAY, '09:00', '18:00');
  assert.equal(normal.checkInUtc.toISOString(), '2026-12-21T03:30:00.000Z');
  assert.equal(normal.checkOutUtc.toISOString(), '2026-12-21T12:30:00.000Z');

  const overnight = resolveRequestedTimesUtc(DAY, '22:00', '06:00');
  assert.equal(overnight.checkInUtc.toISOString(), '2026-12-21T16:30:00.000Z');
  assert.equal(overnight.checkOutUtc.toISOString(), '2026-12-22T00:30:00.000Z');
  assert.equal(diffMinutes(overnight.checkOutUtc, overnight.checkInUtc), 480);

  assert.throws(() => resolveRequestedTimesUtc(DAY, '09:00', '09:00'), /must differ/);
});

test('submit schema is strict and rejects client-supplied identity/clock fields', () => {
  const valid = {
    requestType: 'COMPLETE_ATTENDANCE' as const,
    attendanceDate: DAY,
    checkInTime: '09:00',
    checkOutTime: '18:00',
    reason: 'Forgot to punch at the office gate',
  };
  const parsed = submitAttendanceRequestSchema.parse(valid);
  assert.equal(parsed.requestType, 'COMPLETE_ATTENDANCE');

  for (const extra of [
    { submittedAt: '2026-12-21T03:30:00.000Z' },
    { deviceClock: '2026-12-21T03:30:00.000Z' },
    { deviceUserId: 'ZK-1' },
    { employeeId: 'emp_other' },
  ]) {
    assert.equal(submitAttendanceRequestSchema.safeParse({ ...valid, ...extra }).success, false);
  }
  assert.equal(submitAttendanceRequestSchema.safeParse({ ...valid, checkInTime: '24:00' }).success, false);
  assert.equal(submitAttendanceRequestSchema.safeParse({ ...valid, attendanceDate: '2026-02-30' }).success, false);
  assert.equal(submitAttendanceRequestSchema.safeParse({ ...valid, reason: 'no' }).success, false);
  assert.equal(submitAttendanceRequestSchema.safeParse({ ...valid, requestType: 'MISSING_PUNCH' }).success, false);
  for (const type of ['MISSED_CHECK_IN', 'MISSED_CHECK_OUT', 'ATTENDANCE_CORRECTION'] as const) {
    assert.equal(submitAttendanceRequestSchema.safeParse({ ...valid, requestType: type }).success, true);
  }
});

test('decision schema enforces rejection reason and owner payroll-override rules', () => {
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'APPROVED' }).success, true);
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'REJECTED' }).success, false);
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'REJECTED', reason: '  ' }).success, false);
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'REJECTED', reason: 'Times mismatch' }).success, true);
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'REJECTED', reason: 'Times mismatch', payrollOverride: true }).success, false);
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'APPROVED', payrollOverride: true }).success, false);
  assert.equal(
    attendanceDecisionSchema.safeParse({ decision: 'APPROVED', payrollOverride: true, payrollOverrideReason: 'short' }).success,
    false,
  );
  assert.equal(
    attendanceDecisionSchema.safeParse({
      decision: 'APPROVED', payrollOverride: true, payrollOverrideReason: 'Owner approved post-payroll correction',
    }).success,
    true,
  );
  assert.equal(attendanceDecisionSchema.safeParse({ decision: 'APPROVED', approvedBy: 'x' }).success, false);
  assert.equal(
    attendanceDecisionSchema.safeParse({
      decision: 'APPROVED', approvedCheckInTime: '09:00', approvedCheckOutTime: '15:00',
    }).success,
    true,
  );
  assert.equal(
    attendanceDecisionSchema.safeParse({
      decision: 'APPROVED', approvedCheckInTime: '15:00', approvedCheckOutTime: '15:00',
    }).success,
    false,
  );
  assert.equal(
    attendanceDecisionSchema.safeParse({
      decision: 'REJECTED', reason: 'Times mismatch', approvedCheckOutTime: '15:00',
    }).success,
    false,
  );
});

test('list query schema validates filters and pagination bounds', () => {
  const defaults = attendanceListQuerySchema.parse({});
  assert.equal(defaults.page, 1);
  assert.equal(defaults.limit, 20);
  const filtered = attendanceListQuerySchema.parse({
    employee: 'Asha', status: 'PENDING', type: 'MISSED_CHECK_IN', date: DAY, page: '2', limit: '50',
  });
  assert.equal(filtered.page, 2);
  assert.equal(filtered.limit, 50);
  assert.equal(attendanceListQuerySchema.safeParse({ page: '0' }).success, false);
  assert.equal(attendanceListQuerySchema.safeParse({ limit: '101' }).success, false);
  assert.equal(attendanceListQuerySchema.safeParse({ status: 'EXPIRED' }).success, false);
  assert.equal(attendanceListQuerySchema.safeParse({ extra: 'x' }).success, false);
});

test('submission window computation skips off days, respects statuses and flags approaching/expired', () => {
  const shifts = [{
    id: 'shift-1', ...SHIFT, effectiveFrom: new Date('2026-01-01T00:00:00.000Z'), isActive: true,
  }];
  // 2026-12-22 21:30 IST: Mon 21 deadline in 11.5h (approaching), Tue 22 deadline in 35.5h, Sat 19 expired.
  const now = new Date('2026-12-22T16:00:00.000Z');
  const result = computeAttendanceWindows({
    employee: { shiftId: null, joiningDate: new Date('2026-01-01T00:00:00.000Z') },
    shifts,
    holidayKeys: new Set(['2026-12-25']),
    requests: [],
    now,
    fromKey: '2026-12-19',
    toKey: '2026-12-22',
  });
  assert.deepEqual(result.openWindows.map((w) => w.attendanceDate), ['2026-12-21', '2026-12-22']);
  assert.equal(result.openWindows[0].approaching, true);
  assert.equal(result.openWindows[0].remainingSeconds, 11.5 * 3600);
  assert.equal(result.openWindows[1].approaching, false);
  assert.equal(result.expiredWindows, 1);
  assert.equal(result.expired[0].attendanceDate, '2026-12-19');

  const withRequests = computeAttendanceWindows({
    employee: { shiftId: 'shift-1', joiningDate: new Date('2026-01-01T00:00:00.000Z') },
    shifts,
    holidayKeys: new Set(['2026-12-25']),
    requests: [
      { attendanceDate: istDateAsUtcDate('2026-12-21'), status: 'PENDING' },
      { attendanceDate: istDateAsUtcDate('2026-12-19'), status: 'APPROVED' },
    ],
    now,
    fromKey: '2026-12-19',
    toKey: '2026-12-22',
  });
  assert.deepEqual(withRequests.openWindows.map((w) => w.attendanceDate), ['2026-12-22']);
  assert.equal(withRequests.expiredWindows, 0);
});
