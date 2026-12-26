'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { apiFetch, HrmsApiError } from '@/lib/api';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await apiFetch<{ message: string }>('/auth/password/reset-request', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      setMessage(res.message);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="card w-full max-w-sm p-8">
        <h1 className="text-xl font-bold text-navy">Reset password</h1>
        <p className="mt-1 text-sm text-navy/60">We will send a single-use reset link if the account exists.</p>
        {message ? <p className="mt-4 rounded-lg bg-ice px-3 py-2 text-sm text-navy" role="status">{message}</p> : null}
        {error ? <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p> : null}
        <form onSubmit={onSubmit} className="mt-5 space-y-4">
          <input aria-label="Work email" type="email" required className="input" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button type="submit" disabled={busy} className="btn-primary w-full">{busy ? 'Sending…' : 'Send reset link'}</button>
        </form>
        <Link href="/login" className="mt-5 inline-block text-xs font-medium text-medical hover:underline">Back to sign in</Link>
      </div>
    </main>
  );
}
