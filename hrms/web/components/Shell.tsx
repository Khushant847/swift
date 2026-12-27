'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { LogOut, ShieldCheck } from 'lucide-react';
import { useAuth } from '@/lib/auth';

const MODULES = [
  { label: 'Dashboard', href: '/dashboard', enabled: true },
  { label: 'Employees', href: '/employees', enabled: true },
  { label: 'Attendance', href: '/attendance', enabled: true },
  { label: 'Tasks', href: '/tasks', enabled: true },
  { label: 'Leave', href: '/leave', enabled: true },
  { label: 'Payroll', href: '/payroll', enabled: true },
  { label: 'Reports', href: '/reports', enabled: true },
  { label: 'Notifications', href: '/notifications', enabled: true },
  { label: 'MFA', href: '/security/mfa', enabled: true },
  { label: 'Admin', href: '/admin', enabled: true },
];

export function Shell({ children, title }: { children: ReactNode; title: string }) {
  const { user, grants, logout } = useAuth();
  const router = useRouter();

  async function onLogout() {
    await logout();
    router.replace('/login');
  }

  return (
    <div className="min-h-screen">
      <header className="bg-navy text-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-6 w-6 text-ice" aria-hidden="true" />
            <span className="font-bold tracking-tight">Swift Workforce</span>
            <span className="hidden rounded bg-white/10 px-2 py-0.5 text-[11px] sm:inline">HRMS</span>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <span className="text-ice/80">{user?.fullName || user?.email}</span>
            <button type="button" onClick={onLogout} className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 font-medium hover:bg-white/20">
              <LogOut className="h-3.5 w-3.5" /> Sign out
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-7xl gap-6 px-4 py-6 lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav aria-label="HRMS modules" className="flex gap-2 overflow-x-auto pb-1 lg:block lg:overflow-visible">
          {MODULES.filter((m) => m.label !== 'Admin' || grants.some((g) => g.role === 'SUPER_ADMIN' || g.role === 'HR_ADMIN')).map((m) =>
            m.enabled ? (
              <Link key={m.label} href={m.href} className="block shrink-0 rounded-lg px-3 py-2 text-sm font-medium text-navy hover:bg-white">
                {m.label}
              </Link>
            ) : (
              <span key={m.label} className="block shrink-0 rounded-lg px-3 py-2 text-sm text-navy/40" aria-disabled="true">
                {m.label}
              </span>
            ),
          )}
        </nav>

        <main className="min-w-0 space-y-6">
          <div>
            <h1 className="text-2xl font-bold text-navy">{title}</h1>
            <div className="mt-2 flex flex-wrap gap-2">
              {grants.length ? (
                grants.map((g, i) => (
                  <span key={`${g.role}-${i}`} className="rounded-full bg-medical/10 px-2.5 py-1 text-xs font-semibold text-medical">
                    {g.role}{g.scopeDepartmentId ? ` (dept ${g.scopeDepartmentId.slice(0, 8)}…)` : ''}
                  </span>
                ))
              ) : (
                <span className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-700">No active role grants</span>
              )}
            </div>
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}
