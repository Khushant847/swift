'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  email: string;
  departmentId: string;
  designationId: string | null;
  status: string;
  joiningDate: string;
}

interface Department { id: string; name: string }
interface HistoryRow { id: string; field: string; oldValue: string | null; newValue: string | null; effectiveAt: string }

export default function EmployeesPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const canWrite = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const [rows, setRows] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [form, setForm] = useState({ employeeCode: '', fullName: '', email: '', departmentId: '', joiningDate: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [emps, depts] = await Promise.all([
        apiFetch<Employee[]>('/employees?limit=100'),
        apiFetch<Department[]>('/departments'),
      ]);
      setRows(emps);
      setDepartments(depts);
      setForm((f) => ({ ...f, departmentId: f.departmentId || depts[0]?.id || '' }));
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load employees');
    }
  }, []);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/employees', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(form),
      });
      setForm({ employeeCode: '', fullName: '', email: '', departmentId: departments[0]?.id || '', joiningDate: '' });
      setNotice('Employee created');
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Create failed');
    } finally {
      setBusy(false);
    }
  }

  async function onDeactivate(id: string) {
    if (!confirm('Deactivate this employee and revoke their sessions?')) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/employees/${id}/deactivate`, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({}),
      });
      setNotice('Employee deactivated');
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Deactivation failed');
    }
  }

  async function onHistory(id: string) {
    setSelected(id);
    setHistory([]);
    try {
      setHistory(await apiFetch<HistoryRow[]>(`/employees/${id}/history`));
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load history');
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Employees">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">Employees in your authorized scope</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Code</th><th className="px-5 py-3">Name</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Actions</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-navy/5">
                  <td className="px-5 py-3 font-medium">{r.employeeCode}</td>
                  <td className="px-5 py-3">{r.fullName}</td>
                  <td className="px-5 py-3">{r.status}</td>
                  <td className="px-5 py-3 flex gap-2">
                    <button type="button" onClick={() => void onHistory(r.id)} className="btn-secondary !px-2.5 !py-1 text-xs">History</button>
                    {canWrite && r.status !== 'OFFBOARDED' ? (
                      <button type="button" onClick={() => void onDeactivate(r.id)} className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50">Deactivate</button>
                    ) : null}
                  </td>
                </tr>
              ))}
              {!rows.length ? <tr><td colSpan={4} className="px-5 py-6 text-navy/60">No employees in scope yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      {selected ? (
        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">Change history</h2>
          {history.length ? (
            <ul className="mt-3 space-y-2 text-xs">
              {history.map((h) => (
                <li key={h.id} className="rounded-lg bg-ice/60 px-3 py-2">
                  <span className="font-semibold">{h.field}</span>: {h.oldValue ?? '—'} → {h.newValue ?? '—'}
                  <span className="ml-2 text-navy/50">{new Date(h.effectiveAt).toLocaleString('en-IN')}</span>
                </li>
              ))}
            </ul>
          ) : <p className="mt-2 text-xs text-navy/60">No recorded changes.</p>}
        </section>
      ) : null}

      {canWrite ? (
        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">Onboard employee</h2>
          <form onSubmit={onCreate} className="mt-4 grid gap-3 sm:grid-cols-2">
            <input aria-label="Employee code" required className="input" placeholder="Employee code" value={form.employeeCode} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} />
            <input aria-label="Full name" required className="input" placeholder="Full name" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
            <input aria-label="Email" type="email" required className="input" placeholder="Work email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            <select aria-label="Department" required className="input" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <input aria-label="Joining date" type="date" required className="input" value={form.joiningDate} onChange={(e) => setForm({ ...form, joiningDate: e.target.value })} />
            <button type="submit" disabled={busy || !departments.length} className="btn-primary">{busy ? 'Saving…' : 'Create employee'}</button>
          </form>
        </section>
      ) : null}
    </Shell>
  );
}
