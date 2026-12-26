'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface EmployeeRow {
  id: string;
  employeeCode: string;
  fullName: string;
  departmentId: string;
  status: string;
}

export default function DashboardPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const [rows, setRows] = useState<EmployeeRow[]>([]);
  const [employeeError, setEmployeeError] = useState<string | null>(null);
  const [employeesLoading, setEmployeesLoading] = useState(true);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);

  useEffect(() => {
    if (loading || !user) return;
    let active = true;
    setEmployeesLoading(true);
    apiFetch<EmployeeRow[]>('/employees?limit=10')
      .then((data) => { if (active) setRows(data); })
      .catch((err) => {
        if (active) setEmployeeError(err instanceof HrmsApiError ? err.message : 'Unable to load employees');
      })
      .finally(() => { if (active) setEmployeesLoading(false); });
    return () => { active = false; };
  }, [loading, user]);

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Dashboard">
      <section className="card p-5">
        <h2 className="text-sm font-semibold text-navy">Foundation status</h2>
        <p className="mt-1 text-sm text-navy/70">
          Independent HRMS authentication, server-side RBAC, CSRF protection, append-only audit and background workers are active.
          Business modules are delivered in Phases 4–8.
        </p>
      </section>

      <section id="employees" className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">Employees in your authorized scope</h2>
          <p className="text-xs text-navy/50">Server-side filtered by role and department; sensitive fields are excluded.</p>
        </div>
        {employeesLoading ? (
          <p className="px-5 py-6 text-sm text-navy/60" role="status">Loading…</p>
        ) : employeeError ? (
          <p className="px-5 py-6 text-sm text-red-700" role="alert">{employeeError}</p>
        ) : rows.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-ice/60 text-xs uppercase text-navy/60">
                <tr><th className="px-5 py-3">Code</th><th className="px-5 py-3">Name</th><th className="px-5 py-3">Status</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-t border-navy/5">
                    <td className="px-5 py-3 font-medium">{r.employeeCode}</td>
                    <td className="px-5 py-3">{r.fullName}</td>
                    <td className="px-5 py-3">{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-5 py-6 text-sm text-navy/60">No employee records in scope yet.</p>
        )}
      </section>

      <p className="text-xs text-navy/50">Active grants: {grants.length} · Signed in as {user.email}</p>
    </Shell>
  );
}
