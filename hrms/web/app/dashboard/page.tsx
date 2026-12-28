'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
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

interface HrAttendanceSummary {
  counts: { pending: number; submittedToday: number; approved: number; rejected: number; expiredWindows: number };
  todayKey: string;
}

interface EmployeeAttendanceSummary {
  todayKey: string;
  shiftConfigured: boolean;
  today: { status: string; workedMinutes: number; firstInUtc: string | null; lastOutUtc: string | null } | null;
  requestCounts: { PENDING: number; APPROVED: number; REJECTED: number };
  openWindows: Array<{ attendanceDate: string; deadlineUtc: string; approaching: boolean }>;
  approachingWindow: { attendanceDate: string; deadlineUtc: string } | null;
}

const STATUS_LABEL: Record<string, string> = {
  PRESENT: 'Present', ABSENT: 'Absent', HALF_DAY: 'Half Day', LATE: 'Late',
  EARLY_DEPARTURE: 'Early Departure', LEAVE: 'Leave', WEEKLY_OFF: 'Weekly Off',
  HOLIDAY: 'Holiday', PENDING_CORRECTION: 'Pending Correction',
};

export default function DashboardPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const isHr = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const hasEmployeeLink = Boolean(user?.employee?.id);
  const [rows, setRows] = useState<EmployeeRow[]>([]);
  const [employeeError, setEmployeeError] = useState<string | null>(null);
  const [employeesLoading, setEmployeesLoading] = useState(true);
  const [hrAttendance, setHrAttendance] = useState<HrAttendanceSummary | null>(null);
  const [selfAttendance, setSelfAttendance] = useState<EmployeeAttendanceSummary | null>(null);
  const [attendanceError, setAttendanceError] = useState<string | null>(null);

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

  useEffect(() => {
    if (loading || !user) return;
    let active = true;
    setAttendanceError(null);
    (async () => {
      try {
        if (isHr) {
          const data = await apiFetch<HrAttendanceSummary>('/attendance/dashboard');
          if (active) setHrAttendance(data);
        }
        if (hasEmployeeLink) {
          const data = await apiFetch<EmployeeAttendanceSummary>('/attendance/me/dashboard');
          if (active) setSelfAttendance(data);
        } else if (!isHr) {
          if (active) setSelfAttendance(null);
        }
      } catch (err) {
        if (active) setAttendanceError(err instanceof HrmsApiError ? err.message : 'Unable to load attendance summary');
      }
    })();
    return () => { active = false; };
  }, [loading, user, isHr, hasEmployeeLink]);

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  const approachingWindows = selfAttendance?.openWindows.filter((w) => w.approaching) ?? [];
  const approaching = selfAttendance?.approachingWindow ?? approachingWindows[0] ?? null;

  return (
    <Shell title="Dashboard">
      <section className="card p-5">
        <h2 className="text-sm font-semibold text-navy">Foundation status</h2>
        <p className="mt-1 text-sm text-navy/70">
          Independent HRMS authentication, server-side RBAC, CSRF protection, append-only audit and background workers are active.
          Attendance uses an approval-based workflow; official attendance is created only after HR/Owner approval.
        </p>
      </section>

      {approaching ? (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <strong>Attendance submission window closing soon:</strong> {approaching.attendanceDate} — deadline{' '}
          {new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(approaching.deadlineUtc))} IST.{' '}
          <Link href="/attendance" className="font-semibold underline">Submit now</Link>
        </div>
      ) : null}

      <section className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-navy">Attendance overview</h2>
          <Link href="/attendance" className="btn-secondary !px-3 !py-1.5 text-xs">Open Attendance</Link>
        </div>
        {attendanceError ? <p className="mt-2 text-xs text-red-700" role="alert">{attendanceError}</p> : null}
        {hrAttendance ? (
          <div className="mt-3 grid grid-cols-2 gap-3 text-center sm:grid-cols-5">
            {[
              ['Pending', hrAttendance.counts.pending],
              ['Submitted today', hrAttendance.counts.submittedToday],
              ['Approved', hrAttendance.counts.approved],
              ['Rejected', hrAttendance.counts.rejected],
              ['Expired windows', hrAttendance.counts.expiredWindows],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-lg bg-ice/60 px-3 py-2">
                <p className="text-[11px] uppercase tracking-wide text-navy/50">{label}</p>
                <p className="text-xl font-bold text-navy">{value}</p>
              </div>
            ))}
          </div>
        ) : null}
        {selfAttendance ? (
          <div className="mt-3 grid gap-3 text-xs sm:grid-cols-3">
            <div className="rounded-lg bg-ice/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-navy/50">Today ({selfAttendance.todayKey})</p>
              <p className="mt-1 text-sm font-semibold text-navy">
                {selfAttendance.today ? (STATUS_LABEL[selfAttendance.today.status] ?? selfAttendance.today.status) : 'No approved attendance yet'}
              </p>
              {selfAttendance.today ? (
                <p className="text-navy/60">
                  In {selfAttendance.today.firstInUtc ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(selfAttendance.today.firstInUtc)) : '—'} ·
                  Out {selfAttendance.today.lastOutUtc ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(selfAttendance.today.lastOutUtc)) : '—'}
                </p>
              ) : null}
            </div>
            <div className="rounded-lg bg-ice/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-navy/50">My requests</p>
              <p className="mt-1 text-sm font-semibold text-navy">
                {selfAttendance.requestCounts.PENDING} pending · {selfAttendance.requestCounts.APPROVED} approved · {selfAttendance.requestCounts.REJECTED} rejected
              </p>
            </div>
            <div className="rounded-lg bg-ice/60 px-3 py-2">
              <p className="text-[11px] uppercase tracking-wide text-navy/50">Open submission windows</p>
              <p className="mt-1 text-sm font-semibold text-navy">{selfAttendance.openWindows.length}</p>
              {!selfAttendance.shiftConfigured ? <p className="text-amber-700">No active shift configured — contact HR.</p> : null}
            </div>
          </div>
        ) : null}
        {!hrAttendance && !selfAttendance && !attendanceError ? (
          <p className="mt-2 text-xs text-navy/60">
            {hasEmployeeLink ? 'Loading attendance summary…' : 'No employee profile is linked to this account yet.'}
          </p>
        ) : null}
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
