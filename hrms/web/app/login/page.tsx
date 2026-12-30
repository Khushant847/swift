'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '@/lib/auth';
import { HrmsApiError } from '@/lib/api';
import { PasswordInput } from '@/components/PasswordInput';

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
      setError(err instanceof HrmsApiError ? err.message : 'Unable to sign in. Please try again. Check your internet connection.');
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
            <p className="text-xs text-navy/70">Secure HRMS sign in</p>
          </div>
        </div>

        {error ? (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            <p className="font-semibold">{error}</p>
            <p className="mt-1 text-xs leading-relaxed text-red-700/90">
              See the sign-in help below for what to check next.
            </p>
          </div>
        ) : null}

        <form onSubmit={onSubmit} className="space-y-4">
          <div>
            <label htmlFor="email" className="mb-1 block text-xs font-semibold text-navy">Work email</label>
            <input
              id="email"
              type="email"
              autoComplete="username"
              required
              placeholder="name@swiftinstruments.co.in"
              className="input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <p className="mt-1 text-[11px] leading-relaxed text-navy/60">
              Use the email address set by Owner/HR. For employee logins this is your work email from your employee profile.
            </p>
          </div>
          <div>
            <label htmlFor="password" className="mb-1 block text-xs font-semibold text-navy">Password</label>
            <PasswordInput
              id="password"
              autoComplete="current-password"
              required
              placeholder="Enter your password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <p className="mt-1 text-[11px] leading-relaxed text-navy/60">
              Passwords are case-sensitive. Click the <strong>eye button</strong> inside the password box to check what you typed.
            </p>
          </div>
          <button type="submit" disabled={busy} className="btn-primary w-full">{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>

        <div className="mt-5 flex items-center justify-between text-xs">
          <Link href="/forgot-password" className="font-medium text-medical hover:underline">Forgot password?</Link>
          <span className="text-navy/60">Authorized personnel only</span>
        </div>

        <div className="mt-5 rounded-lg border border-navy/10 bg-ice/60 px-3 py-2.5 text-[11px] leading-relaxed text-navy/70">
          <p className="font-semibold text-navy">Why sign-in can fail and how to fix it</p>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            <li><strong>Wrong email or password:</strong> re-check spelling, spaces and Caps Lock. Use the eye button to verify the password.</li>
            <li><strong>Account temporarily locked:</strong> 5 wrong password attempts lock sign-in for 15 minutes. Wait for the time shown in the message, then try again.</li>
            <li><strong>Account inactive:</strong> your login was disabled. Ask Owner/HR to reactivate it.</li>
            <li><strong>MFA required:</strong> after the correct password you must enter the 6-digit code from your authenticator app.</li>
            <li><strong>Employee login not created or password forgotten:</strong> only Owner/HR can create or reset logins from Employees &gt; your profile. Password reset email works only if email delivery is configured; otherwise ask Owner/HR to reset it.</li>
          </ul>
        </div>
      </div>
    </main>
  );
}
