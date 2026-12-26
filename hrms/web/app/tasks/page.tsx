'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface TaskRow {
  id: string; title: string; description: string | null; priority: string; status: string;
  dueAt: string | null; assignedToEmployeeId: string | null; assignedToDepartmentId: string | null;
}
interface CommentRow { id: string; body: string; authorId: string; createdAt: string }
interface TaskDetail extends TaskRow { comments: CommentRow[]; reviews: { id: string; decision: string; note: string | null }[] }
interface Department { id: string; name: string }

export default function TasksPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const canWrite = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const isManager = grants.some((g) => g.role === 'MANAGER');
  const [rows, setRows] = useState<TaskRow[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ title: '', priority: 'MEDIUM', assignedToDepartmentId: '', dueAt: '' });
  const [comment, setComment] = useState('');

  const load = useCallback(async () => {
    try {
      const [tasks, depts] = await Promise.all([
        apiFetch<TaskRow[]>('/tasks?limit=100'),
        apiFetch<Department[]>('/departments'),
      ]);
      setRows(tasks);
      setDepartments(depts);
      setForm((f) => ({ ...f, assignedToDepartmentId: f.assignedToDepartmentId || depts[0]?.id || '' }));
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load tasks');
    }
  }, []);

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
      if (detail) {
        setDetail(await apiFetch<TaskDetail>(`/tasks/${detail.id}`));
      }
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    await post('/tasks', {
      title: form.title,
      priority: form.priority,
      assignedToDepartmentId: form.assignedToDepartmentId || undefined,
      dueAt: form.dueAt ? new Date(`${form.dueAt}T18:30:00.000Z`).toISOString() : undefined,
    }, 'Task created');
    setForm((f) => ({ ...f, title: '', dueAt: '' }));
  }

  async function onOpen(id: string) {
    setDetail(null);
    try {
      setDetail(await apiFetch<TaskDetail>(`/tasks/${id}`));
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load task');
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Tasks">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">Tasks in your authorized scope</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Title</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Priority</th><th className="px-5 py-3">Due (IST)</th><th className="px-5 py-3">Actions</th></tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id} className="border-t border-navy/5">
                  <td className="px-5 py-3 font-medium">{t.title}</td>
                  <td className="px-5 py-3">{t.status}</td>
                  <td className="px-5 py-3">{t.priority}</td>
                  <td className="px-5 py-3">{t.dueAt ? t.dueAt.slice(0, 16).replace('T', ' ') : '—'}</td>
                  <td className="px-5 py-3 flex flex-wrap gap-2">
                    <button type="button" onClick={() => void onOpen(t.id)} className="btn-secondary !px-2.5 !py-1 text-xs">Open</button>
                    {((t.assignedToEmployeeId && t.assignedToEmployeeId === user.employee?.id) || canWrite) && t.status === 'TODO' ? (
                      <button type="button" disabled={busy} onClick={() => void post(`/tasks/${t.id}/start`, {}, 'Task started')} className="btn-secondary !px-2.5 !py-1 text-xs">Start</button>
                    ) : null}
                    {((t.assignedToEmployeeId && t.assignedToEmployeeId === user.employee?.id) || canWrite) && t.status === 'IN_PROGRESS' ? (
                      <button type="button" disabled={busy} onClick={() => void post(`/tasks/${t.id}/submit`, {}, 'Submitted for review')} className="btn-primary !px-2.5 !py-1 text-xs">Submit</button>
                    ) : null}
                    {(canWrite || isManager) && t.status === 'SUBMITTED_FOR_REVIEW' ? (
                      <>
                        <button type="button" disabled={busy} onClick={() => void post(`/tasks/${t.id}/review`, { decision: 'APPROVED' }, 'Task completed')} className="btn-primary !px-2.5 !py-1 text-xs">Approve</button>
                        <button type="button" disabled={busy} onClick={() => void post(`/tasks/${t.id}/review`, { decision: 'REJECTED' }, 'Task rejected')} className="btn-secondary !px-2.5 !py-1 text-xs">Reject</button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
              {!rows.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No tasks in scope yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      {detail ? (
        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">{detail.title}</h2>
          <p className="mt-1 text-xs text-navy/60">{detail.description || 'No description'}</p>
          <h3 className="mt-4 text-xs font-semibold uppercase text-navy/60">Comments</h3>
          <ul className="mt-2 space-y-1 text-xs">
            {detail.comments.map((c) => <li key={c.id} className="rounded bg-ice/60 px-3 py-1.5">{c.body}</li>)}
            {!detail.comments.length ? <li className="text-navy/60">No comments.</li> : null}
          </ul>
          <form
            className="mt-3 flex gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              await post(`/tasks/${detail.id}/comments`, { body: comment }, 'Comment added');
              setComment('');
            }}
          >
            <input aria-label="Comment" required className="input" placeholder="Add a comment" value={comment} onChange={(e) => setComment(e.target.value)} />
            <button type="submit" disabled={busy} className="btn-secondary">Post</button>
          </form>
        </section>
      ) : null}

      {canWrite ? (
        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">Assign task</h2>
          <form onSubmit={onCreate} className="mt-3 grid gap-3 sm:grid-cols-3">
            <input aria-label="Task title" required className="input" placeholder="Task title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            <select aria-label="Department" required className="input" value={form.assignedToDepartmentId} onChange={(e) => setForm({ ...form, assignedToDepartmentId: e.target.value })}>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <input aria-label="Due date" type="date" className="input" value={form.dueAt} onChange={(e) => setForm({ ...form, dueAt: e.target.value })} />
            <button type="submit" disabled={busy || !departments.length} className="btn-primary">Create task</button>
          </form>
        </section>
      ) : null}
    </Shell>
  );
}
