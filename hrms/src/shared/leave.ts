import type { LeaveStatus } from '@prisma/client';
import { AppError } from './errors.js';
import { istDateAsUtcDate, istDateKey, istWeekday } from './time.js';

export type LeaveActorKind = 'REQUESTER' | 'MANAGER' | 'HR';

export const LEAVE_TRANSITIONS: Record<LeaveStatus, { to: LeaveStatus; actors: LeaveActorKind[] }[]> = {
  PENDING: [
    { to: 'MANAGER_APPROVED', actors: ['MANAGER', 'HR'] },
    { to: 'REJECTED', actors: ['MANAGER', 'HR'] },
    { to: 'CANCELLED', actors: ['REQUESTER', 'HR'] },
  ],
  MANAGER_APPROVED: [
    { to: 'HR_APPROVED', actors: ['HR'] },
    { to: 'REJECTED', actors: ['HR'] },
    { to: 'CANCELLED', actors: ['REQUESTER', 'HR'] },
  ],
  HR_APPROVED: [{ to: 'CANCELLED', actors: ['REQUESTER', 'HR'] }],
  REJECTED: [],
  CANCELLED: [],
};

export function assertLeaveTransition(
  current: LeaveStatus,
  next: LeaveStatus,
  actorKind: LeaveActorKind,
): void {
  const rule = LEAVE_TRANSITIONS[current]?.find((t) => t.to === next);
  if (!rule) throw AppError.conflict(`Invalid leave transition ${current} -> ${next}`);
  if (!rule.actors.includes(actorKind)) throw AppError.forbidden('Not authorized for this leave transition');
}

/** Inclusive IST date range expansion; capped to prevent abusive queries. */
export function eachIstDate(fromKey: string, toKey: string): string[] {
  if (fromKey > toKey) throw AppError.badRequest('fromDate must not be after toDate');
  const out: string[] = [];
  let cursor = fromKey;
  for (let i = 0; i < 62; i++) {
    out.push(cursor);
    if (cursor === toKey) return out;
    cursor = nextIstDate(cursor);
  }
  throw AppError.badRequest('Leave range cannot exceed 62 days');
}

export function nextIstDate(dateKey: string): string {
  const d = istDateAsUtcDate(dateKey);
  const shifted = new Date(d.getTime() + 24 * 3600_000);
  return istDateKey(shifted);
}

/** Working days exclude HR-configurable weekly offs and holidays (IST business dates). */
export function countWorkingLeaveDays(input: {
  fromKey: string;
  toKey: string;
  weeklyOffDays: number[];
  holidayDates: string[];
}): number {
  const holidays = new Set(input.holidayDates.map((d) => istDateKey(istDateAsUtcDate(d))));
  let count = 0;
  for (const day of eachIstDate(input.fromKey, input.toKey)) {
    if (input.weeklyOffDays.includes(istWeekday(day))) continue;
    if (holidays.has(day)) continue;
    count += 1;
  }
  return count;
}

/** Adjacent overlapping ranges share at least one IST date. */
export function rangesOverlap(a: { from: string; to: string }, b: { from: string; to: string }): boolean {
  return a.from <= b.to && b.from <= a.to;
}
