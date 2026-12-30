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
      setError(err instanceof HrmsApiError ? err.message : 'Request failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="card w-full max-w-md p-8">
        <h1 className="text-xl font-bold text-navy">Reset password</h1>
        <p className="mt-1 text-sm leading-relaxed text-navy/70">
          Enter your work email. If the account exists and email delivery is configured, we will send a single-use reset link.
        </p>
        {message ? <p className="mt-4 rounded-lg bg-ice px-3 py-2 text-sm text-navy" role="status">{message}</p> : null}
        {error ? <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p> : null}
        <form onSubmit={onSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="reset-email" className="mb-1 block text-xs font-semibold text-navy">Work email</label>
            <input
              id="reset-email"
              aria-label="Work email"
              type="email"
              required
              placeholder="name@swiftinstruments.co.in"
              className="input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <button type="submit" disabled={busy} className="btn-primary w-full">{busy ? 'Sending…' : 'Send reset link'}</button>
        </form>

        <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2.5 text-xs leading-relaxed text-amber-900">
          <p className="font-semibold">If you do not receive the email</p>
          <p className="mt-1">
            Password reset emails only arrive when the HRMS email service (SMTP) is configured. If no email comes within a few minutes,
            ask the Owner or HR Admin to reset your password for you: open <strong>Employees</strong>, select your employee profile and use
            <strong> Reset login password</strong>. They will share a temporary password with you directly.
          </p>
          <p className="mt-1">
            For security, this page always shows the same message whether or not the email exists.
          </p>
        </div>

        <Link href="/login" className="mt-5 inline-block text-xs font-medium text-medical hover:underline">Back to sign in</Link>
      </div>
    </main>
  );
}
