import test from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import {
  assertPayrollPeriod, calculateStatutory, computePayrollItem,
  statutoryConfigSchema, workingDaysInPeriod,
} from '../src/shared/payroll.js';
import { assertPayrollTransition, type Actor } from '../src/shared/rbac.js';

const D = Prisma.Decimal;

test('payroll period validates YYYY-MM and uses IST month boundaries', () => {
  const p = assertPayrollPeriod('2026-12');
  assert.equal(p.startKey, '2026-12-01');
  assert.equal(p.endKey, '2026-12-31');
  assert.equal(p.startUtc.toISOString(), '2026-11-30T18:30:00.000Z');
  assert.equal(p.endExclusiveUtc.toISOString(), '2026-12-31T18:30:00.000Z');
  assert.throws(() => assertPayrollPeriod('2026-13'), /YYYY-MM/);
  assert.throws(() => assertPayrollPeriod('2026-12-01'), /YYYY-MM/);
});

test('statutory config is validated fail-closed (no hardcoded rates)', () => {
  assert.equal(statutoryConfigSchema.safeParse({ mode: 'RATE', base: 'BASIC' }).success, false);
  assert.equal(statutoryConfigSchema.safeParse({ mode: 'SLAB', base: 'GROSS', slabs: [] }).success, false);
  assert.equal(statutoryConfigSchema.safeParse({
    mode: 'SLAB', base: 'GROSS',
    slabs: [{ upTo: 5000, ratePercent: 0 }, { upTo: 3000, ratePercent: 5 }],
  }).success, false);
  assert.equal(statutoryConfigSchema.safeParse({
    mode: 'RATE', base: 'BASIC', ratePercent: 12, wageCeiling: 15000, employeeSharePercent: 100,
  }).success, true);
});

test('statutory RATE and SLAB deductions use Decimal paise rounding', () => {
  const rate = statutoryConfigSchema.parse({ mode: 'RATE', base: 'BASIC', ratePercent: 12, wageCeiling: 10000 });
  assert.equal(calculateStatutory(rate, { basic: new D('12345.67'), gross: new D('20000') }).toString(), '1200');

  const shared = statutoryConfigSchema.parse({
    mode: 'RATE', base: 'GROSS', ratePercent: 10, employeeSharePercent: 75,
  });
  assert.equal(calculateStatutory(shared, { basic: new D('10000'), gross: new D('15000') }).toString(), '1125');

  const slab = statutoryConfigSchema.parse({
    mode: 'SLAB', base: 'GROSS',
    slabs: [{ upTo: 10000, ratePercent: 0 }, { upTo: 20000, ratePercent: 5 }, { upTo: null, ratePercent: 10 }],
    flatAmount: 200,
  });
  // 25000 → 0*10000 + 5%*10000 + 10%*5000 + 200 = 1200
  assert.equal(calculateStatutory(slab, { basic: new D('10000'), gross: new D('25000') }).toString(), '1200');
});

test('computePayrollItem computes Decimal earnings, LOP, overtime, incentives and net pay', () => {
  // 20 working days, 18 paid (2 LOP days), 60 overtime minutes, 2 completed tasks, 500 advance.
  const result = computePayrollItem({
    structure: {
      basic: '30000', hra: '6000', allowances: '4000',
      incentiveRateJson: { perCompletedTask: 250, overtimeMultiplier: 1.5 },
    },
    paidDays: 18,
    totalWorkingDays: 20,
    overtimeMinutes: 60,
    completedTasks: 2,
    advances: '500',
    statutoryRules: [{
      code: 'TEST_PF',
      configJson: { mode: 'RATE', base: 'BASIC', ratePercent: 12, employeeSharePercent: 100 },
    }],
  });
  // fixed = 40000; LOP = 40000*2/20 = 4000; hourlyRate = 40000/(20*8)=250;
  // overtime = 250*(60/60)*1.5 = 375; incentives = 500; gross = 40875;
  // statutory = 3600; deductions = 4000 + 3600 + 500 = 8100; net = 32775
  assert.equal(result.unpaidLeave.toString(), '4000');
  assert.equal(result.overtime.toString(), '375');
  assert.equal(result.incentives.toString(), '500');
  assert.equal(result.statutory.toString(), '3600');
  assert.equal(result.deductions.toString(), '8100');
  assert.equal(result.netPay.toString(), '32775');
  assert.deepEqual(result.breakdown.statutoryBreakdown, [{ code: 'TEST_PF', amount: '3600.00' }]);
});

test('computePayrollItem fails closed on invalid inputs or negative net pay', () => {
  assert.throws(() => computePayrollItem({
    structure: { basic: '1000', hra: '0', allowances: '0' },
    paidDays: 21, totalWorkingDays: 20, overtimeMinutes: 0, completedTasks: 0,
    advances: '0', statutoryRules: [],
  }), /Invalid paidDays/);
  assert.throws(() => computePayrollItem({
    structure: { basic: '1000', hra: '0', allowances: '0' },
    paidDays: 0, totalWorkingDays: 20, overtimeMinutes: 0, completedTasks: 0,
    advances: '50000', statutoryRules: [],
  }), /Net pay is negative/);
});

test('workingDaysInPeriod excludes weekly offs and holidays in IST', () => {
  const days = workingDaysInPeriod({
    startKey: '2026-12-21', endKey: '2026-12-27',
    weeklyOffDays: [0], holidayKeys: ['2026-12-25'],
  });
  assert.deepEqual(days, ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-26']);
});

test('payroll reversal is Owner-only and terminal', () => {
  const owner: Actor = { userId: 'u1', email: 'o@x.com', fullName: 'Owner', employeeId: null, mfaEnabled: true, grants: [{ role: 'SUPER_ADMIN', scopeDepartmentId: null }] };
  const hr: Actor = { userId: 'u2', email: 'h@x.com', fullName: 'HR', employeeId: null, mfaEnabled: true, grants: [{ role: 'HR_ADMIN', scopeDepartmentId: null }] };
  const mgr: Actor = { userId: 'u3', email: 'm@x.com', fullName: 'Mgr', employeeId: 'e1', mfaEnabled: true, grants: [{ role: 'MANAGER', scopeDepartmentId: 'd1' }] };
  assert.throws(() => assertPayrollTransition('LOCKED', 'REVERSED', mgr), /Not authorized/);
  assert.throws(() => assertPayrollTransition('LOCKED', 'REVERSED', hr), /Not authorized/);
  assert.doesNotThrow(() => assertPayrollTransition('LOCKED', 'REVERSED', owner));
  assert.throws(() => assertPayrollTransition('REVERSED', 'DRAFT', owner), /Invalid payroll/);
});
