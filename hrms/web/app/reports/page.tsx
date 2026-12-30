'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface ExportRow {
  id: string; kind: string; format: string; status: string; fileBytes: number | null;
  error: string | null; completedAt: string | null; expiresAt: string | null; createdAt: string;
}

interface ReportMeta {
  label: string;
  description: string;
  columns: string[];
}

const REPORT_META: Record<string, ReportMeta> = {
  'own-attendance': {
    label: 'My attendance',
    description: 'Your approved attendance days (present, late, half day, leave, weekly off, holidays) with worked and overtime minutes.',
    columns: ['Employee Code', 'Full Name', 'Work Date', 'Status', 'Worked Minutes', 'Overtime Minutes', 'Corrected'],
  },
  'own-tasks': {
    label: 'My tasks',
    description: 'Tasks assigned to you, including status, priority and due/completion timestamps.',
    columns: ['Title', 'Status', 'Priority', 'Due At', 'Completed At', 'Assigned Code', 'Assigned Name'],
  },
  'own-leave': {
    label: 'My leave',
    description: 'Your leave requests with leave type, dates, number of days and current status.',
    columns: ['Employee Code', 'Full Name', 'Leave Type', 'From Date', 'To Date', 'Days', 'Status', 'Reason'],
  },
  'team-attendance': {
    label: 'Team attendance',
    description: 'Approved attendance for employees in your managed department(s).',
    columns: ['Employee Code', 'Full Name', 'Work Date', 'Status', 'Worked Minutes', 'Overtime Minutes', 'Corrected'],
  },
  'team-tasks': {
    label: 'Team tasks',
    description: 'Tasks assigned to you or to your managed department(s).',
    columns: ['Title', 'Status', 'Priority', 'Due At', 'Completed At', 'Assigned Code', 'Assigned Name'],
  },
  'team-leave': {
    label: 'Team leave',
    description: 'Leave requests for employees in your managed department(s).',
    columns: ['Employee Code', 'Full Name', 'Leave Type', 'From Date', 'To Date', 'Days', 'Status', 'Reason'],
  },
  'employee-directory': {
    label: 'Employee directory',
    description: 'Basic employee list with code, name, status, joining date and department. Sensitive fields are excluded.',
    columns: ['Employee Code', 'Full Name', 'Status', 'Joining Date', 'Department'],
  },
  'attendance': {
    label: 'All attendance',
    description: 'All approved attendance days across the organisation (HR/Owner only).',
    columns: ['Employee Code', 'Full Name', 'Work Date', 'Status', 'Worked Minutes', 'Overtime Minutes', 'Corrected'],
  },
  'tasks': {
    label: 'All tasks',
    description: 'All tasks across the organisation with status, priority and assignee.',
    columns: ['Title', 'Status', 'Priority', 'Due At', 'Completed At', 'Assigned Code', 'Assigned Name'],
  },
  'leave': {
    label: 'All leave',
    description: 'All leave requests across the organisation (HR/Owner only).',
    columns: ['Employee Code', 'Full Name', 'Leave Type', 'From Date', 'To Date', 'Days', 'Status', 'Reason'],
  },
  'payroll': {
    label: 'Payroll',
    description: 'Payroll items with basic, HRA, allowances, overtime, deductions, statutory and net pay (HR/Owner only).',
    columns: ['Period', 'Employee Code', 'Full Name', 'Basic', 'HRA', 'Allowances', 'Incentives', 'Overtime', 'LOP', 'Statutory', 'Advances', 'Deductions', 'Net Pay'],
  },
};

const STATUS_META: Record<string, { label: string; className: string; help: string }> = {
  QUEUED: {
    label: 'Queued',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
    help: 'Waiting for the background worker to generate your CSV. This page refreshes automatically.',
  },
  PROCESSING: {
    label: 'Generating',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
    help: 'The worker is building your CSV. This page refreshes automatically.',
  },
  READY: {
    label: 'Ready',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    help: 'Ready to download. Download links are private and expire in 5 minutes.',
  },
  FAILED: {
    label: 'Failed',
    className: 'bg-red-50 text-red-800 border-red-200',
    help: 'Generation failed. Request a new export; if it fails again, contact the Owner/Admin.',
  },
};

function formatDateTime(value: string | null): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(value));
}

function formatBytes(bytes: number | null): string {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function metaFor(kind: string): ReportMeta {
  return REPORT_META[kind] ?? {
    label: kind,
    description: 'Role-scoped CSV export.',
    columns: [],
  };
}

export default function ReportsPage() {
  const { loading, user } = useAuth();
  const router = useRouter();
  const [kinds, setKinds] = useState<string[]>([]);
  const [exports, setExports] = useState<ExportRow[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    try {
      const [k, list] = await Promise.all([
        apiFetch<string[]>('/reports/kinds'),
        apiFetch<ExportRow[]>('/reports/exports'),
      ]);
      setKinds(k);
      setExports(list);
      setSelected((prev) => prev || k[0] || '');
      if (!silent) setError(null);
    } catch (err) {
      if (!silent) setError(err instanceof HrmsApiError ? err.message : 'Unable to load reports');
    }
  }, []);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

  const hasPendingExport = exports.some((row) => row.status === 'QUEUED' || row.status === 'PROCESSING');
  useEffect(() => {
    if (!hasPendingExport || loading || !user) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 3000);
    return () => clearInterval(timer);
  }, [hasPendingExport, loading, user, load]);

  async function requestExport() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/reports/exports', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ kind: selected, format: 'CSV' }),
      });
      setNotice(`"${metaFor(selected).label}" export requested. Keep this page open — it refreshes automatically and the Download button appears when the CSV is ready.`);
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to request export');
    } finally {
      setBusy(false);
    }
  }

  async function download(id: string) {
    setError(null);
    setNotice(null);
    try {
      const signed = await apiFetch<{ downloadUrl: string; expiresInSeconds: number }>(`/reports/exports/${id}/download`);
      window.open(signed.downloadUrl, '_blank', 'noopener,noreferrer');
      setNotice(`Secure download link opened. The link is valid for ${Math.round(signed.expiresInSeconds / 60)} minutes. If the download did not start, allow pop-ups for this site and click Download again.`);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to download export');
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  const selectedMeta = selected ? metaFor(selected) : null;

  return (
    <Shell title="Reports">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">How reports work</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-relaxed text-navy/70">
          <li>Choose a report type and click <strong>Generate CSV</strong>. The file is created in the background (usually within a few seconds).</li>
          <li>The table below updates automatically. When status becomes <strong>Ready</strong>, click <strong>Download</strong> to open a private download link valid for 5 minutes.</li>
          <li>Generated files expire automatically 24 hours after they are created. You can request a fresh export any time.</li>
          <li>Each export only contains data your role is allowed to see, and only you can view or download your own exports. Max 500 rows per report.</li>
        </ul>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">Request CSV export</h2>
        <p className="mt-1 text-xs leading-relaxed text-navy/60">
          Reports are generated from official approved records (for example, attendance appears only after HR/Owner approval).
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="text-xs font-semibold text-navy/70">
            Report type
            <select
              aria-label="Report type"
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
              className="input mt-1 min-w-[240px]"
            >
              {kinds.map((kind) => <option key={kind} value={kind}>{metaFor(kind).label}</option>)}
            </select>
          </label>
          <button
            type="button"
            disabled={busy || !selected}
            onClick={requestExport}
            className="rounded-lg bg-medical px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Queuing…' : 'Generate CSV'}
          </button>
        </div>

        {selectedMeta ? (
          <div className="mt-4 rounded-lg border border-navy/10 bg-ice/50 p-3 text-xs text-navy/70">
            <p className="font-semibold text-navy">{selectedMeta.label} — what will be in the file</p>
            <p className="mt-1 leading-relaxed">{selectedMeta.description}</p>
            {selectedMeta.columns.length ? (
              <>
                <p className="mt-2 font-semibold text-navy">Expected CSV columns (in order)</p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {selectedMeta.columns.map((column) => (
                    <span key={column} className="rounded border border-navy/10 bg-white px-2 py-0.5 text-[11px] text-navy/70">
                      {column}
                    </span>
                  ))}
                </div>
              </>
            ) : null}
            <p className="mt-2 leading-relaxed">
              The CSV opens in Excel or Google Sheets. Spreadsheet formula characters are escaped automatically for safety.
            </p>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-navy">My exports</h2>
            <p className="mt-1 text-xs text-navy/60">
              {hasPendingExport
                ? 'An export is in progress — refreshing automatically every few seconds.'
                : 'Queued, generated and failed exports from your account.'}
            </p>
          </div>
          <button type="button" onClick={() => void load()} className="btn-secondary !px-3 !py-1.5 text-xs">Refresh list</button>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 text-xs uppercase text-navy/60">
              <tr>
                <th className="py-2 pr-3">Report</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Created (IST)</th>
                <th className="py-2 pr-3">Ready / expires (IST)</th>
                <th className="py-2 pr-3">Size</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {exports.length === 0 ? (
                <tr><td colSpan={6} className="py-3 text-navy/60">No exports requested yet. Choose a report type above and click Generate CSV.</td></tr>
              ) : exports.map((row) => {
                const meta = metaFor(row.kind);
                const status = STATUS_META[row.status] ?? {
                  label: row.status,
                  className: 'bg-slate-100 text-navy border-slate-200',
                  help: '',
                };
                const expired = Boolean(row.status === 'READY' && row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now());
                return (
                  <tr key={row.id} className="border-b border-slate-100 align-top">
                    <td className="py-2 pr-3">
                      <p className="font-medium text-navy">{meta.label}</p>
                      <p className="text-[11px] text-navy/50">{row.kind}</p>
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${status.className}`}>
                        {expired ? 'Expired' : status.label}
                      </span>
                      {row.error ? (
                        <p className="mt-1 max-w-xs text-xs text-red-600">Error: {row.error}</p>
                      ) : (
                        <p className="mt-1 max-w-xs text-[11px] leading-relaxed text-navy/60">{status.help}</p>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-xs text-navy/70">{formatDateTime(row.createdAt)}</td>
                    <td className="py-2 pr-3 text-xs text-navy/70">
                      {row.completedAt ? <p>Generated: {formatDateTime(row.completedAt)}</p> : <p>Not generated yet</p>}
                      {row.expiresAt ? <p>Expires: {formatDateTime(row.expiresAt)}</p> : null}
                    </td>
                    <td className="py-2 pr-3 text-xs text-navy/70">{formatBytes(row.fileBytes)}</td>
                    <td className="py-2 text-right">
                      {row.status === 'READY' && !expired ? (
                        <button type="button" onClick={() => void download(row.id)} className="rounded-lg border border-medical px-3 py-1 text-xs font-semibold text-medical hover:bg-medical/10">
                          Download CSV
                        </button>
                      ) : row.status === 'READY' && expired ? (
                        <span className="text-xs text-navy/60">Expired — request a new export</span>
                      ) : row.status === 'FAILED' ? (
                        <span className="text-xs text-red-700">Request again</span>
                      ) : (
                        <span className="text-xs text-amber-800">Please wait…</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </Shell>
  );
}
