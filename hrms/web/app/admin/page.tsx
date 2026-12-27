'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError, isMfaError } from '@/lib/api';
import { ErrorNotice } from '@/components/ErrorNotice';
import { Shell } from '@/components/Shell';

interface UiError { message: string; mfa: boolean }

function toUiError(err: unknown, fallback: string): UiError {
  return { message: err instanceof HrmsApiError ? err.message : fallback, mfa: isMfaError(err) };
}

interface GrantRow {
  id: string;
  userId: string;
  role: string;
  scopeDepartmentId: string | null;
  grantedAt: string;
  user: { email: string; fullName: string; isActive: boolean };
}

interface AuditRow {
  id: string;
  actorUserId: string | null;
  actorRole: string;
  action: string;
  entityType: string;
  entityId: string | null;
  ipAddress: string | null;
  requestId: string | null;
  createdAt: string;
}

interface Department { id: string; name: string }
interface Designation { id: string; title: string; departmentId: string | null }

export default function AdminPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const isOwner = grants.some((g) => g.role === 'SUPER_ADMIN');
  const canWrite = grants.some((g) => g.role === 'SUPER_ADMIN' || g.role === 'HR_ADMIN');
  const canAudit = canWrite;
  const [grantRows, setGrantRows] = useState<GrantRow[]>([]);
  const [auditRows, setAuditRows] = useState<AuditRow[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [designations, setDesignations] = useState<Designation[]>([]);
  const [entityType, setEntityType] = useState('');
  const [grantForm, setGrantForm] = useState({ userId: '', role: 'EMPLOYEE', scopeDepartmentId: '' });
  const [revokeId, setRevokeId] = useState('');
  const [deptName, setDeptName] = useState('');
  const [designationForm, setDesignationForm] = useState({ title: '', departmentId: '' });
  const [actionError, setActionError] = useState<UiError | null>(null);
  const [orgError, setOrgError] = useState<UiError | null>(null);
  const [auditError, setAuditError] = useState<UiError | null>(null);
  const [grantsError, setGrantsError] = useState<UiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Departments/designations load independently from MFA-gated admin endpoints so an
  // MFA_SETUP_REQUIRED response on audit logs or grants never blanks the organization lists.
  const loadOrg = useCallback(async () => {
    try {
      const [depts, desigs] = await Promise.all([
        apiFetch<Department[]>('/departments'),
        apiFetch<Designation[]>('/designations'),
      ]);
      setDepartments(depts);
      setDesignations(desigs);
      setDesignationForm((f) => ({ ...f, departmentId: f.departmentId || depts[0]?.id || '' }));
      setOrgError(null);
    } catch (err) {
      setOrgError(toUiError(err, 'Unable to load departments and designations'));
    }
  }, []);

  const loadAudit = useCallback(async (filter: string) => {
    if (!canAudit) {
      setAuditRows([]);
      setAuditError(null);
      return;
    }
    try {
      const audit = await apiFetch<AuditRow[]>(`/admin/audit-logs?limit=50${filter ? `&entityType=${encodeURIComponent(filter)}` : ''}`);
      setAuditRows(audit);
      setAuditError(null);
    } catch (err) {
      setAuditRows([]);
      setAuditError(toUiError(err, 'Unable to load audit log'));
    }
  }, [canAudit]);

  const loadGrants = useCallback(async () => {
    if (!isOwner) {
      setGrantRows([]);
      setGrantsError(null);
      return;
    }
    try {
      const rows = await apiFetch<GrantRow[]>('/admin/grants');
      setGrantRows(rows);
      setGrantsError(null);
    } catch (err) {
      setGrantRows([]);
      setGrantsError(toUiError(err, 'Unable to load role grants'));
    }
  }, [isOwner]);

  const reloadAll = useCallback(async (filter = '') => {
    await Promise.all([loadOrg(), loadAudit(filter), loadGrants()]);
  }, [loadOrg, loadAudit, loadGrants]);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void reloadAll();
  }, [loading, user, reloadAll]);

  async function onCreateGrant(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await apiFetch('/admin/grants', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          userId: grantForm.userId,
          role: grantForm.role,
          ...(grantForm.role === 'MANAGER' ? { scopeDepartmentId: grantForm.scopeDepartmentId } : {}),
        }),
      });
      setGrantForm({ userId: '', role: 'EMPLOYEE', scopeDepartmentId: '' });
      setNotice('Role grant created');
      await reloadAll(entityType);
    } catch (err) {
      setActionError(toUiError(err, 'Grant creation failed'));
    } finally {
      setBusy(false);
    }
  }

  async function onCreateDepartment(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await apiFetch('/departments', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ name: deptName }),
      });
      setDeptName('');
      setNotice('Department created');
      await reloadAll(entityType);
    } catch (err) {
      setActionError(toUiError(err, 'Department creation failed'));
    } finally {
      setBusy(false);
    }
  }

  async function onCreateDesignation(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await apiFetch('/designations', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ title: designationForm.title, departmentId: designationForm.departmentId || null }),
      });
      setDesignationForm({ title: '', departmentId: departments[0]?.id || '' });
      setNotice('Designation created');
      await reloadAll(entityType);
    } catch (err) {
      setActionError(toUiError(err, 'Designation creation failed'));
    } finally {
      setBusy(false);
    }
  }

  async function onRevokeGrant(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await apiFetch('/admin/grants/revoke', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ grantId: revokeId }),
      });
      setRevokeId('');
      setNotice('Role grant revoked');
      await reloadAll(entityType);
    } catch (err) {
      setActionError(toUiError(err, 'Grant revocation failed'));
    } finally {
      setBusy(false);
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  const mfaRequired = (canWrite || isOwner) && (
    user.mfaEnabled === false ||
    [actionError, orgError, auditError, grantsError].some((err) => err?.mfa)
  );

  return (
    <Shell title="Admin & Audit">
      {mfaRequired ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <div>
            <p className="font-semibold">Authenticator MFA is required</p>
            <p className="text-xs">Enable MFA before creating departments/designations, managing role grants or viewing the audit log. Organization lists still load without it.</p>
          </div>
          <Link href="/security/mfa" className="btn-primary !py-2 text-xs">Enable MFA</Link>
        </div>
      ) : null}
      {actionError ? <ErrorNotice message={actionError.message} mfa={actionError.mfa} /> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      {canWrite ? (
        <section className="card p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-navy">Departments &amp; designations</h2>
              <p className="text-xs text-navy/50">Create at least one department before onboarding employees. Designations help filter roles by department.</p>
            </div>
          </div>
          {orgError ? <div className="mt-4"><ErrorNotice message={orgError.message} mfa={orgError.mfa} /></div> : null}
          <div className="mt-4 grid gap-6 lg:grid-cols-2">
            <div>
              <form onSubmit={onCreateDepartment} className="flex flex-wrap gap-2">
                <input aria-label="Department name" required minLength={2} maxLength={120} className="input min-w-[200px] flex-1" placeholder="New department name" value={deptName} onChange={(e) => setDeptName(e.target.value)} />
                <button type="submit" disabled={busy || deptName.trim().length < 2} className="btn-primary !py-2">Add department</button>
              </form>
              <ul className="mt-3 space-y-1.5 text-sm">
                {departments.map((d) => (
                  <li key={d.id} className="rounded-lg bg-ice/60 px-3 py-2">{d.name}</li>
                ))}
                {!departments.length ? <li className="text-xs text-navy/50">No departments yet.</li> : null}
              </ul>
            </div>
            <div>
              <form onSubmit={onCreateDesignation} className="space-y-2">
                <div className="flex flex-wrap gap-2">
                  <input aria-label="Designation title" required minLength={2} maxLength={120} className="input min-w-[180px] flex-1" placeholder="New designation (e.g. Service Engineer)" value={designationForm.title} onChange={(e) => setDesignationForm({ ...designationForm, title: e.target.value })} />
                  <select aria-label="Designation department" className="input !w-auto" value={designationForm.departmentId} onChange={(e) => setDesignationForm({ ...designationForm, departmentId: e.target.value })} disabled={!departments.length}>
                    <option value="">No specific department</option>
                    {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </div>
                <button type="submit" disabled={busy || designationForm.title.trim().length < 2} className="btn-primary !py-2">Add designation</button>
              </form>
              <ul className="mt-3 space-y-1.5 text-sm">
                {designations.map((d) => (
                  <li key={d.id} className="rounded-lg bg-ice/60 px-3 py-2">
                    {d.title}
                    <span className="ml-2 text-xs text-navy/50">{d.departmentId ? departments.find((dept) => dept.id === d.departmentId)?.name ?? 'Department' : 'Any department'}</span>
                  </li>
                ))}
                {!designations.length ? <li className="text-xs text-navy/50">No designations yet.</li> : null}
              </ul>
            </div>
          </div>
        </section>
      ) : null}

      {isOwner ? (
        <>
          <section className="card overflow-hidden">
            <div className="border-b border-navy/10 px-5 py-4">
              <h2 className="text-sm font-semibold text-navy">Active role grants</h2>
              <p className="text-xs text-navy/50">Authorization is resolved exclusively on the server; CMS roles never grant HRMS access.</p>
            </div>
            {grantsError ? (
              <div className="p-5"><ErrorNotice message={grantsError.message} mfa={grantsError.mfa} /></div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="bg-ice/60 text-xs uppercase text-navy/60">
                    <tr><th className="px-5 py-3">User</th><th className="px-5 py-3">Role</th><th className="px-5 py-3">Scope</th><th className="px-5 py-3">Grant ID</th></tr>
                  </thead>
                  <tbody>
                    {grantRows.map((g) => (
                      <tr key={g.id} className="border-t border-navy/5">
                        <td className="px-5 py-3">{g.user.fullName} <span className="text-xs text-navy/50">({g.user.email})</span></td>
                        <td className="px-5 py-3 font-semibold">{g.role}</td>
                        <td className="px-5 py-3">{g.scopeDepartmentId ? departments.find((d) => d.id === g.scopeDepartmentId)?.name ?? g.scopeDepartmentId : 'Global'}</td>
                        <td className="px-5 py-3 font-mono text-xs text-navy/60">{g.id}</td>
                      </tr>
                    ))}
                    {!grantRows.length ? <tr><td colSpan={4} className="px-5 py-6 text-navy/60">No active grants.</td></tr> : null}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="card p-5">
              <h2 className="text-sm font-semibold text-navy">Grant a role</h2>
              <form onSubmit={onCreateGrant} className="mt-4 space-y-3">
                <input aria-label="User ID" required className="input" placeholder="HRMS user ID" value={grantForm.userId} onChange={(e) => setGrantForm({ ...grantForm, userId: e.target.value })} />
                <select aria-label="Role" className="input" value={grantForm.role} onChange={(e) => setGrantForm({ ...grantForm, role: e.target.value })}>
                  <option value="EMPLOYEE">EMPLOYEE</option>
                  <option value="MANAGER">MANAGER</option>
                  <option value="HR_ADMIN">HR_ADMIN</option>
                  <option value="SUPER_ADMIN">SUPER_ADMIN</option>
                </select>
                {grantForm.role === 'MANAGER' ? (
                  <select aria-label="Department scope" required className="input" value={grantForm.scopeDepartmentId} onChange={(e) => setGrantForm({ ...grantForm, scopeDepartmentId: e.target.value })}>
                    <option value="">Select department…</option>
                    {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                ) : null}
                <button type="submit" disabled={busy} className="btn-primary">{busy ? 'Saving…' : 'Create grant'}</button>
              </form>
            </section>

            <section className="card p-5">
              <h2 className="text-sm font-semibold text-navy">Revoke a grant</h2>
              <form onSubmit={onRevokeGrant} className="mt-4 space-y-3">
                <input aria-label="Grant ID" required className="input" placeholder="Paste active grant ID" value={revokeId} onChange={(e) => setRevokeId(e.target.value)} />
                <button type="submit" disabled={busy} className="btn-secondary">Revoke grant</button>
              </form>
            </section>
          </div>
        </>
      ) : (
        <section className="card p-5">
          <p className="text-sm text-navy/70">Role grant management is restricted to the Owner (SUPER_ADMIN).</p>
        </section>
      )}

      {canAudit ? (
        <section className="card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-navy/10 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-navy">Append-only audit log</h2>
              <p className="text-xs text-navy/50">Latest 50 events. Sensitive field values and payloads are never displayed.</p>
            </div>
            <div className="flex items-center gap-2">
              <input aria-label="Filter entity type" className="input !w-44 !py-1.5 text-xs" placeholder="Entity type" value={entityType} onChange={(e) => setEntityType(e.target.value)} />
              <button type="button" onClick={() => void reloadAll(entityType)} className="btn-secondary !py-1.5 text-xs">Filter</button>
            </div>
          </div>
          {auditError ? (
            <div className="p-5"><ErrorNotice message={auditError.message} mfa={auditError.mfa} /></div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-ice/60 uppercase text-navy/60">
                  <tr><th className="px-5 py-3">Time (IST)</th><th className="px-5 py-3">Action</th><th className="px-5 py-3">Actor role</th><th className="px-5 py-3">Entity</th><th className="px-5 py-3">Request</th></tr>
                </thead>
                <tbody>
                  {auditRows.map((a) => (
                    <tr key={a.id} className="border-t border-navy/5">
                      <td className="px-5 py-2.5 whitespace-nowrap">{new Date(a.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</td>
                      <td className="px-5 py-2.5 font-medium">{a.action}</td>
                      <td className="px-5 py-2.5">{a.actorRole}</td>
                      <td className="px-5 py-2.5">{a.entityType}{a.entityId ? ` / ${a.entityId.slice(0, 12)}` : ''}</td>
                      <td className="px-5 py-2.5 font-mono text-navy/50">{a.requestId ?? '—'}</td>
                    </tr>
                  ))}
                  {!auditRows.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No audit events.</td></tr> : null}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </Shell>
  );
}
