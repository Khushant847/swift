import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError } from './errors.js';
import { assertDateKey, istDateStartUtc } from './time.js';

const D = Prisma.Decimal;
const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export type Money = Prisma.Decimal;

/** Half-up rounding to exactly 2 decimal places (paise). Prisma.Decimal.round() uses significant digits. */
export function money(value: Prisma.Decimal.Value): Money {
  const d = new D(value);
  if (!d.isFinite() || d.greaterThan('1000000000000')) throw AppError.badRequest('Invalid monetary amount');
  return d.toDecimalPlaces(2, D.ROUND_HALF_UP);
}

export function nonNegativeMoney(value: unknown, label: string): Money {
  if (value === null || value === undefined || typeof value === 'boolean' ||
      (typeof value !== 'number' && typeof value !== 'string' && !(value instanceof D))) {
    throw AppError.badRequest(`${label} must be a non-negative amount`);
  }
  let d: Money;
  try {
    d = new D(value as Prisma.Decimal.Value);
  } catch {
    throw AppError.badRequest(`${label} must be a non-negative amount`);
  }
  if (!d.isFinite() || d.lessThan(0)) throw AppError.badRequest(`${label} must be a non-negative amount`);
  return money(d);
}

export function assertPayrollPeriod(periodMonth: string) {
  const match = PERIOD_RE.exec(periodMonth);
  if (!match) throw AppError.badRequest('periodMonth must be YYYY-MM');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const startKey = `${periodMonth}-01`;
  const nextMonth = new Date(Date.UTC(year, month, 1));
  const nextKey = nextMonth.toISOString().slice(0, 10);
  assertDateKey(nextKey);
  const endKey = new Date(nextMonth.getTime() - 86_400_000).toISOString().slice(0, 10);
  return {
    periodMonth,
    year,
    month,
    startKey,
    endKey,
    startUtc: istDateStartUtc(startKey),
    endExclusiveUtc: istDateStartUtc(nextKey),
  };
}

const slabSchema = z.object({
  upTo: z.number().finite().positive().nullable(), // null = no upper cap
  ratePercent: z.number().min(0).max(100),
}).strict();

/** Statutory rules are config-driven and versioned; no statutory rate is hardcoded. */
export const statutoryConfigSchema = z.object({
  mode: z.enum(['RATE', 'SLAB']),
  base: z.enum(['BASIC', 'GROSS']),
  ratePercent: z.number().min(0).max(100).optional(),
  wageCeiling: z.number().min(0).finite().optional(),
  employeeSharePercent: z.number().min(0).max(100).default(100),
  flatAmount: z.number().min(0).finite().optional(),
  slabs: z.array(slabSchema).min(1).max(20).optional(),
}).strict().superRefine((cfg, ctx) => {
  if (cfg.mode === 'RATE' && cfg.ratePercent === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'RATE mode requires ratePercent' });
  }
  if (cfg.mode === 'SLAB') {
    if (!cfg.slabs?.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'SLAB mode requires slabs' });
    } else {
      let prev = 0;
      for (let i = 0; i < cfg.slabs.length; i++) {
        const s = cfg.slabs[i]!;
        if (s.upTo !== null && s.upTo <= prev) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'slabs must be strictly increasing' });
          break;
        }
        prev = s.upTo ?? Number.POSITIVE_INFINITY;
      }
    }
  } else if (cfg.slabs) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'slabs are only valid in SLAB mode' });
  }
});

export type StatutoryConfig = z.infer<typeof statutoryConfigSchema>;

export const compensationConfigSchema = z.object({
  perCompletedTask: z.number().min(0).max(100000).default(0),
  overtimeMultiplier: z.number().min(1).max(3).default(1),
}).strict();

export function parseCompensationConfig(json: unknown) {
  return compensationConfigSchema.parse(json ?? {});
}

/** Fail-closed deterministic statutory deduction from a versioned, approved rule config. */
export function calculateStatutory(
  config: StatutoryConfig,
  base: { basic: Money; gross: Money },
): Money {
  let amount = config.base === 'BASIC' ? base.basic : base.gross;
  if (config.wageCeiling !== undefined) {
    amount = Prisma.Decimal.min(amount, money(config.wageCeiling));
  }
  let deduction = new D(0);
  if (config.mode === 'RATE') {
    if (config.ratePercent === undefined) throw AppError.badRequest('Invalid statutory RATE rule');
    deduction = amount.mul(config.ratePercent).div(100);
  } else {
    if (!config.slabs?.length) throw AppError.badRequest('Invalid statutory SLAB rule');
    let floor = new D(0);
    for (const slab of config.slabs) {
      const cap = slab.upTo === null ? amount : Prisma.Decimal.min(amount, money(slab.upTo));
      const slice = Prisma.Decimal.max(new D(0), cap.minus(floor));
      deduction = deduction.plus(slice.mul(slab.ratePercent).div(100));
      floor = slab.upTo === null ? amount : cap;
    }
    if (config.flatAmount !== undefined) deduction = deduction.plus(money(config.flatAmount));
  }
  deduction = deduction.mul(config.employeeSharePercent).div(100);
  return money(Prisma.Decimal.max(new D(0), deduction));
}

export interface PayrollComputeInput {
  structure: {
    basic: Prisma.Decimal.Value;
    hra: Prisma.Decimal.Value;
    allowances: Prisma.Decimal.Value;
    incentiveRateJson?: unknown;
  };
  paidDays: number;
  totalWorkingDays: number;
  overtimeMinutes: number;
  completedTasks: number;
  advances: Prisma.Decimal.Value;
  statutoryRules: { code: string; configJson: unknown }[];
}

export interface PayrollComputed {
  basic: Money;
  hra: Money;
  allowances: Money;
  incentives: Money;
  overtime: Money;
  deductions: Money;
  advances: Money;
  unpaidLeave: Money;
  statutory: Money;
  netPay: Money;
  breakdown: Record<string, unknown>;
}

/** Pure Decimal payroll calculator. All amounts rounded once to paise; no floats in money fields. */
export function computePayrollItem(input: PayrollComputeInput): PayrollComputed {
  const { totalWorkingDays, paidDays, overtimeMinutes, completedTasks } = input;
  if (!Number.isInteger(totalWorkingDays) || totalWorkingDays <= 0 || totalWorkingDays > 31) {
    throw AppError.badRequest('Invalid totalWorkingDays for payroll period');
  }
  if (!Number.isFinite(paidDays) || paidDays < 0 || paidDays > totalWorkingDays) {
    throw AppError.badRequest('Invalid paidDays for payroll period');
  }
  if (!Number.isFinite(overtimeMinutes) || overtimeMinutes < 0 || overtimeMinutes > 24 * 60 * 31) {
    throw AppError.badRequest('Invalid overtimeMinutes');
  }
  if (!Number.isInteger(completedTasks) || completedTasks < 0 || completedTasks > 1000) {
    throw AppError.badRequest('Invalid completedTasks count');
  }

  const basic = nonNegativeMoney(input.structure.basic, 'basic');
  const hra = nonNegativeMoney(input.structure.hra, 'hra');
  const allowances = nonNegativeMoney(input.structure.allowances, 'allowances');
  const advances = nonNegativeMoney(input.advances, 'advances');
  const fixed = basic.plus(hra).plus(allowances);
  const comp = parseCompensationConfig(input.structure.incentiveRateJson);

  const unpaidLeave = money(fixed.mul(totalWorkingDays - paidDays).div(totalWorkingDays));
  const incentives = money(new D(comp.perCompletedTask).mul(completedTasks));
  const hourlyRate = money(fixed.div(totalWorkingDays * 8));
  const overtime = money(hourlyRate.mul(overtimeMinutes).div(60).mul(comp.overtimeMultiplier));
  const gross = money(fixed.plus(incentives).plus(overtime));

  const statutoryBreakdown = input.statutoryRules.map((rule) => {
    const cfg = statutoryConfigSchema.parse(rule.configJson);
    return { code: rule.code, amount: calculateStatutory(cfg, { basic, gross }).toFixed(2) };
  });
  const statutory = money(statutoryBreakdown.reduce((sum, r) => sum.plus(r.amount), new D(0)));
  const deductions = money(unpaidLeave.plus(statutory).plus(advances));
  const netPay = money(gross.minus(deductions));
  if (netPay.lessThan(0)) throw AppError.conflict('Net pay is negative; review deductions and advances');

  return {
    basic, hra, allowances, incentives, overtime,
    deductions, advances, unpaidLeave, statutory, netPay,
    breakdown: {
      paidDays,
      totalWorkingDays,
      overtimeMinutes,
      completedTasks,
      perCompletedTask: comp.perCompletedTask,
      overtimeMultiplier: comp.overtimeMultiplier,
      hourlyRate: hourlyRate.toString(),
      gross: gross.toString(),
      statutoryBreakdown,
    },
  };
}

/** Month weekdays minus active shift weekly-off days and configured holidays (IST). */
export function workingDaysInPeriod(input: {
  startKey: string;
  endKey: string;
  weeklyOffDays: number[];
  holidayKeys: string[];
}): string[] {
  const holidays = new Set(input.holidayKeys);
  const out: string[] = [];
  const cursor = new Date(`${input.startKey}T00:00:00.000Z`);
  const end = new Date(`${input.endKey}T00:00:00.000Z`);
  while (cursor <= end) {
    const key = cursor.toISOString().slice(0, 10);
    const weekday = cursor.getUTCDay();
    if (!input.weeklyOffDays.includes(weekday) && !holidays.has(key)) out.push(key);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}
