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

export default function ReportsPage() {
  const { loading, user } = useAuth();
  const router = useRouter();
  const [kinds, setKinds] = useState<string[]>([]);
  const [exports, setExports] = useState<ExportRow[]>([]);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [k, list] = await Promise.all([
        apiFetch<string[]>('/reports/kinds'),
        apiFetch<ExportRow[]>('/reports/exports'),
      ]);
      setKinds(k);
      setExports(list);
      setSelected((prev) => prev || k[0] || '');
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load reports');
    }
  }, []);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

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
      setNotice('Export queued. A notification will appear when the CSV is ready.');
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to request export');
    } finally {
      setBusy(false);
    }
  }

  async function download(id: string) {
    setError(null);
    try {
      const signed = await apiFetch<{ downloadUrl: string; expiresInSeconds: number }>(`/reports/exports/${id}/download`);
      window.open(signed.downloadUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to download export');
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Reports">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">Request CSV export</h2>
        <p className="mt-1 text-xs text-navy/60">
          Role-scoped, generated in a background worker into private storage. Download links expire in 5 minutes.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <select
            aria-label="Report type"
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          >
            {kinds.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </select>
          <button
            type="button"
            disabled={busy || !selected}
            onClick={requestExport}
            className="rounded-lg bg-medical px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Queuing…' : 'Generate CSV'}
          </button>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">My exports</h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 text-xs uppercase text-navy/60">
              <tr><th className="py-2 pr-3">Report</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Created</th><th className="py-2" /></tr>
            </thead>
            <tbody>
              {exports.length === 0 ? (
                <tr><td colSpan={4} className="py-3 text-navy/60">No exports requested yet.</td></tr>
              ) : exports.map((row) => (
                <tr key={row.id} className="border-b border-slate-100">
                  <td className="py-2 pr-3 font-medium text-navy">{row.kind}</td>
                  <td className="py-2 pr-3">
                    <span className="rounded bg-slate-100 px-2 py-0.5 text-xs">{row.status}</span>
                    {row.error ? <span className="ml-2 text-xs text-red-600">{row.error}</span> : null}
                  </td>
                  <td className="py-2 pr-3 text-xs text-navy/60">{new Date(row.createdAt).toLocaleString('en-IN')}</td>
                  <td className="py-2 text-right">
                    {row.status === 'READY' ? (
                      <button type="button" onClick={() => download(row.id)} className="rounded-lg border border-medical px-3 py-1 text-xs font-semibold text-medical hover:bg-medical/10">
                        Download
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </Shell>
  );
}
