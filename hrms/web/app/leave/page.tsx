'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface LeaveType { id: string; name: string; isPaid: boolean; annualQuota: number }
interface LeaveBalance { id: string; employeeId: string; year: number; opening: number; used: number; leaveType: LeaveType }
interface LeaveRequest {
  id: string; employeeId: string; leaveTypeId: string; fromDate: string; toDate: string;
  days: string; reason: string; status: string; leaveType: { name: string; isPaid: boolean };
}
interface Employee { id: string; fullName: string; employeeCode: string; departmentId: string }

export default function LeavePage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const canWrite = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const isManager = grants.some((g) => g.role === 'MANAGER');
  const [balances, setBalances] = useState<LeaveBalance[]>([]);
  const [types, setTypes] = useState<LeaveType[]>([]);
  const [requests, setRequests] = useState<LeaveRequest[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ leaveTypeId: '', fromDate: '', toDate: '', reason: '' });
  const [typeForm, setTypeForm] = useState({ name: '', isPaid: true, annualQuota: 12 });
  const [grantForm, setGrantForm] = useState({ employeeId: '', leaveTypeId: '', year: new Date().getFullYear(), opening: 12 });

  const load = useCallback(async () => {
    try {
      const [b, t, r] = await Promise.all([
        apiFetch<LeaveBalance[]>('/leave/balances'),
        apiFetch<LeaveType[]>('/leave/types'),
        apiFetch<LeaveRequest[]>('/leave/requests'),
      ]);
      setBalances(b);
      setTypes(t);
      setRequests(r);
      setForm((f) => ({ ...f, leaveTypeId: f.leaveTypeId || t[0]?.id || '' }));
      setGrantForm((f) => ({ ...f, leaveTypeId: f.leaveTypeId || t[0]?.id || '' }));
      if (canWrite) setEmployees(await apiFetch<Employee[]>('/employees?limit=100'));
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load leave data');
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

  async function onApply(e: FormEvent) {
    e.preventDefault();
    const employeeId = user?.employee?.id;
    if (!employeeId) {
      setError('Your account is not linked to an employee record');
      return;
    }
    await post('/leave/requests', { ...form, employeeId }, 'Leave request submitted');
    setForm((f) => ({ ...f, fromDate: '', toDate: '', reason: '' }));
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Leave">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">My leave balances</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Year</th><th className="px-5 py-3">Type</th><th className="px-5 py-3">Opening</th><th className="px-5 py-3">Used</th><th className="px-5 py-3">Available</th></tr>
            </thead>
            <tbody>
              {balances.map((b) => (
                <tr key={b.id} className="border-t border-navy/5">
                  <td className="px-5 py-3">{b.year}</td>
                  <td className="px-5 py-3">{b.leaveType.name}</td>
                  <td className="px-5 py-3">{b.opening}</td>
                  <td className="px-5 py-3">{b.used}</td>
                  <td className="px-5 py-3 font-semibold">{b.opening - b.used}</td>
                </tr>
              ))}
              {!balances.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No balances granted yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-navy">Apply for leave</h2>
        <p className="mt-1 text-xs text-navy/60">Working days exclude configured weekly offs and holidays (IST).</p>
        <form onSubmit={onApply} className="mt-3 grid gap-3 sm:grid-cols-2">
          <select aria-label="Leave type" required className="input" value={form.leaveTypeId} onChange={(e) => setForm({ ...form, leaveTypeId: e.target.value })}>
            {types.map((t) => <option key={t.id} value={t.id}>{t.name}{t.isPaid ? ' (paid)' : ''}</option>)}
          </select>
          <input aria-label="From date" type="date" required className="input" value={form.fromDate} onChange={(e) => setForm({ ...form, fromDate: e.target.value })} />
          <input aria-label="To date" type="date" required className="input" value={form.toDate} onChange={(e) => setForm({ ...form, toDate: e.target.value })} />
          <input aria-label="Reason" required minLength={5} className="input" placeholder="Reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          <button type="submit" disabled={busy || !types.length} className="btn-primary">Submit request</button>
        </form>
      </section>

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">Leave requests (authorized scope)</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Dates</th><th className="px-5 py-3">Type</th><th className="px-5 py-3">Days</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Actions</th></tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id} className="border-t border-navy/5">
                  <td className="px-5 py-3">{r.fromDate.slice(0, 10)} → {r.toDate.slice(0, 10)}</td>
                  <td className="px-5 py-3">{r.leaveType.name}</td>
                  <td className="px-5 py-3">{r.days}</td>
                  <td className="px-5 py-3">{r.status}</td>
                  <td className="px-5 py-3 flex flex-wrap gap-2">
                    {r.status === 'PENDING' && (canWrite || isManager) ? (
                      <>
                        <button type="button" disabled={busy} onClick={() => void post(`/leave/requests/${r.id}/manager-decision`, { decision: 'APPROVED' }, 'Manager approved')} className="btn-primary !px-2.5 !py-1 text-xs">Manager approve</button>
                        <button type="button" disabled={busy} onClick={() => void post(`/leave/requests/${r.id}/manager-decision`, { decision: 'REJECTED' }, 'Rejected')} className="btn-secondary !px-2.5 !py-1 text-xs">Reject</button>
                      </>
                    ) : null}
                    {r.status === 'MANAGER_APPROVED' && canWrite ? (
                      <button type="button" disabled={busy} onClick={() => void post(`/leave/requests/${r.id}/hr-decision`, { decision: 'APPROVED' }, 'HR approved — balance & attendance synced')} className="btn-primary !px-2.5 !py-1 text-xs">HR approve</button>
                    ) : null}
                    {['PENDING', 'MANAGER_APPROVED', 'HR_APPROVED'].includes(r.status) ? (
                      <button type="button" disabled={busy} onClick={() => void post(`/leave/requests/${r.id}/cancel`, {}, 'Leave cancelled')} className="btn-secondary !px-2.5 !py-1 text-xs">Cancel</button>
                    ) : null}
                  </td>
                </tr>
              ))}
              {!requests.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No leave requests yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      {canWrite ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="card p-5">
            <h2 className="text-sm font-semibold text-navy">Leave type</h2>
            <form onSubmit={async (e) => {
              e.preventDefault();
              await post('/leave-types', { ...typeForm, carryForwardMax: 0 }, 'Leave type created');
              setTypeForm({ name: '', isPaid: true, annualQuota: 12 });
            }} className="mt-3 grid gap-2 sm:grid-cols-3">
              <input aria-label="Type name" required className="input" placeholder="e.g. Casual Leave" value={typeForm.name} onChange={(e) => setTypeForm({ ...typeForm, name: e.target.value })} />
              <input aria-label="Annual quota" type="number" min={0} max={365} required className="input" value={typeForm.annualQuota} onChange={(e) => setTypeForm({ ...typeForm, annualQuota: Number(e.target.value) })} />
              <button type="submit" disabled={busy} className="btn-secondary">Add type</button>
            </form>
          </section>

          <section className="card p-5">
            <h2 className="text-sm font-semibold text-navy">Grant yearly balance</h2>
            <form onSubmit={async (e) => {
              e.preventDefault();
              await post('/leave/balances', grantForm, 'Balance granted');
            }} className="mt-3 grid gap-2 sm:grid-cols-2">
              <select aria-label="Employee" required className="input" value={grantForm.employeeId} onChange={(e) => setGrantForm({ ...grantForm, employeeId: e.target.value })}>
                <option value="">Select employee</option>
                {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.employeeCode} · {emp.fullName}</option>)}
              </select>
              <select aria-label="Leave type" required className="input" value={grantForm.leaveTypeId} onChange={(e) => setGrantForm({ ...grantForm, leaveTypeId: e.target.value })}>
                {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <input aria-label="Year" type="number" min={2020} max={2100} required className="input" value={grantForm.year} onChange={(e) => setGrantForm({ ...grantForm, year: Number(e.target.value) })} />
              <input aria-label="Opening days" type="number" min={0} max={365} required className="input" value={grantForm.opening} onChange={(e) => setGrantForm({ ...grantForm, opening: Number(e.target.value) })} />
              <button type="submit" disabled={busy} className="btn-secondary">Grant balance</button>
            </form>
          </section>
        </div>
      ) : null}
    </Shell>
  );
}
