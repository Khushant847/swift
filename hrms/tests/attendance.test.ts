import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDateKey, diffMinutes, istDateAsUtcDate, istDateEndUtcExclusive,
  istDateKey, istDateStartUtc, istWeekday, parseHm, shiftWindowUtc,
} from '../src/shared/time.js';
import { computeAttendanceDay, type ShiftLike } from '../src/shared/attendance.js';
import { createBiometricAdapter, normalizePunchHash, registerBiometricAdapter } from '../src/shared/biometric/adapter.js';
import { env } from '../src/shared/config.js';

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
  assert.equal(istWeekday(DAY), 1); // Monday
  assert.equal(istDateAsUtcDate(DAY).toISOString(), '2026-12-21T00:00:00.000Z');
  assert.throws(() => assertDateKey('2026-02-30'), RangeError);
  assert.throws(() => parseHm('24:00'), RangeError);

  const overnight = shiftWindowUtc({ startTime: '22:00', endTime: '06:00' }, DAY);
  assert.equal(overnight.durationMinutes, 480);
  assert.equal(overnight.startUtc.toISOString(), '2026-12-21T16:30:00.000Z');
  assert.equal(overnight.endUtc.toISOString(), '2026-12-22T00:30:00.000Z');
});

test('attendance policy priority: Holiday > Weekly Off > Absent/Missing Punch > Half-day > Late > Early > Present', () => {
  const fullDay = [at(DAY, '09:00'), at(DAY, '18:00')];
  assert.equal(computeAttendanceDay({ dateKey: DAY, punchesUtc: fullDay, shift: SHIFT, isHoliday: true }).status, 'HOLIDAY');
  assert.equal(computeAttendanceDay({ dateKey: '2026-12-20', punchesUtc: fullDay, shift: SHIFT, isHoliday: false }).status, 'WEEKLY_OFF');
  assert.equal(computeAttendanceDay({ dateKey: DAY, punchesUtc: [], shift: SHIFT, isHoliday: false }).status, 'ABSENT');
  assert.equal(computeAttendanceDay({ dateKey: DAY, punchesUtc: [at(DAY, '09:00')], shift: SHIFT, isHoliday: false }).status, 'MISSING_PUNCH');
  assert.equal(computeAttendanceDay({ dateKey: DAY, punchesUtc: [at(DAY, '09:00'), at(DAY, '12:00')], shift: SHIFT, isHoliday: false }).status, 'HALF_DAY');
  assert.equal(computeAttendanceDay({ dateKey: DAY, punchesUtc: [at(DAY, '09:30'), at(DAY, '18:00')], shift: SHIFT, isHoliday: false }).status, 'LATE');
  assert.equal(computeAttendanceDay({ dateKey: DAY, punchesUtc: [at(DAY, '09:00'), at(DAY, '17:00')], shift: SHIFT, isHoliday: false }).status, 'EARLY_DEPARTURE');
  const present = computeAttendanceDay({ dateKey: DAY, punchesUtc: fullDay, shift: SHIFT, isHoliday: false });
  assert.equal(present.status, 'PRESENT');
  assert.equal(present.workedMinutes, 480); // 540 min - 60 break
  assert.equal(present.overtimeMinutes, 0);
});

test('holiday/weekly-off recorded work is counted as overtime', () => {
  const result = computeAttendanceDay({
    dateKey: DAY, punchesUtc: [at(DAY, '09:00'), at(DAY, '13:00')], shift: SHIFT, isHoliday: true,
  });
  assert.equal(result.status, 'HOLIDAY');
  assert.equal(result.workedMinutes, 180);
  assert.equal(result.overtimeMinutes, 180);
});

test('biometric adapter registry fails closed when no vendor adapter is registered', async () => {
  const original = env.HRMS_BIOMETRIC_ADAPTER;
  env.HRMS_BIOMETRIC_ADAPTER = 'none';
  try {
    const noop = createBiometricAdapter({ id: 'd1', name: 'D1', model: 'Unknown ZK', firmware: null, lanHost: null });
    assert.equal(noop.model, 'none');
    assert.deepEqual(await noop.fetchPunches({}), []);
    await noop.close();
  } finally {
    env.HRMS_BIOMETRIC_ADAPTER = original;
  }
  env.HRMS_BIOMETRIC_ADAPTER = 'unknown-vendor';
  try {
    assert.throws(
      () => createBiometricAdapter({ id: 'd1', name: 'D1', model: 'ZK-X', firmware: null, lanHost: null }),
      /No biometric adapter registered/,
    );
  } finally {
    env.HRMS_BIOMETRIC_ADAPTER = original;
  }
});

test('normalized punch hash is deterministic and distinguishes device, user, time and type', async () => {
  const ts = new Date('2026-12-21T03:30:00.000Z');
  const base = normalizePunchHash('dev-1', ' EMP-101 ', ts, 'in');
  assert.equal(base, normalizePunchHash('dev-1', 'EMP-101', ts, 'IN'));
  assert.notEqual(base, normalizePunchHash('dev-2', 'EMP-101', ts, 'in'));
  assert.notEqual(base, normalizePunchHash('dev-1', 'EMP-102', ts, 'in'));
  assert.notEqual(base, normalizePunchHash('dev-1', 'EMP-101', new Date(ts.getTime() + 1000), 'in'));
  assert.notEqual(base, normalizePunchHash('dev-1', 'EMP-101', ts, 'out'));
  assert.equal(base.length, 64);

  // Custom vendor adapters can be registered without changing core code.
  registerBiometricAdapter('test-vendor', (device) => ({
    model: device.model ?? 'test-vendor',
    fetchPunches: async () => [],
    close: async () => {},
  }));
  const previous = env.HRMS_BIOMETRIC_ADAPTER;
  env.HRMS_BIOMETRIC_ADAPTER = 'test-vendor';
  try {
    const adapter = createBiometricAdapter({ id: 'd2', name: 'D2', model: 'Test-Vendor', firmware: '1.0', lanHost: null });
    assert.equal(adapter.model, 'Test-Vendor');
    await adapter.close();
  } finally {
    env.HRMS_BIOMETRIC_ADAPTER = previous;
  }
});
