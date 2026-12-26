'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { HrmsApiError } from '@/lib/api';

export default function MfaPage() {
  const { verifyMfa } = useAuth();
  const router = useRouter();
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const id = sessionStorage.getItem('hrms_mfa_challenge');
    if (!id) router.replace('/login');
    else setChallengeId(id);
  }, [router]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!challengeId) return;
    setError(null);
    setBusy(true);
    try {
      await verifyMfa(challengeId, code);
      sessionStorage.removeItem('hrms_mfa_challenge');
      router.push('/dashboard');
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Verification failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="card w-full max-w-sm p-8">
        <h1 className="text-xl font-bold text-navy">Two-factor verification</h1>
        <p className="mt-1 text-sm text-navy/60">Enter the 6-digit code from your authenticator app.</p>
        {error ? <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div> : null}
        <form onSubmit={onSubmit} className="mt-5 space-y-4">
          <input
            aria-label="Verification code"
            inputMode="numeric"
            pattern="\d{6}"
            maxLength={6}
            required
            className="input text-center text-2xl tracking-[0.4em]"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          <button type="submit" disabled={busy || !challengeId} className="btn-primary w-full">{busy ? 'Verifying…' : 'Verify'}</button>
        </form>
      </div>
    </main>
  );
}
