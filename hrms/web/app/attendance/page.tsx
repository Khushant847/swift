'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface AttendanceDay {
  id: string;
  employeeId: string;
  workDate: string;
  status: string;
  workedMinutes: number;
  overtimeMinutes: number;
  source: string;
  isCorrected: boolean;
  firstInUtc: string | null;
  lastOutUtc: string | null;
}
interface Shift { id: string; name: string; startTime: string; endTime: string; graceMinutes: number; weeklyOffDays: number[] }
interface Holiday { id: string; name: string; date: string; isPaid: boolean }
interface Device { id: string; name: string; model: string | null; firmware: string | null; status: string; lastSyncAt: string | null }
interface Correction {
  id: string; status: string; reason: string; proposedJson: { dateKey?: string; status?: string };
  attendanceDayId: string; createdAt: string;
}

const STATUSES = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LATE', 'EARLY_DEPARTURE', 'WEEKLY_OFF', 'HOLIDAY', 'MISSING_PUNCH'];

export default function AttendancePage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const canWrite = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const [days, setDays] = useState<AttendanceDay[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [corrections, setCorrections] = useState<Correction[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shiftForm, setShiftForm] = useState({ name: '', startTime: '09:00', endTime: '18:00', effectiveFrom: '' });
  const [holidayForm, setHolidayForm] = useState({ name: '', date: '' });
  const [deviceForm, setDeviceForm] = useState({ name: '', model: '', firmware: '' });
  const [correctionForm, setCorrectionForm] = useState({
    employeeId: '', dateKey: '', reason: '', status: 'PRESENT', workedMinutes: 480,
  });

  const load = useCallback(async () => {
    try {
      const [d, s, h, c] = await Promise.all([
        apiFetch<AttendanceDay[]>('/attendance/days'),
        apiFetch<Shift[]>('/attendance/shifts'),
        apiFetch<Holiday[]>('/attendance/holidays'),
        apiFetch<Correction[]>('/attendance/corrections'),
      ]);
      setDays(d);
      setShifts(s);
      setHolidays(h);
      setCorrections(c);
      if (canWrite) setDevices(await apiFetch<Device[]>('/attendance/devices'));
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load attendance');
    }
  }, [canWrite]);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

  async function post(path: string, body: unknown, okMessage: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(path, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(body),
      });
      setNotice(okMessage);
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function onShift(e: FormEvent) {
    e.preventDefault();
    await post('/attendance/shifts', { ...shiftForm, graceMinutes: 15, breakMinutes: 60, weeklyOffDays: [0] }, 'Shift saved');
    setShiftForm({ name: '', startTime: '09:00', endTime: '18:00', effectiveFrom: '' });
  }

  async function onHoliday(e: FormEvent) {
    e.preventDefault();
    await post('/attendance/holidays', holidayForm, 'Holiday saved');
    setHolidayForm({ name: '', date: '' });
  }

  async function onDevice(e: FormEvent) {
    e.preventDefault();
    await post('/attendance/devices', deviceForm, 'Device registered (no protocol/SDK configured yet)');
    setDeviceForm({ name: '', model: '', firmware: '' });
  }

  async function onCorrection(e: FormEvent) {
    e.preventDefault();
    await post('/attendance/corrections', {
      employeeId: correctionForm.employeeId || user?.employee?.id,
      dateKey: correctionForm.dateKey,
      reason: correctionForm.reason,
      proposed: { status: correctionForm.status, workedMinutes: Number(correctionForm.workedMinutes), overtimeMinutes: 0 },
    }, 'Correction request submitted for approval');
    setCorrectionForm((f) => ({ ...f, dateKey: '', reason: '' }));
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Attendance">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">Attendance days (IST, authorized scope)</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Date</th><th className="px-5 py-3">Employee</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Worked</th><th className="px-5 py-3">Source</th></tr>
            </thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.id} className="border-t border-navy/5">
                  <td className="px-5 py-3 font-medium">{d.workDate.slice(0, 10)}</td>
                  <td className="px-5 py-3 font-mono text-xs">{d.employeeId.slice(0, 8)}…</td>
                  <td className="px-5 py-3">{d.status}{d.isCorrected ? ' (corrected)' : ''}</td>
                  <td className="px-5 py-3">{d.workedMinutes} min</td>
                  <td className="px-5 py-3">{d.source}</td>
                </tr>
              ))}
              {!days.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No attendance records yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-navy">Request a correction</h2>
        <p className="mt-1 text-xs text-navy/60">Requests stay PENDING until an HR Admin approves; approved corrections are protected from raw re-finalization.</p>
        <form onSubmit={onCorrection} className="mt-4 grid gap-3 sm:grid-cols-2">
          {canWrite ? <input aria-label="Employee ID" className="input" placeholder="Employee ID (blank = self)" value={correctionForm.employeeId} onChange={(e) => setCorrectionForm({ ...correctionForm, employeeId: e.target.value })} /> : null}
          <input aria-label="Date" type="date" required className="input" value={correctionForm.dateKey} onChange={(e) => setCorrectionForm({ ...correctionForm, dateKey: e.target.value })} />
          <select aria-label="Proposed status" className="input" value={correctionForm.status} onChange={(e) => setCorrectionForm({ ...correctionForm, status: e.target.value })}>
            {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <input aria-label="Worked minutes" type="number" min={0} max={1440} className="input" value={correctionForm.workedMinutes} onChange={(e) => setCorrectionForm({ ...correctionForm, workedMinutes: Number(e.target.value) })} />
          <input aria-label="Reason" required minLength={5} maxLength={500} className="input sm:col-span-2" placeholder="Reason for correction" value={correctionForm.reason} onChange={(e) => setCorrectionForm({ ...correctionForm, reason: e.target.value })} />
          <button type="submit" disabled={busy} className="btn-primary">Submit request</button>
        </form>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-navy">Correction queue</h2>
        {corrections.length ? (
          <ul className="mt-3 space-y-2 text-xs">
            {corrections.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-ice/60 px-3 py-2">
                <span><strong>{c.status}</strong> · {c.proposedJson.dateKey ?? '—'} · {c.proposedJson.status ?? '—'} · {c.reason}</span>
                {canWrite && c.status === 'PENDING' ? (
                  <span className="flex gap-2">
                    <button type="button" disabled={busy} onClick={() => void post(`/attendance/corrections/${c.id}/decision`, { decision: 'APPROVED' }, 'Correction approved')} className="btn-primary !px-2.5 !py-1 text-xs">Approve</button>
                    <button type="button" disabled={busy} onClick={() => void post(`/attendance/corrections/${c.id}/decision`, { decision: 'REJECTED' }, 'Correction rejected')} className="btn-secondary !px-2.5 !py-1 text-xs">Reject</button>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : <p className="mt-2 text-xs text-navy/60">No correction requests.</p>}
      </section>

      {canWrite ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="card p-5">
            <h2 className="text-sm font-semibold text-navy">Shift policy (IST)</h2>
            <p className="mt-1 text-xs text-navy/60">Active shifts: {shifts.length}. Holiday policy: Holiday &gt; Weekly Off &gt; Half-day &gt; Late &gt; Early Departure &gt; Present.</p>
            <form onSubmit={onShift} className="mt-3 grid gap-2 sm:grid-cols-2">
              <input aria-label="Shift name" required className="input" placeholder="Shift name" value={shiftForm.name} onChange={(e) => setShiftForm({ ...shiftForm, name: e.target.value })} />
              <input aria-label="Effective from" type="date" required className="input" value={shiftForm.effectiveFrom} onChange={(e) => setShiftForm({ ...shiftForm, effectiveFrom: e.target.value })} />
              <input aria-label="Start time" type="time" required className="input" value={shiftForm.startTime} onChange={(e) => setShiftForm({ ...shiftForm, startTime: e.target.value })} />
              <input aria-label="End time" type="time" required className="input" value={shiftForm.endTime} onChange={(e) => setShiftForm({ ...shiftForm, endTime: e.target.value })} />
              <button type="submit" disabled={busy} className="btn-primary">Save shift</button>
            </form>
            <form onSubmit={onHoliday} className="mt-4 grid gap-2 sm:grid-cols-2">
              <input aria-label="Holiday name" required className="input" placeholder="Holiday name" value={holidayForm.name} onChange={(e) => setHolidayForm({ ...holidayForm, name: e.target.value })} />
              <input aria-label="Holiday date" type="date" required className="input" value={holidayForm.date} onChange={(e) => setHolidayForm({ ...holidayForm, date: e.target.value })} />
              <button type="submit" disabled={busy} className="btn-secondary">Add holiday</button>
            </form>
          </section>

          <section className="card p-5">
            <h2 className="text-sm font-semibold text-navy">Biometric devices (worker-only polling)</h2>
            <p className="mt-1 text-xs text-navy/60">Default adapter is <code>none</code>; no ZKTeco protocol/SDK is assumed until model and firmware are confirmed.</p>
            {devices.length ? (
              <ul className="mt-3 space-y-2 text-xs">
                {devices.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-2 rounded-lg bg-ice/60 px-3 py-2">
                    <span><strong>{d.name}</strong> · {d.model ?? 'unspecified'} · {d.status}</span>
                    <button type="button" disabled={busy} onClick={() => void post(`/attendance/devices/${d.id}/sync`, {}, 'Sync queued')} className="btn-secondary !px-2.5 !py-1 text-xs">Queue sync</button>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-2 text-xs text-navy/60">No devices registered.</p>}
            <form onSubmit={onDevice} className="mt-4 grid gap-2 sm:grid-cols-3">
              <input aria-label="Device name" required className="input" placeholder="Device name" value={deviceForm.name} onChange={(e) => setDeviceForm({ ...deviceForm, name: e.target.value })} />
              <input aria-label="Device model" className="input" placeholder="Model" value={deviceForm.model} onChange={(e) => setDeviceForm({ ...deviceForm, model: e.target.value })} />
              <input aria-label="Firmware" className="input" placeholder="Firmware" value={deviceForm.firmware} onChange={(e) => setDeviceForm({ ...deviceForm, firmware: e.target.value })} />
              <button type="submit" disabled={busy} className="btn-secondary">Register device</button>
            </form>
          </section>
        </div>
      ) : null}
    </Shell>
  );
}
