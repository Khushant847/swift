import type { ApiResult } from './types';

// Same-origin under /workforce; Next.js rewrites /workforce/api/* to the HRMS API.
const API_BASE = (process.env.NEXT_PUBLIC_HRMS_API_URL || '/workforce').replace(/\/+$/, '');

export class HrmsApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function csrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|;\s*)swift_hrms_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]!) : null;
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const token = csrfToken();
    // Pre-auth calls (login, MFA verify, password reset) happen before a session/CSRF
    // cookie exists. Send the header when present; the API enforces CSRF server-side
    // for every authenticated state-changing request.
    if (token) headers.set('x-csrf-token', token);
  }
  const res = await fetch(`${API_BASE}/api/v1${path}`, {
    ...init,
    headers,
    credentials: 'include', // HttpOnly session cookie; tokens never in localStorage
    cache: 'no-store',
  });
  let body: ApiResult<T> | null = null;
  try {
    body = (await res.json()) as ApiResult<T>;
  } catch {
    throw new HrmsApiError(res.status, 'Unexpected server response', 'BAD_RESPONSE');
  }
  if (!res.ok || !body?.success) {
    throw new HrmsApiError(res.status, body?.error || 'Request failed', body?.code);
  }
  return body.data;
}
