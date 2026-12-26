import { createBiometricAdapter, normalizePunchHash, type RawPunch } from './adapter.js';
import { getPrisma } from '../prisma.js';
import { enqueueIdempotent } from '../queues.js';
import { recordAudit } from '../audit.js';
import { logger } from '../logger.js';
import { AppError } from '../errors.js';
import { computeAttendanceDay } from '../attendance.js';
import {
  istDateAsUtcDate, istDateEndUtcExclusive, istDateKey, istDateStartUtc,
  previousIstDateKey, shiftWindowUtc,
} from '../time.js';

/** Called by the isolated `biometric-sync` worker; never in an HTTP request. */
export async function syncDevicePunches(deviceId: string): Promise<{ received: number; inserted: number }> {
  const prisma = getPrisma();
  const device = await prisma.device.findUnique({ where: { id: deviceId } });
  if (!device) throw AppError.notFound('Device not found');

  const run = await prisma.deviceSyncRun.create({
    data: { deviceId, status: 'RUNNING' },
    select: { id: true },
  });

  let adapter: ReturnType<typeof createBiometricAdapter> | null = null;
  try {
    adapter = createBiometricAdapter(device);
    const punches = await adapter.fetchPunches({ since: device.lastSyncAt ?? undefined });
    const rows = punches.map((p: RawPunch) => ({
      deviceId,
      deviceUserId: p.deviceUserId.trim().slice(0, 80),
      punchTsUtc: p.punchTsUtc,
      punchType: p.punchType?.slice(0, 40) ?? null,
      rawHash: normalizePunchHash(deviceId, p.deviceUserId, p.punchTsUtc, p.punchType),
    }));
    const created = rows.length
      ? await prisma.biometricRawEvent.createMany({ data: rows, skipDuplicates: true })
      : { count: 0 };

    const deviceUserIds = [...new Set(rows.map((r) => r.deviceUserId))];
    const employeeByDeviceUser = new Map<string, string>();
    if (deviceUserIds.length) {
      const mapped = await prisma.employee.findMany({
        where: { deviceUserId: { in: deviceUserIds }, deletedAt: null },
        select: { id: true, deviceUserId: true },
      });
      for (const e of mapped) if (e.deviceUserId) employeeByDeviceUser.set(e.deviceUserId, e.id);
    }

    // Candidate previous IST day only when an active overnight shift can span midnight.
    const activeShift = await prisma.shift.findFirst({
      where: { isActive: true }, orderBy: { effectiveFrom: 'desc' }, select: { startTime: true, endTime: true },
    });
    const hasOvernightShift = Boolean(activeShift && activeShift.startTime >= activeShift.endTime);

    // Enqueue one deterministic finalize job per (employee, candidate IST date).
    const exactPairs = new Set<string>();
    for (const r of rows) {
      const employeeId = employeeByDeviceUser.get(r.deviceUserId);
      if (!employeeId) continue;
      const day = istDateKey(r.punchTsUtc);
      exactPairs.add(`${employeeId}|${day}`);
      if (hasOvernightShift) exactPairs.add(`${employeeId}|${previousIstDateKey(day)}`);
    }

    for (const pair of exactPairs) {
      const [employeeId, dateKey] = pair.split('|');
      if (!employeeId || !dateKey) continue;
      await enqueueIdempotent('attendance-finalize', `finalize:${employeeId}:${dateKey}`, {
        idempotencyKey: `finalize:${employeeId}:${dateKey}`,
        payload: { employeeId, dateKey },
      });
    }

    await prisma.$transaction([
      prisma.device.update({ where: { id: deviceId }, data: { lastSyncAt: new Date(), status: 'ONLINE' } }),
      prisma.deviceSyncRun.update({
        where: { id: run.id },
        data: { status: 'OK', finishedAt: new Date(), receivedCount: rows.length, insertedCount: created.count },
      }),
    ]);
    logger.info({ deviceId, received: rows.length, inserted: created.count }, 'Biometric sync completed');
    return { received: rows.length, inserted: created.count };
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 300) : 'sync failed';
    await prisma.deviceSyncRun.update({
      where: { id: run.id },
      data: { status: 'FAILED', finishedAt: new Date(), error: message },
    }).catch(() => {});
    await prisma.device.update({ where: { id: deviceId }, data: { status: 'ERROR' } }).catch(() => {});
    throw err;
  } finally {
    await adapter?.close().catch(() => {});
  }
}

/** Recomputes a single AttendanceDay from immutable raw punch events. */
export async function finalizeAttendanceDay(employeeId: string, dateKey: string) {
  const prisma = getPrisma();
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, deletedAt: null },
    select: { id: true, deviceUserId: true },
  });
  if (!employee) return null;

  const workDate = istDateAsUtcDate(dateKey);
  const [shift, holiday] = await Promise.all([
    prisma.shift.findFirst({
      where: { isActive: true, effectiveFrom: { lte: workDate } },
      orderBy: { effectiveFrom: 'desc' },
    }),
    prisma.holiday.findUnique({ where: { date: workDate }, select: { id: true } }),
  ]);

  // Include the entire IST business day (plus overnight shift window) so punches
  // exactly at shift end and overtime outside the shift window are never dropped.
  let startUtc = istDateStartUtc(dateKey);
  let endExclusive = istDateEndUtcExclusive(dateKey);
  if (shift) {
    const window = shiftWindowUtc(shift, dateKey);
    if (window.startUtc < startUtc) startUtc = window.startUtc;
    if (window.endUtc >= endExclusive) endExclusive = new Date(window.endUtc.getTime() + 1);
  }

  const rawEvents = employee.deviceUserId
    ? await prisma.biometricRawEvent.findMany({
        where: {
          deviceUserId: employee.deviceUserId,
          punchTsUtc: { gte: startUtc, lt: endExclusive },
        },
        select: { punchTsUtc: true },
        orderBy: { punchTsUtc: 'asc' },
      })
    : [];

  const computed = computeAttendanceDay({
    dateKey,
    punchesUtc: rawEvents.map((e) => e.punchTsUtc),
    shift,
    isHoliday: Boolean(holiday),
  });

  const existing = await prisma.attendanceDay.findUnique({
    where: { employeeId_workDate: { employeeId, workDate } },
    select: { id: true, status: true, workedMinutes: true, isCorrected: true },
  });

  // HR-approved corrections take precedence over later raw device re-finalization.
  if (existing?.isCorrected) {
    return prisma.attendanceDay.findUniqueOrThrow({ where: { id: existing.id } });
  }

  const saved = await prisma.attendanceDay.upsert({
    where: { employeeId_workDate: { employeeId, workDate } },
    create: {
      employeeId, workDate,
      firstInUtc: computed.firstInUtc,
      lastOutUtc: computed.lastOutUtc,
      workedMinutes: computed.workedMinutes,
      overtimeMinutes: computed.overtimeMinutes,
      status: computed.status,
      source: 'biometric',
      finalizedAt: new Date(),
    },
    update: {
      firstInUtc: computed.firstInUtc,
      lastOutUtc: computed.lastOutUtc,
      workedMinutes: computed.workedMinutes,
      overtimeMinutes: computed.overtimeMinutes,
      status: computed.status,
      source: 'biometric',
      finalizedAt: new Date(),
    },
  });

  await recordAudit(prisma, {
    actorRole: 'WORKER',
    action: 'attendance_finalized',
    entityType: 'attendance_day',
    entityId: saved.id,
    before: existing ? { status: existing.status, workedMinutes: existing.workedMinutes } : undefined,
    after: { employeeId, dateKey, status: saved.status, workedMinutes: saved.workedMinutes, overtimeMinutes: saved.overtimeMinutes },
  });
  return saved;
}
