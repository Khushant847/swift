'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { Shell } from '@/components/Shell';
import { PasswordInput } from '@/components/PasswordInput';

interface SetupResponse {
  secret: string;
  otpauthUri: string;
}

export default function MfaPage() {
  const { loading, user, grants, refresh } = useAuth();
  const router = useRouter();
  const privileged = grants.some((g) => g.role === 'SUPER_ADMIN' || g.role === 'HR_ADMIN');
  const [setup, setSetup] = useState<SetupResponse | null>(null);
  const [code, setCode] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);

  const startSetup = useCallback(async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      setSetup(await apiFetch<SetupResponse>('/auth/mfa/setup', { method: 'POST' }));
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to start MFA setup');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (user && !user.mfaEnabled && privileged) void startSetup();
  }, [user, privileged, startSetup]);

  async function confirmEnable(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await apiFetch('/auth/mfa/setup/confirm', {
        method: 'POST',
        body: JSON.stringify({ enable: true, code }),
      });
      setSetup(null);
      setCode('');
      await refresh();
      setNotice('Authenticator app enabled. MFA will be required on your next sign-in.');
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'MFA confirmation failed');
    } finally {
      setBusy(false);
    }
  }

  async function disableMfa(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await apiFetch('/auth/mfa/setup/confirm', {
        method: 'POST',
        body: JSON.stringify({ enable: false, code: disableCode }),
      });
      setDisableCode('');
      await refresh();
      setNotice('MFA disabled. Privileged actions are now blocked until you re-enroll.');
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to disable MFA');
    } finally {
      setBusy(false);
    }
  }

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await apiFetch<{ message: string }>('/auth/password/change', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setCurrentPassword('');
      setNewPassword('');
      setNotice(res.message);
      router.replace('/login');
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Password change failed');
    } finally {
      setBusy(false);
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  const passwordChecks = [
    { label: 'At least 12 characters', ok: newPassword.length >= 12 },
    { label: 'One uppercase letter (A-Z)', ok: /[A-Z]/.test(newPassword) },
    { label: 'One lowercase letter (a-z)', ok: /[a-z]/.test(newPassword) },
    { label: 'One number (0-9)', ok: /\d/.test(newPassword) },
  ];
  const passwordReady = passwordChecks.every((check) => check.ok);

  return (
    <Shell title="Security & MFA">
      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      <section className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-navy">Authenticator app (TOTP)</h2>
            <p className="mt-1 text-xs leading-relaxed text-navy/70">
              Status: <strong className="text-navy">{user.mfaEnabled ? 'Enabled' : 'Not enabled'}</strong>
              {privileged ? ' - Mandatory for Owner and HR Admin accounts' : ''}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-navy/60">
              MFA adds a second step after your password: a 6-digit code from an authenticator app such as Google Authenticator, Authy or 1Password.
              Setup: click Generate new secret, add the secret to your app, then enter the current 6-digit code to confirm.
            </p>
          </div>
          {!user.mfaEnabled ? (
            <button type="button" onClick={() => void startSetup()} disabled={busy} className="btn-secondary !py-1.5 text-xs">Generate new secret</button>
          ) : null}
        </div>

        {setup && !user.mfaEnabled ? (
          <form onSubmit={confirmEnable} className="mt-4 space-y-3 rounded-xl border border-navy/10 bg-ice/40 p-4">
            <p className="text-xs font-semibold text-navy">1. Add this secret to your authenticator app (Google Authenticator / 1Password / Authy):</p>
            <code className="block break-all rounded-lg bg-white px-3 py-2 text-sm font-mono text-navy">{setup.secret}</code>
            <p className="text-xs text-navy/60">Manual setup URI: <span className="break-all">{setup.otpauthUri}</span></p>
            <p className="text-xs font-semibold text-navy">2. Enter the 6-digit code to confirm:</p>
            <div className="flex flex-wrap gap-2">
              <input aria-label="Authenticator code" inputMode="numeric" pattern="\d{6}" maxLength={6} required className="input !w-40" placeholder="000000" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
              <button type="submit" disabled={busy || code.length !== 6} className="btn-primary !py-1.5 text-xs">Enable MFA</button>
            </div>
          </form>
        ) : null}

        {user.mfaEnabled ? (
          <form onSubmit={disableMfa} className="mt-4 flex flex-wrap items-end gap-2 rounded-xl border border-amber-200 bg-amber-50/60 p-4">
            <div className="w-full">
              <label htmlFor="disable-code" className="mb-1 block text-xs font-semibold text-navy">Disable MFA (requires current authenticator code)</label>
              <p className="mb-2 text-[11px] leading-relaxed text-amber-900">
                Warning: disabling MFA blocks privileged actions (for Owner/HR Admin) until you set up MFA again. Only disable if you are switching phones.
              </p>
              <input id="disable-code" inputMode="numeric" pattern="\d{6}" maxLength={6} required className="input !w-40" placeholder="000000" value={disableCode} onChange={(e) => setDisableCode(e.target.value.replace(/\D/g, ''))} />
            </div>
            <button type="submit" disabled={busy || disableCode.length !== 6} className="btn-secondary !py-1.5 text-xs">Disable MFA</button>
          </form>
        ) : null}
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-navy">Change password</h2>
        <div className="mt-1 rounded-lg border border-navy/10 bg-ice/50 px-3 py-2 text-xs leading-relaxed text-navy/70">
          <p><strong className="text-navy">Password rules:</strong> minimum 12 characters with at least one uppercase letter, one lowercase letter and one number.
            Do not use common words like password123. Your new password must differ from your last 5 passwords.</p>
          <p className="mt-1">Use the <strong>eye button</strong> in each box to check what you typed. After a successful change, all sessions are signed out and you must sign in again with the new password.</p>
        </div>
        <form onSubmit={changePassword} className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="current-password" className="mb-1 block text-xs font-semibold text-navy">Current password</label>
            <PasswordInput
              id="current-password"
              aria-label="Current password"
              autoComplete="current-password"
              required
              placeholder="Current password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="new-password" className="mb-1 block text-xs font-semibold text-navy">New password</label>
            <PasswordInput
              id="new-password"
              aria-label="New password"
              autoComplete="new-password"
              required
              minLength={12}
              placeholder="New password (12+ chars)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
            <ul className="mt-2 grid grid-cols-2 gap-1 text-[11px]">
              {passwordChecks.map((check) => (
                <li key={check.label} className={check.ok ? 'text-emerald-700' : 'text-navy/60'}>
                  {check.ok ? '✓' : '○'} {check.label}
                </li>
              ))}
            </ul>
          </div>
          <button type="submit" disabled={busy || !passwordReady || currentPassword.length === 0} className="btn-primary sm:col-span-2">
            {busy ? 'Updating…' : 'Update password'}
          </button>
        </form>
      </section>
    </Shell>
  );
}
