/**
 * India (Asia/Kolkata) business-time helpers.
 * IST is fixed UTC+05:30 with no DST, so calendar arithmetic is deterministic.
 * All instants remain UTC Date objects in Postgres; only boundaries convert.
 */

export const IST_OFFSET_MINUTES = 330;
const MINUTES_PER_DAY = 24 * 60;

/** Actual UTC instant corresponding to IST midnight of the given YYYY-MM-DD. */
export function istDateStartUtc(dateKey: string): Date {
  return new Date(new Date(`${dateKey}T00:00:00.000Z`).getTime() - IST_OFFSET_MINUTES * 60_000);
}

export function istDateEndUtcExclusive(dateKey: string): Date {
  return new Date(istDateStartUtc(dateKey).getTime() + MINUTES_PER_DAY * 60_000);
}

/**
 * Value to store in a PostgreSQL `@db.Date` column so the stored calendar date
 * equals the IST business date (Prisma serializes the UTC date component).
 */
export function istDateAsUtcDate(dateKey: string): Date {
  assertDateKey(dateKey);
  return new Date(`${dateKey}T00:00:00.000Z`);
}

export function assertDateKey(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new RangeError(`Invalid IST date key: ${value}`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  // Date.parse silently rolls over invalid calendar dates (e.g. 2026-02-30 → 2026-03-02).
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new RangeError(`Invalid IST date key: ${value}`);
  }
}

export function istDateKey(utc: Date): string {
  const shifted = new Date(utc.getTime() + IST_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(0, 10);
}

/** IST wall-clock time as HH:mm (24-hour), suitable for HTML time inputs and API resubmission. */
export function istTimeHm(utc: Date): string {
  const shifted = new Date(utc.getTime() + IST_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(11, 16);
}

/** 0 = Sunday .. 6 = Saturday, in IST calendar. */
export function istWeekday(dateKey: string): number {
  return new Date(`${dateKey}T00:00:00.000Z`).getUTCDay();
}

export function previousIstDateKey(dateKey: string): string {
  assertDateKey(dateKey);
  const d = new Date(`${dateKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function parseHm(value: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new RangeError(`Invalid HH:mm time: ${value}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

export function diffMinutes(later: Date, earlier: Date): number {
  return (later.getTime() - earlier.getTime()) / 60_000;
}

/** Inclusive of shift start, exclusive of shift end; handles overnight shifts. */
export function shiftWindowUtc(
  shift: { startTime: string; endTime: string },
  dateKey: string,
): { startUtc: Date; endUtc: Date; durationMinutes: number } {
  const startMin = parseHm(shift.startTime);
  const endMin = parseHm(shift.endTime);
  const durationMinutes = (endMin - startMin + MINUTES_PER_DAY) % MINUTES_PER_DAY || MINUTES_PER_DAY;
  const startUtc = new Date(istDateStartUtc(dateKey).getTime() + startMin * 60_000);
  return { startUtc, endUtc: new Date(startUtc.getTime() + durationMinutes * 60_000), durationMinutes };
}
