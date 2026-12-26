import test from 'node:test';
import assert from 'node:assert/strict';
import { assertLeaveTransition, countWorkingLeaveDays, eachIstDate, rangesOverlap } from '../src/shared/leave.js';

test('leave state machine enforces two-stage approval, rejection and cancellation', () => {
  assert.doesNotThrow(() => assertLeaveTransition('PENDING', 'MANAGER_APPROVED', 'MANAGER'));
  assert.doesNotThrow(() => assertLeaveTransition('MANAGER_APPROVED', 'HR_APPROVED', 'HR'));
  assert.doesNotThrow(() => assertLeaveTransition('HR_APPROVED', 'CANCELLED', 'REQUESTER'));
  assert.doesNotThrow(() => assertLeaveTransition('PENDING', 'REJECTED', 'HR'));

  assert.throws(() => assertLeaveTransition('PENDING', 'HR_APPROVED', 'HR'), /Invalid leave transition/);
  assert.throws(() => assertLeaveTransition('MANAGER_APPROVED', 'HR_APPROVED', 'MANAGER'), /Not authorized/);
  assert.throws(() => assertLeaveTransition('HR_APPROVED', 'REJECTED', 'HR'), /Invalid leave transition/);
  assert.throws(() => assertLeaveTransition('CANCELLED', 'HR_APPROVED', 'HR'), /Invalid leave transition/);
});

test('working-day count excludes weekly offs and holidays in IST, capped at 62 days', () => {
  // 2026-12-21 Mon .. 2026-12-27 Sun: Sunday weekly off + 2026-12-25 holiday → 5 working days.
  assert.equal(countWorkingLeaveDays({
    fromKey: '2026-12-21', toKey: '2026-12-27',
    weeklyOffDays: [0], holidayDates: ['2026-12-25'],
  }), 5);
  assert.equal(eachIstDate('2026-12-21', '2026-12-23').length, 3);
  assert.throws(() => eachIstDate('2026-12-28', '2026-12-21'), /fromDate must not be after toDate/);
  assert.throws(() => eachIstDate('2026-01-01', '2026-06-01'), /cannot exceed 62 days/);
  assert.equal(rangesOverlap({ from: '2026-12-21', to: '2026-12-23' }, { from: '2026-12-23', to: '2026-12-25' }), true);
  assert.equal(rangesOverlap({ from: '2026-12-21', to: '2026-12-22' }, { from: '2026-12-24', to: '2026-12-25' }), false);
});
