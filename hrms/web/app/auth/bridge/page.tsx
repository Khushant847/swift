'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '@/lib/auth';

const API_BASE = (process.env.NEXT_PUBLIC_HRMS_API_URL || '/workforce').replace(/\/+$/, '');

/**
 * Phase 9 SSO bridge callback. Exchanges the single-use CMS token for an
 * independent HRMS session cookie; HRMS never reads CMS cookies or DB rows.
 */
export default function BridgeCallbackPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [error, setError] = useState<string | null>(null);
  // React StrictMode runs effects twice in dev; the bridge code is single-use.
  const attempted = useRef(false);

  useEffect(() => {
    if (attempted.current) return;
    attempted.current = true;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    if (!code || !state) {
      setError('Missing sign-in parameters. Please try again from the admin console.');
      return;
    }
    void (async () => {
      try {
        // Pre-session exchange: no HRMS CSRF cookie exists yet, so this call
        // uses raw fetch (not apiFetch) while keeping credentials same-site.
        const res = await fetch(`${API_BASE}/api/v1/auth/bridge/exchange`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, state }),
        });
        const body = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
        if (!res.ok || !body?.success) {
          throw new Error(body?.error || 'Unable to complete single sign-on.');
        }
        // Remove the short-lived token from the address bar / browser history.
        window.history.replaceState(null, '', window.location.pathname.replace(/\/auth\/bridge.*$/, '/dashboard'));
        await refresh();
        router.replace('/dashboard');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to complete single sign-on.');
      }
    })();
  }, [refresh, router]);

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="card w-full max-w-md p-8 text-center">
        <span className="mx-auto mb-4 inline-flex rounded-xl bg-navy p-2.5 text-white"><ShieldCheck className="h-6 w-6" /></span>
        {error ? (
          <>
            <h1 className="text-lg font-bold text-navy">Swift Workforce sign-in failed</h1>
            <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>
            <div className="mt-5 flex justify-center gap-4 text-xs">
              <Link href="/login" className="font-medium text-medical hover:underline">Sign in with password</Link>
            </div>
          </>
        ) : (
          <>
            <h1 className="text-lg font-bold text-navy">Signing you in…</h1>
            <p className="mt-2 text-sm text-navy/60">Verifying your single-use admin bridge token.</p>
          </>
        )}
      </div>
    </main>
  );
}
