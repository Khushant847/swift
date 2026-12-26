'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '@/lib/auth';
import { HrmsApiError } from '@/lib/api';

export default function LoginPage() {
  const { login } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await login(email, password);
      if (res.mfaRequired && res.challengeId) {
        sessionStorage.setItem('hrms_mfa_challenge', res.challengeId);
        router.push('/mfa');
      } else {
        router.push('/dashboard');
      }
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to sign in. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="card w-full max-w-md p-8">
        <div className="mb-6 flex items-center gap-3">
          <span className="rounded-xl bg-navy p-2.5 text-white"><ShieldCheck className="h-6 w-6" /></span>
          <div>
            <h1 className="text-xl font-bold text-navy">Swift Workforce</h1>
            <p className="text-xs text-navy/60">Secure HRMS sign in</p>
          </div>
        </div>

        {error ? (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>
        ) : null}

        <form onSubmit={onSubmit} className="space-y-4">
          <div>
            <label htmlFor="email" className="mb-1 block text-xs font-semibold text-navy">Work email</label>
            <input id="email" type="email" autoComplete="username" required className="input" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div>
            <label htmlFor="password" className="mb-1 block text-xs font-semibold text-navy">Password</label>
            <input id="password" type="password" autoComplete="current-password" required className="input" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <button type="submit" disabled={busy} className="btn-primary w-full">{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>

        <div className="mt-5 flex items-center justify-between text-xs">
          <Link href="/forgot-password" className="font-medium text-medical hover:underline">Forgot password?</Link>
          <span className="text-navy/50">Authorized personnel only</span>
        </div>
      </div>
    </main>
  );
}
