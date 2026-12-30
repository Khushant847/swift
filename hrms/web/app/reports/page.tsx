'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { FileSpreadsheet, FileText, Braces, Code2, Table2 } from 'lucide-react';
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

interface PreviewData {
  kind: string;
  label: string;
  columns: string[];
  rows: Array<Array<string | number | boolean | null>>;
  rowCount: number;
  generatedAt: string;
  maxRows: number;
}

type ReportFormat = 'CSV' | 'XLSX' | 'PDF' | 'JSON' | 'HTML';

const FORMATS: Array<{
  id: ReportFormat;
  label: string;
  short: string;
  description: string;
}> = [
  { id: 'XLSX', label: 'Excel (.xlsx)', short: 'Excel', description: 'Formatted workbook with bold header, frozen header row, filters and auto column widths.' },
  { id: 'PDF', label: 'PDF (.pdf)', short: 'PDF', description: 'Print-ready landscape document with repeated headers and page numbers.' },
  { id: 'CSV', label: 'CSV (.csv)', short: 'CSV', description: 'Simple comma-separated file for Excel, Google Sheets or any data tool.' },
  { id: 'HTML', label: 'HTML (.html)', short: 'HTML', description: 'Neat styled report page that opens in a browser and can be printed or saved as PDF.' },
  { id: 'JSON', label: 'JSON (.json)', short: 'JSON', description: 'Structured array of row objects for backups and integrations.' },
];

function formatIcon(format: string) {
  if (format === 'XLSX' || format === 'CSV') return <FileSpreadsheet aria-hidden="true" className="h-4 w-4" />;
  if (format === 'PDF') return <FileText aria-hidden="true" className="h-4 w-4" />;
  if (format === 'JSON') return <Braces aria-hidden="true" className="h-4 w-4" />;
  if (format === 'HTML') return <Code2 aria-hidden="true" className="h-4 w-4" />;
  return <Table2 aria-hidden="true" className="h-4 w-4" />;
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
    help: 'Waiting for the background worker to generate your file. This page refreshes automatically.',
  },
  PROCESSING: {
    label: 'Generating',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
    help: 'The worker is building your file. This page refreshes automatically.',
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
  if (!value) return '-';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(value));
}

function formatBytes(bytes: number | null): string {
  if (!bytes) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function metaFor(kind: string): ReportMeta {
  return REPORT_META[kind] ?? {
    label: kind,
    description: 'Role-scoped report.',
    columns: [],
  };
}

function formatLabel(format: string): string {
  return FORMATS.find((f) => f.id === format)?.short ?? format;
}

function PreviewTable({ preview }: { preview: PreviewData }) {
  if (preview.rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-navy/15 bg-ice/30 px-4 py-8 text-center text-sm text-navy/70">
        No records found for <strong>{preview.label}</strong> yet. Once data is approved/recorded, it will appear here
        and in your exports.
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-lg border border-navy/10">
      <div className="max-h-[520px] overflow-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-navy text-white">
            <tr>
              {preview.columns.map((column) => (
                <th key={column} scope="col" className="whitespace-nowrap border-r border-white/10 px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wide last:border-r-0">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.rows.map((row, rowIndex) => (
              <tr key={rowIndex} className="border-b border-slate-100 last:border-b-0 even:bg-ice/40 hover:bg-medical/5">
                {preview.columns.map((column, colIndex) => {
                  const cell = row[colIndex];
                  const numeric = typeof cell === 'number';
                  const display = cell === null || cell === undefined || cell === ''
                    ? <span className="text-navy/40">-</span>
                    : String(cell);
                  return (
                    <td
                      key={column}
                      className={`border-r border-slate-100 px-3 py-2 align-top last:border-r-0 ${numeric ? 'text-right tabular-nums whitespace-nowrap' : 'break-words'}`}
                    >
                      {display}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function ReportsPage() {
  const { loading, user } = useAuth();
  const router = useRouter();
  const [kinds, setKinds] = useState<string[]>([]);
  const [exports, setExports] = useState<ExportRow[]>([]);
  const [selected, setSelected] = useState('');
  const [format, setFormat] = useState<ReportFormat>('XLSX');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    try {
      const [k, list] = await Promise.all([
        apiFetch<string[]>('/reports/kinds'),
        apiFetch<ExportRow[]>('/reports/exports'),
      ]);
      setKinds(k);
      setExports(list);
      setSelected((prev) => (prev && k.includes(prev) ? prev : k[0] || ''));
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

  const loadPreview = useCallback(async (kind: string) => {
    if (!kind) { setPreview(null); return; }
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const data = await apiFetch<PreviewData>(`/reports/preview/${encodeURIComponent(kind)}`);
      setPreview(data);
    } catch (err) {
      setPreview(null);
      setPreviewError(err instanceof HrmsApiError ? err.message : 'Unable to load report preview');
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  useEffect(() => {
    if (loading || !user || !selected) return;
    void loadPreview(selected);
  }, [loading, user, selected, loadPreview]);

  const hasPendingExport = exports.some((row) => row.status === 'QUEUED' || row.status === 'PROCESSING');
  useEffect(() => {
    if (!hasPendingExport || loading || !user) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 3000);
    return () => clearInterval(timer);
  }, [hasPendingExport, loading, user, load]);

  async function requestFormat(targetFormat: ReportFormat) {
    if (!selected) return;
    await apiFetch('/reports/exports', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ kind: selected, format: targetFormat }),
    });
  }

  async function requestExport() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await requestFormat(format);
      setNotice(`"${metaFor(selected).label}" ${formatLabel(format)} export requested. Keep this page open - it refreshes automatically and the Download button appears when the file is ready.`);
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to request export');
    } finally {
      setBusy(false);
    }
  }

  async function requestAllFormats() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const failed: string[] = [];
    for (const item of FORMATS) {
      try {
        await requestFormat(item.id);
      } catch (err) {
        failed.push(`${item.short}: ${err instanceof HrmsApiError ? err.message : 'failed'}`);
      }
    }
    try {
      if (failed.length) {
        setError(`Some formats could not be queued - ${failed.slice(0, 2).join('; ')}${failed.length > 2 ? `; +${failed.length - 2} more` : ''}`);
      }
      if (failed.length < FORMATS.length) {
        setNotice(`Requested ${FORMATS.length - failed.length} format${FORMATS.length - failed.length === 1 ? '' : 's'} for "${metaFor(selected).label}". They will appear below and refresh automatically.`);
      }
      await load();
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
  const selectedFormat = FORMATS.find((f) => f.id === format) ?? FORMATS[0]!;

  return (
    <Shell title="Reports">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">How reports work</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-relaxed text-navy/70">
          <li>Choose a report type to see a <strong>live neat preview</strong> below, then download it in any format: Excel, PDF, CSV, HTML or JSON.</li>
          <li>Click <strong>Generate</strong> for one format, or <strong>Generate all 5 formats</strong> to queue every format at once. The worker creates files in the background (usually a few seconds) and this page refreshes automatically.</li>
          <li>When status becomes <strong>Ready</strong>, click <strong>Download</strong> to open a private download link valid for 5 minutes.</li>
          <li>Generated files expire automatically 24 hours after they are created. You can request a fresh export any time. Max 500 rows per report.</li>
          <li>Each export and preview only contains data your role is allowed to see, and only you can view or download your own exports. Generating all 5 formats counts as 5 of your 10 exports per hour.</li>
        </ul>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">1. Choose report</h2>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="text-xs font-semibold text-navy/70">
            Report type
            <select
              aria-label="Report type"
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
              className="input mt-1 min-w-[260px]"
            >
              {kinds.map((kind) => <option key={kind} value={kind}>{metaFor(kind).label}</option>)}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void loadPreview(selected)}
            disabled={!selected || previewLoading}
            className="btn-secondary !px-3 !py-2 text-xs"
          >
            {previewLoading ? 'Loading preview…' : 'Refresh preview'}
          </button>
        </div>

        {selectedMeta ? (
          <div className="mt-4 rounded-lg border border-navy/10 bg-ice/50 p-3 text-xs text-navy/70">
            <p className="font-semibold text-navy">{selectedMeta.label} - what will be in the file</p>
            <p className="mt-1 leading-relaxed">{selectedMeta.description}</p>
            {selectedMeta.columns.length ? (
              <>
                <p className="mt-2 font-semibold text-navy">Columns included (in order)</p>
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
              All formats contain the same rows and columns. Spreadsheet formula characters are neutralized automatically for safety.
              Preview shows up to 500 rows and never exposes data outside your role scope.
            </p>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-navy">2. Live preview</h2>
            <p className="mt-1 text-xs leading-relaxed text-navy/60">
              Neat on-screen view of the exact role-scoped data that will be exported.
            </p>
          </div>
          {preview ? (
            <p className="text-[11px] text-navy/60">
              {preview.rowCount} row{preview.rowCount === 1 ? '' : 's'} - generated {formatDateTime(preview.generatedAt)} IST
            </p>
          ) : null}
        </div>
        <div className="mt-3">
          {previewLoading ? (
            <p role="status" className="rounded-lg border border-navy/10 bg-ice/30 px-4 py-8 text-center text-sm text-navy/60">Loading preview…</p>
          ) : previewError ? (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-900">
              Preview unavailable: {previewError}
            </div>
          ) : preview ? (
            <PreviewTable preview={preview} />
          ) : (
            <p className="rounded-lg border border-dashed border-navy/15 bg-ice/30 px-4 py-8 text-center text-sm text-navy/60">
              Select a report type to load the preview.
            </p>
          )}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">3. Choose format and generate</h2>
        <p className="mt-1 text-xs leading-relaxed text-navy/60">
          Same data, available in every common format. For privileged reports (Owner/HR Admin), MFA must be enabled.
        </p>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {FORMATS.map((item) => {
            const active = format === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFormat(item.id)}
                className={`rounded-xl border p-3 text-left transition ${active ? 'border-medical bg-medical/5 shadow-sm ring-1 ring-medical/30' : 'border-slate-200 bg-white hover:border-medical/40 hover:bg-ice/30'}`}
              >
                <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${active ? 'text-medical' : 'text-navy'}`}>
                  {formatIcon(item.id)}
                  {item.label}
                </span>
                <span className="mt-1 block text-[11px] leading-relaxed text-navy/60">{item.description}</span>
              </button>
            );
          })}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || !selected}
            onClick={requestExport}
            className="rounded-lg bg-medical px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Queuing…' : `Generate ${selectedFormat.short}`}
          </button>
          <button
            type="button"
            disabled={busy || !selected}
            onClick={requestAllFormats}
            className="btn-secondary text-sm disabled:opacity-50"
          >
            Generate all 5 formats
          </button>
          {selectedMeta ? (
            <span className="text-[11px] text-navy/60">
              Generating for: <strong className="text-navy">{selectedMeta.label}</strong>
            </span>
          ) : null}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-navy">My exports</h2>
            <p className="mt-1 text-xs text-navy/60">
              {hasPendingExport
                ? 'An export is in progress - refreshing automatically every few seconds.'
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
                <th className="py-2 pr-3">Format</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Created (IST)</th>
                <th className="py-2 pr-3">Ready / expires (IST)</th>
                <th className="py-2 pr-3">Size</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {exports.length === 0 ? (
                <tr><td colSpan={7} className="py-3 text-navy/60">No exports requested yet. Choose a report and format above, then click Generate.</td></tr>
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
                      <span className="inline-flex items-center gap-1 rounded-full border border-navy/15 bg-ice/60 px-2 py-0.5 text-[11px] font-semibold text-navy">
                        {formatIcon(row.format)}
                        {formatLabel(row.format)}
                      </span>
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
                          Download {formatLabel(row.format)}
                        </button>
                      ) : row.status === 'READY' && expired ? (
                        <span className="text-xs text-navy/60">Expired - request a new export</span>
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
