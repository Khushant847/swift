'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';

interface NotificationRow {
  id: string; title: string; body: string; kind: string;
  readAt: string | null; createdAt: string;
}
interface Preferences { emailEnabled: boolean; inAppEnabled: boolean }
interface NotificationResponse { items: NotificationRow[]; preferences: Preferences }

export default function NotificationsPage() {
  const { loading, user } = useAuth();
  const router = useRouter();
  const [items, setItems] = useState<NotificationRow[]>([]);
  const [preferences, setPreferences] = useState<Preferences>({ emailEnabled: true, inAppEnabled: true });
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<NotificationResponse>('/notifications');
      setItems(data.items);
      setPreferences(data.preferences);
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load notifications');
    }
  }, []);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

  async function markRead(id: string) {
    try {
      await apiFetch(`/notifications/${id}/read`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to mark notification as read');
    }
  }

  async function savePreferences(next: Preferences) {
    try {
      const saved = await apiFetch<Preferences>('/notifications/preferences', {
        method: 'PUT',
        body: JSON.stringify(next),
      });
      setPreferences(saved);
      setError(null);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to save preferences');
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  return (
    <Shell title="Notifications">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">Delivery preferences</h2>
        <div className="mt-3 flex flex-wrap gap-6 text-sm text-navy">
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              checked={preferences.inAppEnabled}
              onChange={(e) => void savePreferences({ ...preferences, inAppEnabled: e.target.checked })}
            />
            In-app notifications
          </label>
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              checked={preferences.emailEnabled}
              onChange={(e) => void savePreferences({ ...preferences, emailEnabled: e.target.checked })}
            />
            Email (when configured)
          </label>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-navy">Inbox</h2>
        {items.length === 0 ? (
          <p className="mt-3 text-sm text-navy/60">No notifications yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-100">
            {items.map((n) => (
              <li key={n.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <p className="text-sm font-semibold text-navy">{n.title}</p>
                  <p className="text-xs text-navy/70">{n.body}</p>
                  <p className="mt-0.5 text-[11px] text-navy/50">
                    {n.kind} · {new Date(n.createdAt).toLocaleString('en-IN')}
                  </p>
                </div>
                {n.readAt ? (
                  <span className="text-xs text-navy/40">Read</span>
                ) : (
                  <button type="button" onClick={() => markRead(n.id)} className="rounded-lg border border-medical px-3 py-1 text-xs font-semibold text-medical hover:bg-medical/10">
                    Mark read
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </Shell>
  );
}
