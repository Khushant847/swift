'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface Run {
  id: string; periodMonth: string; status: string; totalAmount: string;
  reversalReason: string | null; lockedAt: string | null; reversedAt: string | null;
}
interface Payslip {
  id: string; employeeId?: string; periodMonth?: string; netPay: string;
  breakdownJson?: unknown; breakdown?: unknown;
  employee?: { employeeCode: string; fullName: string };
  payrollRun?: { periodMonth: string; status: string };
  basic?: string; gross?: string; incentives?: string; deductions?: string; statutory?: string;
}
interface Employee { id: string; fullName: string; employeeCode: string }
interface Structure { id: string; employeeId: string; effectiveFrom: string; effectiveTo: string | null; basic: string; hra: string; allowances: string }
interface Rule { id: string; code: string; version: number; effectiveFrom: string; configJson: unknown }
interface Advance { id: string; employeeId: string; amount: string; reason: string; recoveredInRunId: string | null }

export default function PayrollPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const isHr = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const isOwner = grants.some((g) => g.role === 'SUPER_ADMIN');
  const [runs, setRuns] = useState<Run[]>([]);
  const [structures, setStructures] = useState<Structure[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [advances, setAdvances] = useState<Advance[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [items, setItems] = useState<Payslip[] | null>(null);
  const [detail, setDetail] = useState<Payslip | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [periodForm, setPeriodForm] = useState({ periodMonth: '' });
  const [structureForm, setStructureForm] = useState({ employeeId: '', effectiveFrom: '', basic: 0, hra: 0, allowances: 0 });
  const [advanceForm, setAdvanceForm] = useState({ employeeId: '', amount: 0, reason: '' });
  const [ruleForm, setRuleForm] = useState({ code: '', effectiveFrom: '', configJson: '' });

  const load = useCallback(async () => {
    try {
      if (isHr) {
        const [r, s, ru, a, e, p] = await Promise.all([
          apiFetch<Run[]>('/payroll/runs'),
          apiFetch<Structure[]>('/salary-structures'),
          apiFetch<Rule[]>('/statutory-rules'),
          apiFetch<Advance[]>('/salary-advances'),
          apiFetch<Employee[]>('/employees?limit=100'),
          apiFetch<Payslip[]>('/payslips'),
        ]);
        setRuns(r); setStructures(s); setRules(ru); setAdvances(a); setEmployees(e); setPayslips(p);
        setStructureForm((f) => ({ ...f, employeeId: f.employeeId || e[0]?.id || '' }));
        setAdvanceForm((f) => ({ ...f, employeeId: f.employeeId || e[0]?.id || '' }));
      } else if (grants.some((g) => g.role === 'MANAGER')) {
        setPayslips([]);
      } else {
        setPayslips(await apiFetch<Payslip[]>('/payslips'));
      }
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load payroll data');
    }
  }, [isHr, grants]);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

  async function post(path: string, body: unknown = {}, okMessage: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<unknown>(path, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(body),
      });
      setNotice(okMessage + ('queued' in (res as object) ? ' (queued for worker)' : ''));
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function onOpenItems(runId: string) {
    try {
      setItems(await apiFetch<Payslip[]>(`/payroll/runs/${runId}/items`));
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load run items');
    }
  }

  async function onOpenPayslip(itemId: string) {
    try {
      setDetail(await apiFetch<Payslip>(`/payslips/${itemId}`));
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load payslip');
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Payroll">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      {!isHr && grants.some((g) => g.role === 'MANAGER') ? (
        <section className="card p-5 text-sm text-navy/70">Salary and payroll data is restricted to HR/Owner and your own payslips.</section>
      ) : null}

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">{isHr ? 'Payslips (authorized scope)' : 'My payslips'}</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Period</th><th className="px-5 py-3">Employee</th><th className="px-5 py-3">Net pay</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Details</th></tr>
            </thead>
            <tbody>
              {payslips.map((p) => (
                <tr key={p.id} className="border-t border-navy/5">
                  <td className="px-5 py-3">{p.payrollRun?.periodMonth ?? p.periodMonth ?? '—'}</td>
                  <td className="px-5 py-3">{p.employee?.employeeCode ?? '—'}</td>
                  <td className="px-5 py-3 font-semibold">{p.netPay}</td>
                  <td className="px-5 py-3">{p.payrollRun?.status ?? '—'}</td>
                  <td className="px-5 py-3">
                    <button type="button" onClick={() => void onOpenPayslip(p.id)} className="btn-secondary !px-2.5 !py-1 text-xs">View</button>
                  </td>
                </tr>
              ))}
              {!payslips.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No payslips available yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      {detail ? (
        <section className="card p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-navy">Payslip detail · {detail.payrollRun?.periodMonth}</h2>
            <button type="button" onClick={() => setDetail(null)} className="btn-secondary !px-2.5 !py-1 text-xs">Close</button>
          </div>
          <div className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
            <p>Basic: <strong>{detail.basic}</strong></p>
            <p>Deductions: <strong>{detail.deductions}</strong></p>
            <p>Net pay: <strong>{detail.netPay}</strong></p>
          </div>
          <pre className="mt-3 overflow-x-auto rounded bg-ice/60 p-3 text-[11px]">{JSON.stringify(detail.breakdown ?? detail.breakdownJson, null, 2)}</pre>
        </section>
      ) : null}

      {isHr ? (
        <>
          <section className="card overflow-hidden">
            <div className="border-b border-navy/10 px-5 py-4">
              <h2 className="text-sm font-semibold text-navy">Payroll runs</h2>
              <p className="mt-1 text-xs text-navy/60">Final approval and lock are Owner-only; locked records are immutable.</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-ice/60 text-xs uppercase text-navy/60">
                  <tr><th className="px-5 py-3">Period</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Total</th><th className="px-5 py-3">Actions</th></tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} className="border-t border-navy/5">
                      <td className="px-5 py-3 font-medium">{r.periodMonth}</td>
                      <td className="px-5 py-3">{r.status}</td>
                      <td className="px-5 py-3">{r.totalAmount}</td>
                      <td className="px-5 py-3 flex flex-wrap gap-2">
                        <button type="button" onClick={() => void onOpenItems(r.id)} className="btn-secondary !px-2.5 !py-1 text-xs">Items</button>
                        {r.status === 'DRAFT' ? (
                          <button type="button" disabled={busy} onClick={() => void post(`/payroll/runs/${r.id}/process`, {}, 'Processing queued')} className="btn-secondary !px-2.5 !py-1 text-xs">Process</button>
                        ) : null}
                        {r.status === 'DRAFT' ? (
                          <button type="button" disabled={busy} onClick={() => void post(`/payroll/runs/${r.id}/verify`, {}, 'HR verified')} className="btn-primary !px-2.5 !py-1 text-xs">Verify</button>
                        ) : null}
                        {r.status === 'HR_VERIFIED' ? (
                          <button type="button" disabled={busy} onClick={() => void post(`/payroll/runs/${r.id}/hr-approve`, {}, 'HR approved')} className="btn-primary !px-2.5 !py-1 text-xs">HR approve</button>
                        ) : null}
                        {r.status === 'HR_APPROVED' && isOwner ? (
                          <button type="button" disabled={busy} onClick={() => void post(`/payroll/runs/${r.id}/owner-approve`, {}, 'Owner approved')} className="btn-primary !px-2.5 !py-1 text-xs">Owner approve</button>
                        ) : null}
                        {r.status === 'OWNER_APPROVED' && isOwner ? (
                          <button type="button" disabled={busy} onClick={() => void post(`/payroll/runs/${r.id}/lock`, {}, 'Payroll locked')} className="btn-primary !px-2.5 !py-1 text-xs">Lock</button>
                        ) : null}
                        {r.status === 'LOCKED' && isOwner ? (
                          <button type="button" disabled={busy} onClick={() => {
                            const reason = window.prompt('Audited reversal reason (min 10 characters):');
                            if (reason) void post(`/payroll/runs/${r.id}/reverse`, { reason }, 'Payroll reversed');
                          }} className="btn-secondary !px-2.5 !py-1 text-xs">Reverse</button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                  {!runs.length ? <tr><td colSpan={4} className="px-5 py-6 text-navy/60">No payroll runs yet.</td></tr> : null}
                </tbody>
              </table>
            </div>
          </section>

          {items ? (
            <section className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-navy/10 px-5 py-4">
                <h2 className="text-sm font-semibold text-navy">Run items</h2>
                <button type="button" onClick={() => setItems(null)} className="btn-secondary !px-2.5 !py-1 text-xs">Close</button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-ice/60 uppercase text-navy/60">
                    <tr><th className="px-5 py-3">Employee</th><th className="px-5 py-3">Basic</th><th className="px-5 py-3">Incentives</th><th className="px-5 py-3">Statutory</th><th className="px-5 py-3">Net pay</th></tr>
                  </thead>
                  <tbody>
                    {items.map((i) => (
                      <tr key={i.id} className="border-t border-navy/5">
                        <td className="px-5 py-3">{i.employee?.employeeCode ?? i.employeeId}</td>
                        <td className="px-5 py-3">{i.basic}</td>
                        <td className="px-5 py-3">{i.incentives}</td>
                        <td className="px-5 py-3">{i.statutory}</td>
                        <td className="px-5 py-3 font-semibold">{i.netPay}</td>
                      </tr>
                    ))}
                    {!items.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">Run is not processed yet.</td></tr> : null}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="card p-5">
              <h2 className="text-sm font-semibold text-navy">Create payroll run (month)</h2>
              <form onSubmit={async (e) => {
                e.preventDefault();
                await post('/payroll/runs', { periodMonth: periodForm.periodMonth }, 'Payroll run created');
                setPeriodForm({ periodMonth: '' });
              }} className="mt-3 flex flex-wrap gap-2">
                <input aria-label="Period month" type="month" required className="input" value={periodForm.periodMonth} onChange={(e) => setPeriodForm({ periodMonth: e.target.value })} />
                <button type="submit" disabled={busy} className="btn-primary">Create run</button>
              </form>
            </section>

            <section className="card p-5">
              <h2 className="text-sm font-semibold text-navy">Salary structure</h2>
              <form onSubmit={async (e) => {
                e.preventDefault();
                await post('/salary-structures', structureForm, 'Salary structure saved');
              }} className="mt-3 grid gap-2 sm:grid-cols-2">
                <select aria-label="Employee" required className="input" value={structureForm.employeeId} onChange={(e) => setStructureForm({ ...structureForm, employeeId: e.target.value })}>
                  <option value="">Select employee</option>
                  {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.employeeCode} · {emp.fullName}</option>)}
                </select>
                <input aria-label="Effective from" type="date" required className="input" value={structureForm.effectiveFrom} onChange={(e) => setStructureForm({ ...structureForm, effectiveFrom: e.target.value })} />
                <input aria-label="Basic" type="number" min={0} step="0.01" required className="input" placeholder="Basic" value={structureForm.basic} onChange={(e) => setStructureForm({ ...structureForm, basic: Number(e.target.value) })} />
                <input aria-label="HRA" type="number" min={0} step="0.01" required className="input" placeholder="HRA" value={structureForm.hra} onChange={(e) => setStructureForm({ ...structureForm, hra: Number(e.target.value) })} />
                <input aria-label="Allowances" type="number" min={0} step="0.01" required className="input" placeholder="Allowances" value={structureForm.allowances} onChange={(e) => setStructureForm({ ...structureForm, allowances: Number(e.target.value) })} />
                <button type="submit" disabled={busy} className="btn-secondary">Save structure</button>
              </form>
            </section>

            <section className="card p-5">
              <h2 className="text-sm font-semibold text-navy">Salary advance</h2>
              <form onSubmit={async (e) => {
                e.preventDefault();
                await post('/salary-advances', advanceForm, 'Advance recorded');
                setAdvanceForm((f) => ({ ...f, amount: 0, reason: '' }));
              }} className="mt-3 grid gap-2 sm:grid-cols-2">
                <select aria-label="Advance employee" required className="input" value={advanceForm.employeeId} onChange={(e) => setAdvanceForm({ ...advanceForm, employeeId: e.target.value })}>
                  <option value="">Select employee</option>
                  {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.employeeCode} · {emp.fullName}</option>)}
                </select>
                <input aria-label="Advance amount" type="number" min={0.01} step="0.01" required className="input" placeholder="Amount" value={advanceForm.amount} onChange={(e) => setAdvanceForm({ ...advanceForm, amount: Number(e.target.value) })} />
                <input aria-label="Advance reason" required minLength={5} className="input" placeholder="Reason" value={advanceForm.reason} onChange={(e) => setAdvanceForm({ ...advanceForm, reason: e.target.value })} />
                <button type="submit" disabled={busy} className="btn-secondary">Record advance</button>
              </form>
            </section>

            {isOwner ? (
              <section className="card p-5">
                <h2 className="text-sm font-semibold text-navy">Statutory rules (versioned, Owner only)</h2>
                <p className="mt-1 text-xs text-navy/60">No statutory rates are preconfigured. Add an approved versioned rule config before processing payroll.</p>
                <form onSubmit={async (e) => {
                  e.preventDefault();
                  let configJson: unknown;
                  try { configJson = JSON.parse(ruleForm.configJson); } catch { setError('configJson must be valid JSON'); return; }
                  await post('/statutory-rules', {
                    code: ruleForm.code, effectiveFrom: ruleForm.effectiveFrom, configJson,
                  }, 'Statutory rule version created');
                  setRuleForm({ code: '', effectiveFrom: '', configJson: '' });
                }} className="mt-3 grid gap-2 sm:grid-cols-2">
                  <input aria-label="Rule code" required className="input" placeholder="e.g. PF" value={ruleForm.code} onChange={(e) => setRuleForm({ ...ruleForm, code: e.target.value })} />
                  <input aria-label="Rule effective from" type="date" required className="input" value={ruleForm.effectiveFrom} onChange={(e) => setRuleForm({ ...ruleForm, effectiveFrom: e.target.value })} />
                  <textarea aria-label="Rule config JSON" required rows={3} className="input sm:col-span-2" placeholder='{"mode":"RATE","base":"BASIC","ratePercent":0,"wageCeiling":0,"employeeSharePercent":100}' value={ruleForm.configJson} onChange={(e) => setRuleForm({ ...ruleForm, configJson: e.target.value })} />
                  <button type="submit" disabled={busy} className="btn-secondary sm:col-span-2">Add rule version</button>
                </form>
                <ul className="mt-3 space-y-1 text-xs text-navy/70">
                  {rules.map((r) => <li key={r.id}>{r.code} v{r.version} · from {r.effectiveFrom.slice(0, 10)}</li>)}
                  {!rules.length ? <li>No statutory rules configured — payroll is blocked.</li> : null}
                </ul>
              </section>
            ) : null}

            <section className="card p-5">
              <h2 className="text-sm font-semibold text-navy">Salary structures &amp; advances</h2>
              <p className="mt-2 text-xs text-navy/70">Structures: {structures.length} · Unrecovered advances: {advances.filter((a) => !a.recoveredInRunId).length}</p>
            </section>
          </div>
        </>
      ) : null}
    </Shell>
  );
}
