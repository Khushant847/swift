import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Bell, Inbox, RefreshCw, ScrollText } from 'lucide-react';
import { api } from '../lib/api';
import type { NotificationsData } from '../lib/types';
import { cn } from '../lib/utils';

function timeAgo(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

/**
 * Header notification menu. Entries are generated from real backend data
 * (unread enquiries + recent admin activity); handled enquiries disappear on
 * their own once their status changes to contacted/closed.
 */
export function NotificationsMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.get<NotificationsData>('/admin/notifications'),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const unread = data?.unreadCount ?? 0;
  const items = data?.items ?? [];

  function go(href: string) {
    setOpen(false);
    navigate(href);
  }

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(
          'relative flex h-9 w-9 items-center justify-center rounded-lg border transition',
          open ? 'border-brand-300 bg-brand-50 text-brand-700' : 'border-slate-200 text-slate-500 hover:bg-slate-50 hover:text-slate-700',
        )}
      >
        <Bell className="h-4 w-4" />
        {unread > 0 ? (
          <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-bold text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Notifications"
          className="absolute right-0 top-[calc(100%+0.5rem)] z-50 w-[min(22rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl"
        >
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <div className="flex items-center gap-2">
              <p className="text-sm font-semibold text-slate-800">Notifications</p>
              {unread > 0 ? (
                <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-700">{unread} new</span>
              ) : null}
            </div>
            <button
              type="button"
              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              onClick={() => void refetch()}
              aria-label="Refresh notifications"
              title="Refresh"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', isFetching ? 'animate-spin' : '')} />
            </button>
          </div>

          <div className="max-h-80 overflow-y-auto">
            {isLoading ? (
              <div className="space-y-3 px-4 py-4">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex gap-3">
                    <div className="h-8 w-8 shrink-0 animate-pulse rounded-lg bg-slate-100" />
                    <div className="flex-1 space-y-2 py-0.5">
                      <div className="h-3 w-3/4 animate-pulse rounded bg-slate-100" />
                      <div className="h-2.5 w-1/2 animate-pulse rounded bg-slate-100" />
                    </div>
                  </div>
                ))}
              </div>
            ) : isError ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
                <AlertTriangle className="h-6 w-6 text-amber-500" />
                <p className="text-sm font-medium text-slate-700">Could not load notifications</p>
                <button type="button" className="btn-outline !py-1.5 text-xs" onClick={() => void refetch()}>
                  Try again
                </button>
              </div>
            ) : items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-400">
                  <Bell className="h-5 w-5" />
                </span>
                <p className="text-sm font-medium text-slate-700">All caught up</p>
                <p className="text-xs text-slate-500">New enquiries and recent activity will appear here.</p>
              </div>
            ) : (
              <ul className="divide-y divide-slate-100">
                {items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => go(item.href)}
                      className={cn(
                        'flex w-full gap-3 px-4 py-3 text-left transition hover:bg-slate-50',
                        item.unread ? 'bg-blue-50/40' : '',
                      )}
                    >
                      <span
                        className={cn(
                          'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
                          item.kind === 'enquiry' ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-600',
                        )}
                      >
                        {item.kind === 'enquiry' ? <Inbox className="h-4 w-4" /> : <ScrollText className="h-4 w-4" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold text-slate-800">{item.title}</span>
                          {item.unread ? <span className="h-2 w-2 shrink-0 rounded-full bg-brand-600" aria-label="Unread" /> : null}
                        </span>
                        {item.body ? <span className="mt-0.5 block truncate text-xs text-slate-500">{item.body}</span> : null}
                        <span className="mt-1 block text-[11px] text-slate-400">{timeAgo(item.createdAt)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50 px-3 py-2">
            <button type="button" className="text-xs font-semibold text-brand-700 hover:underline" onClick={() => go('/enquiries?status=new')}>
              View new enquiries
            </button>
            <button type="button" className="text-xs font-medium text-slate-500 hover:text-slate-700 hover:underline" onClick={() => go('/audit')}>
              Activity log
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
