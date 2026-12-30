'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError } from '@/lib/api';
import { uploadAttendanceEvidence } from '@/lib/upload';
import { Shell } from '@/components/Shell';

interface DayRecord {
  attendanceDate: string;
  status: string;
  workedMinutes: number;
  overtimeMinutes: number;
  source: string;
  isCorrected: boolean;
  firstInUtc: string | null;
  lastOutUtc: string | null;
}

interface AttendanceWindow {
  attendanceDate: string;
  deadlineUtc: string;
  remainingSeconds: number;
  approaching: boolean;
}

interface AttendanceRequestRow {
  id: string;
  employeeId: string;
  requestType: string;
  attendanceDate: string;
  requestedCheckInUtc: string;
  requestedCheckOutUtc: string;
  reason: string;
  attachmentDocumentId: string | null;
  status: string;
  computedStatus: string;
  computedWorkedMinutes: number;
  computedOvertimeMinutes: number;
  approvedCheckInUtc: string | null;
  approvedCheckOutUtc: string | null;
  approvedStatus: string | null;
  approvedWorkedMinutes: number | null;
  approvedOvertimeMinutes: number | null;
  isPartiallyApproved: boolean;
  windowDeadlineUtc: string;
  submittedAt: string;
  decidedBy: string | null;
  decidedByRole: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  payrollOverride: boolean;
  payrollOverrideReason: string | null;
  employee?: {
    id: string;
    employeeCode: string;
    fullName: string;
    departmentId: string;
    department: { id: string; name: string } | null;
  };
  approver?: { id: string; fullName: string; email: string } | null;
  submitter?: { id: string; fullName: string; email: string } | null;
  hasAttachment?: boolean;
  attachment?: { id: string; originalName: string | null; mimeType: string; sizeBytes: number; uploadedAt: string } | null;
}

interface ShiftRule {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  breakMinutes: number;
  weeklyOffDays: number[];
  effectiveFrom: string;
}

interface EmployeeDashboard {
  serverTime: string;
  todayKey: string;
  month: string;
  employee: { id: string; employeeCode: string; fullName: string; status: string; department: { id: string; name: string } | null };
  shiftConfigured: boolean;
  todayShift: ShiftRule | null;
  shiftRules: ShiftRule[];
  today: DayRecord | null;
  summary: {
    byStatus: Record<string, number>;
    presentDays: number;
    halfDays: number;
    absentDays: number;
    leaveDays: number;
    weeklyOffDays: number;
    holidays: number;
    workedMinutes: number;
    overtimeMinutes: number;
  };
  requestCounts: { PENDING: number; APPROVED: number; REJECTED: number };
  calendarDays: DayRecord[];
  monthRequests: AttendanceRequestRow[];
  recentRequests: AttendanceRequestRow[];
  openWindows: AttendanceWindow[];
  approachingWindow: AttendanceWindow | null;
}

interface HrDashboard {
  serverTime: string;
  todayKey: string;
  counts: {
    pending: number;
    submittedToday: number;
    approved: number;
    rejected: number;
    todayApproved: number;
    todayRejected: number;
    expiredWindows: number;
  };
  expiredWindowRange: { from: string; to: string };
}

interface RequestListResponse {
  items: AttendanceRequestRow[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

interface AuditRow {
  id: string;
  action: string;
  actorRole: string;
  actorUserId: string;
  attendanceDate: string;
  reason: string;
  requestedTimes: { checkInUtc?: string; checkOutUtc?: string } | null;
  approverUserId: string | null;
  approverRole: string | null;
  decisionAt: string | null;
  rejectionReason: string | null;
  originalValues: Record<string, unknown> | null;
  updatedValues: Record<string, unknown> | null;
  createdAt: string;
}

interface Shift {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  breakMinutes: number;
  weeklyOffDays: number[];
  effectiveFrom: string;
  isActive: boolean;
}

interface Holiday { id: string; name: string; date: string; isPaid: boolean }
interface Department { id: string; name: string }

const REQUEST_TYPES = ['COMPLETE_ATTENDANCE', 'MISSED_CHECK_IN', 'MISSED_CHECK_OUT', 'ATTENDANCE_CORRECTION'] as const;
const REQUEST_TYPE_LABEL: Record<string, string> = {
  COMPLETE_ATTENDANCE: 'Complete Attendance Request',
  MISSED_CHECK_IN: 'Missed Check-in',
  MISSED_CHECK_OUT: 'Missed Check-out',
  ATTENDANCE_CORRECTION: 'Attendance Correction',
};
const STATUS_LABEL: Record<string, string> = {
  PRESENT: 'Present',
  ABSENT: 'Absent',
  HALF_DAY: 'Half Day',
  LATE: 'Late',
  EARLY_DEPARTURE: 'Early Departure',
  LEAVE: 'Leave',
  WEEKLY_OFF: 'Weekly Off',
  HOLIDAY: 'Holiday',
  MISSING_PUNCH: 'Missing Punch',
  PENDING_CORRECTION: 'Pending Correction',
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_LABEL: Record<string, string> = {
  PRESENT: 'Present', ABSENT: 'Absent', HALF_DAY: 'Half', LATE: 'Late',
  EARLY_DEPARTURE: 'Early', LEAVE: 'Leave', WEEKLY_OFF: 'Off', HOLIDAY: 'Holiday',
};

function requestStatusLabel(r: AttendanceRequestRow): string {
  if (r.status === 'APPROVED' && r.isPartiallyApproved) return 'Partially Approved';
  return STATUS_LABEL[r.status] ?? r.status;
}

function statusClass(status: string): string {
  switch (status) {
    case 'PRESENT': return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'LATE':
    case 'EARLY_DEPARTURE':
    case 'HALF_DAY':
    case 'PENDING': return 'bg-amber-50 text-amber-700 border-amber-200';
    case 'ABSENT':
    case 'REJECTED': return 'bg-red-50 text-red-700 border-red-200';
    case 'APPROVED': return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    default: return 'bg-ice text-navy/70 border-navy/10';
  }
}

function formatIstTime(iso: string | null): string {
  if (!iso) return '-';
  return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
}

function istHmFromIso(iso: string | null): string {
  if (!iso) return '';
  const shifted = new Date(new Date(iso).getTime() + 330 * 60_000);
  return `${String(shifted.getUTCHours()).padStart(2, '0')}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`;
}

function formatIstDateTime(iso: string | null): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(iso));
}

function formatIstClock(ms: number): string {
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(ms))} IST`;
}

function istTodayKey(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

/** Pick the latest active shift rule effective on or before the attendance date (IST). */
function pickShiftRule(rules: ShiftRule[], dateKey: string): ShiftRule | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const applicable = rules
    .filter((rule) => rule.effectiveFrom.slice(0, 10) <= dateKey)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  return applicable[0] ?? null;
}

function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

function formatRemaining(deadlineUtc: string, nowMs: number): string {
  const diff = new Date(deadlineUtc).getTime() - nowMs;
  if (diff <= 0) return 'Closed';
  const totalSeconds = Math.floor(diff / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, 1)));
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export default function AttendancePage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const isHr = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const isOwner = grants.some((g) => g.role === 'SUPER_ADMIN');
  const hasEmployeeLink = Boolean(user?.employee?.id);

  const [month, setMonth] = useState('');
  const [selfData, setSelfData] = useState<EmployeeDashboard | null>(null);
  const [hrData, setHrData] = useState<HrDashboard | null>(null);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [serverOffset, setServerOffset] = useState(0);
  const [nowMs, setNowMs] = useState(Date.now());
  const [reloadKey, setReloadKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [form, setForm] = useState({
    requestType: 'COMPLETE_ATTENDANCE', attendanceDate: '', checkInTime: '09:00', checkOutTime: '18:00', reason: '',
  });
  const [timesEdited, setTimesEdited] = useState(false);
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);

  const [listData, setListData] = useState<RequestListResponse | null>(null);
  const [listPage, setListPage] = useState(1);
  const [filterForm, setFilterForm] = useState({
    employee: '', departmentId: '', date: '', from: '', to: '', type: '', status: '', approver: '',
  });
  const [appliedFilters, setAppliedFilters] = useState(filterForm);

  const [reviewRequest, setReviewRequest] = useState<AttendanceRequestRow | null>(null);
  const [decision, setDecision] = useState<'APPROVED' | 'REJECTED'>('APPROVED');
  const [decisionReason, setDecisionReason] = useState('');
  const [approvedCheckInTime, setApprovedCheckInTime] = useState('');
  const [approvedCheckOutTime, setApprovedCheckOutTime] = useState('');
  const [payrollOverride, setPayrollOverride] = useState(false);
  const [payrollOverrideReason, setPayrollOverrideReason] = useState('');
  const [auditLogs, setAuditLogs] = useState<AuditRow[] | null>(null);

  const [shiftForm, setShiftForm] = useState({
    name: '', startTime: '09:00', endTime: '18:00', graceMinutes: 15, breakMinutes: 60,
    weeklyOffDays: [0] as number[], effectiveFrom: '',
  });
  const [holidayForm, setHolidayForm] = useState({ name: '', date: '', isPaid: true });

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);

  useEffect(() => {
    if (!month) setMonth(istTodayKey().slice(0, 7));
  }, [month]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Keep attendance data fresh without manual reload; also refresh when the tab becomes visible again.
  useEffect(() => {
    if (loading || !user) return;
    const refresh = () => setReloadKey((k) => k + 1);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 30000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loading, user]);

  // Auto-fill attendance date and shift timings. Manual time edits are preserved until date changes.
  useEffect(() => {
    if (!selfData) return;
    const rules = selfData.shiftRules ?? [];
    setForm((f) => {
      if (!f.attendanceDate) {
        const rule = pickShiftRule(rules, selfData.todayKey);
        return {
          ...f,
          attendanceDate: selfData.todayKey,
          checkInTime: rule?.startTime ?? f.checkInTime,
          checkOutTime: rule?.endTime ?? f.checkOutTime,
        };
      }
      if (timesEdited) return f;
      const rule = pickShiftRule(rules, f.attendanceDate);
      if (!rule) return f;
      if (f.checkInTime === rule.startTime && f.checkOutTime === rule.endTime) return f;
      return { ...f, checkInTime: rule.startTime, checkOutTime: rule.endTime };
    });
  }, [selfData, timesEdited]);

  const bump = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    if (loading || !user || !month) return;
    let active = true;
    (async () => {
      try {
        if (hasEmployeeLink) {
          const data = await apiFetch<EmployeeDashboard>(`/attendance/me/dashboard?month=${month}`);
          if (!active) return;
          setSelfData(data);
          setServerOffset(new Date(data.serverTime).getTime() - Date.now());
        } else {
          setSelfData(null);
        }
        if (isHr) {
          const [dashboard, shiftRows, holidayRows, deptRows] = await Promise.all([
            apiFetch<HrDashboard>('/attendance/dashboard'),
            apiFetch<Shift[]>('/attendance/shifts'),
            apiFetch<Holiday[]>('/attendance/holidays'),
            apiFetch<Department[]>('/departments'),
          ]);
          if (!active) return;
          setHrData(dashboard);
          setServerOffset(new Date(dashboard.serverTime).getTime() - Date.now());
          setShifts(shiftRows);
          setHolidays(holidayRows);
          setDepartments(deptRows);
        }
        if (active) setError(null);
      } catch (err) {
        if (active) setError(err instanceof HrmsApiError ? err.message : 'Unable to load attendance');
      }
    })();
    return () => { active = false; };
  }, [loading, user, month, isHr, hasEmployeeLink, reloadKey]);

  useEffect(() => {
    if (loading || !user || !isHr) return;
    let active = true;
    const params = new URLSearchParams();
    params.set('page', String(listPage));
    params.set('limit', '20');
    for (const [key, value] of Object.entries(appliedFilters)) {
      if (value.trim()) params.set(key, value.trim());
    }
    apiFetch<RequestListResponse>(`/attendance/requests?${params.toString()}`)
      .then((data) => { if (active) setListData(data); })
      .catch((err) => {
        if (active) setError(err instanceof HrmsApiError ? err.message : 'Unable to load attendance requests');
      });
    return () => { active = false; };
  }, [loading, user, isHr, appliedFilters, listPage, reloadKey]);

  const serverNowMs = nowMs + serverOffset;
  const isApproaching = Boolean(
    selfData && (
      selfData.approachingWindow ||
      selfData.openWindows.some((w) => new Date(w.deadlineUtc).getTime() - serverNowMs > 0 && new Date(w.deadlineUtc).getTime() - serverNowMs <= 12 * 3600_000)
    ),
  );

  function selectAttendanceDate(dateKey: string) {
    setTimesEdited(false);
    setForm((f) => {
      const rule = selfData ? pickShiftRule(selfData.shiftRules ?? [], dateKey) : null;
      return {
        ...f,
        attendanceDate: dateKey,
        ...(rule ? { checkInTime: rule.startTime, checkOutTime: rule.endTime } : {}),
      };
    });
  }

  async function submitRequest(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      let attachmentDocumentId: string | undefined;
      if (attachmentFile) {
        const uploaded = await uploadAttendanceEvidence(attachmentFile);
        attachmentDocumentId = uploaded.id;
      }
      await apiFetch('/attendance/requests', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          requestType: form.requestType,
          attendanceDate: form.attendanceDate,
          checkInTime: form.checkInTime,
          checkOutTime: form.checkOutTime,
          reason: form.reason,
          ...(attachmentDocumentId ? { attachmentDocumentId } : {}),
        }),
      });
      setNotice('Attendance request submitted. It is pending HR/Owner approval; official attendance is not changed until approved.');
      setForm((f) => ({ ...f, reason: '' }));
      setAttachmentFile(null);
      bump();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to submit attendance request');
    } finally {
      setBusy(false);
    }
  }

  async function submitDecision(e: FormEvent) {
    e.preventDefault();
    if (!reviewRequest) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { decision };
      if (decisionReason.trim()) body.reason = decisionReason.trim();
      if (decision === 'APPROVED') {
        const requestedIn = istHmFromIso(reviewRequest.requestedCheckInUtc);
        const requestedOut = istHmFromIso(reviewRequest.requestedCheckOutUtc);
        if (approvedCheckInTime && approvedCheckOutTime
          && (approvedCheckInTime !== requestedIn || approvedCheckOutTime !== requestedOut)) {
          body.approvedCheckInTime = approvedCheckInTime;
          body.approvedCheckOutTime = approvedCheckOutTime;
        }
        if (payrollOverride) {
          body.payrollOverride = true;
          body.payrollOverrideReason = payrollOverrideReason.trim();
        }
      }
      const result = await apiFetch<{ request: AttendanceRequestRow }>(
        `/attendance/requests/${reviewRequest.id}/decision`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': crypto.randomUUID() },
          body: JSON.stringify(body),
        },
      );
      const decidedRequest = result.request;
      setNotice(decidedRequest.status === 'APPROVED' && decidedRequest.isPartiallyApproved
        ? `Request partially approved for ${formatIstTime(decidedRequest.approvedCheckInUtc)}-${formatIstTime(decidedRequest.approvedCheckOutUtc)} IST.`
        : `Request ${decision === 'APPROVED' ? 'approved' : 'rejected'}.`);
      setReviewRequest(null);
      setDecisionReason('');
      setApprovedCheckInTime('');
      setApprovedCheckOutTime('');
      setPayrollOverride(false);
      setPayrollOverrideReason('');
      setAuditLogs(null);
      bump();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to record decision');
    } finally {
      setBusy(false);
    }
  }

  async function openAttachment(requestId: string) {
    setError(null);
    try {
      const data = await apiFetch<{ downloadUrl: string }>(`/attendance/requests/${requestId}/attachment`);
      window.open(data.downloadUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to open attachment');
    }
  }

  async function loadAudit(requestId: string) {
    setError(null);
    try {
      const rows = await apiFetch<AuditRow[]>(`/attendance/requests/${requestId}/audit-logs`);
      setAuditLogs(rows);
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Unable to load audit log');
    }
  }

  function openReview(row: AttendanceRequestRow) {
    setReviewRequest(row);
    setDecision('APPROVED');
    setDecisionReason('');
    setApprovedCheckInTime(istHmFromIso(row.requestedCheckInUtc));
    setApprovedCheckOutTime(istHmFromIso(row.requestedCheckOutUtc));
    setPayrollOverride(false);
    setPayrollOverrideReason('');
    setAuditLogs(null);
  }

  async function postConfig(path: string, body: unknown, okMessage: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(path, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(body),
      });
      setNotice(okMessage);
      bump();
    } catch (err) {
      setError(err instanceof HrmsApiError ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function onShiftSubmit(e: FormEvent) {
    e.preventDefault();
    await postConfig('/attendance/shifts', {
      ...shiftForm,
      graceMinutes: Number(shiftForm.graceMinutes),
      breakMinutes: Number(shiftForm.breakMinutes),
      effectiveFrom: shiftForm.effectiveFrom || istTodayKey(),
    }, 'Shift saved');
  }

  async function onHolidaySubmit(e: FormEvent) {
    e.preventDefault();
    await postConfig('/attendance/holidays', holidayForm, 'Holiday saved');
    setHolidayForm({ name: '', date: '', isPaid: true });
  }

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    setListPage(1);
    setAppliedFilters({ ...filterForm });
  }

  function resetFilters() {
    const empty = { employee: '', departmentId: '', date: '', from: '', to: '', type: '', status: '', approver: '' };
    setFilterForm(empty);
    setAppliedFilters(empty);
    setListPage(1);
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  const todayKeyForInput = selfData?.todayKey ?? istTodayKey();
  const selectedShiftRule = selfData && form.attendanceDate
    ? pickShiftRule(selfData.shiftRules ?? [], form.attendanceDate)
    : null;
  const todayShiftRule = selfData?.todayShift ?? (selfData ? pickShiftRule(selfData.shiftRules ?? [], selfData.todayKey) : null);
  const calendarMap = new Map((selfData?.calendarDays ?? []).map((d) => [d.attendanceDate, d]));
  const requestByDate = new Map<string, string>();
  for (const req of selfData?.monthRequests ?? []) {
    if (req.status === 'PENDING') requestByDate.set(req.attendanceDate, 'PENDING');
  }

  function renderSelfService() {
    if (!selfData) return null;
    const [calYear, calMonth] = month.split('-').map(Number);
    const firstWeekday = new Date(Date.UTC(calYear ?? 2026, (calMonth ?? 1) - 1, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(calYear ?? 2026, calMonth ?? 1, 0)).getUTCDate();
    const cells: Array<number | null> = [
      ...Array.from({ length: firstWeekday }, () => null),
      ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
    ];
    while (cells.length % 7 !== 0) cells.push(null);

    return (
      <div className="space-y-6">
        {isApproaching ? (
          <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <strong>Submission window closing soon.</strong>{' '}
            {selfData.openWindows
              .filter((w) => {
                const diff = new Date(w.deadlineUtc).getTime() - serverNowMs;
                return diff > 0 && diff <= 12 * 3600_000;
              })
              .map((w) => `${w.attendanceDate} (${formatRemaining(w.deadlineUtc, serverNowMs)} left)`)
              .join(', ') || 'Please submit pending attendance before the 48-hour window closes.'}
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="card p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-navy/50">Today ({selfData.todayKey})</p>
            {selfData.today ? (
              <div className="mt-2 space-y-1 text-sm">
                <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${statusClass(selfData.today.status)}`}>
                  {STATUS_LABEL[selfData.today.status] ?? selfData.today.status}
                </span>
                <p className="text-xs text-navy/60">In {formatIstTime(selfData.today.firstInUtc)} · Out {formatIstTime(selfData.today.lastOutUtc)} · {formatMinutes(selfData.today.workedMinutes)}</p>
              </div>
            ) : (
              <p className="mt-2 text-xs text-navy/60">No approved attendance for today yet.</p>
            )}
          </div>
          <div className="card p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-navy/50">Pending requests</p>
            <p className="mt-2 text-2xl font-bold text-amber-700">{selfData.requestCounts.PENDING}</p>
          </div>
          <div className="card p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-navy/50">Approved</p>
            <p className="mt-2 text-2xl font-bold text-emerald-700">{selfData.requestCounts.APPROVED}</p>
          </div>
          <div className="card p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-navy/50">Rejected</p>
            <p className="mt-2 text-2xl font-bold text-red-700">{selfData.requestCounts.REJECTED}</p>
          </div>
        </div>

        {!selfData.shiftConfigured || !todayShiftRule ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-900">
            <strong>Attendance submission is disabled because no active shift applies to you today.</strong>{' '}
            Ask Owner/HR to open Attendance &gt; Shift policy, create an active shift with an effective date on or before today
            (or assign the correct shift to your employee profile). Until a shift exists, times cannot be auto-filled and requests are blocked.
          </div>
        ) : (
          <div className="rounded-lg border border-navy/10 bg-white px-4 py-2.5 text-xs leading-relaxed text-navy/70">
            <strong className="text-navy">Your shift today:</strong> {todayShiftRule.name} - {todayShiftRule.startTime} to {todayShiftRule.endTime} IST
            {' '}(grace {todayShiftRule.graceMinutes} min, break {todayShiftRule.breakMinutes} min
            {todayShiftRule.weeklyOffDays.length ? `, weekly off: ${todayShiftRule.weeklyOffDays.map((d) => WEEKDAYS[d]).join(', ')}` : ''}).
            Your attendance form fills these timings automatically.
          </div>
        )}

        <section className="card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-navy">Month summary — {monthLabel(month)}</h2>
              <p className="text-xs text-navy/60">{selfData.employee.fullName} ({selfData.employee.employeeCode}){selfData.employee.department ? ` · ${selfData.employee.department.name}` : ''}</p>
            </div>
            <div className="flex gap-2">
              <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={() => setMonth(shiftMonth(month, -1))}>Prev</button>
              <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={() => setMonth(shiftMonth(month, 1))}>Next</button>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
            {[
              ['Present', selfData.summary.presentDays],
              ['Half day', selfData.summary.halfDays],
              ['Absent', selfData.summary.absentDays],
              ['Leave', selfData.summary.leaveDays],
              ['Weekly off', selfData.summary.weeklyOffDays],
              ['Holiday', selfData.summary.holidays],
              ['Worked', formatMinutes(selfData.summary.workedMinutes)],
              ['Overtime', formatMinutes(selfData.summary.overtimeMinutes)],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-lg bg-ice/60 px-3 py-2">
                <p className="text-[11px] uppercase tracking-wide text-navy/50">{label}</p>
                <p className="text-sm font-semibold text-navy">{value}</p>
              </div>
            ))}
          </div>

          {selfData.openWindows.length ? (
            <div className="mt-5">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-navy/60">Open submission windows</h3>
              <p className="mt-1 text-xs leading-relaxed text-navy/60">
                These dates can still be submitted. Each deadline is your shift start time + 48 hours (IST).
                Click <strong>Use date</strong> to fill the form with that date and its shift timings.
              </p>
              <ul className="mt-2 space-y-2">
                {selfData.openWindows.map((w) => {
                  const remainingMs = new Date(w.deadlineUtc).getTime() - serverNowMs;
                  const approaching = remainingMs > 0 && remainingMs <= 12 * 3600_000;
                  return (
                    <li key={w.attendanceDate} className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${approaching ? 'border-amber-300 bg-amber-50' : 'border-navy/10 bg-ice/60'}`}>
                      <span>
                        <strong>{w.attendanceDate}</strong> - deadline {formatIstDateTime(w.deadlineUtc)} IST -{' '}
                        <span className={remainingMs <= 0 ? 'font-semibold text-red-700' : approaching ? 'font-semibold text-amber-800' : 'font-semibold text-navy'}>
                          {formatRemaining(w.deadlineUtc, serverNowMs)} left
                        </span>
                      </span>
                      <button type="button" className="btn-secondary !px-2.5 !py-1 text-xs" onClick={() => selectAttendanceDate(w.attendanceDate)}>
                        Use date
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <div className="mt-5">
            <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-semibold uppercase text-navy/50">
              {WEEKDAYS.map((d) => <div key={d} className="py-1">{d}</div>)}
            </div>
            <div className="grid grid-cols-7 gap-1">
              {cells.map((day, index) => {
                if (day === null) return <div key={`blank-${index}`} className="min-h-[54px] rounded-lg bg-ice/30" />;
                const dateKey = `${month}-${String(day).padStart(2, '0')}`;
                const record = calendarMap.get(dateKey);
                const pendingReq = requestByDate.get(dateKey);
                const isToday = dateKey === selfData.todayKey;
                return (
                  <div key={dateKey} className={`min-h-[54px] rounded-lg border p-1 text-left ${isToday ? 'border-medical bg-medical/5' : 'border-navy/10 bg-white'}`}>
                    <div className="flex items-center justify-between text-[11px] font-semibold text-navy">
                      <span>{day}</span>
                      {record?.overtimeMinutes ? <span className="text-[9px] text-medical">OT</span> : null}
                    </div>
                    {record ? (
                      <span className={`mt-1 inline-block w-full truncate rounded px-1 py-0.5 text-[9px] font-semibold ${statusClass(record.status)}`}>
                        {DAY_LABEL[record.status] ?? record.status}
                      </span>
                    ) : pendingReq ? (
                      <span className="mt-1 inline-block w-full truncate rounded border border-amber-200 bg-amber-50 px-1 py-0.5 text-[9px] font-semibold text-amber-700">
                        Pending
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">Submit attendance request</h2>
          <div className="mt-2 rounded-lg border border-navy/10 bg-ice/50 px-3 py-2 text-xs leading-relaxed text-navy/70">
            <p><strong className="text-navy">How to fill this form:</strong></p>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              <li><strong>Date and times are auto-filled</strong> from your shift. Changing the date updates check-in and check-out to that date&apos;s shift timings.</li>
              <li>Change check-in/check-out only if your actual arrival or departure time was different (for example, you forgot to punch).</li>
              <li>Requests are <strong>not official until HR/Owner approves</strong> them. HR can approve adjusted timings (partial approval); requested vs approved times are always shown in &quot;My attendance requests&quot;.</li>
              <li>The submission window closes <strong>48 hours after your shift start time</strong> on that date (IST). After that, ask HR to correct your attendance.</li>
              <li><strong>Reason is mandatory</strong> (minimum 5 characters). Attachment is optional - add proof such as a gate register photo or manager message (PDF, JPG, PNG or DOCX, max 10 MB).</li>
            </ul>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-navy/10 bg-white px-3 py-2 text-xs leading-relaxed text-navy/70">
            <span>
              {selectedShiftRule ? (
                <>
                  <strong className="text-navy">Applicable shift for {form.attendanceDate || 'selected date'}:</strong> {selectedShiftRule.name} -{' '}
                  {selectedShiftRule.startTime} to {selectedShiftRule.endTime} IST (grace {selectedShiftRule.graceMinutes} min, break {selectedShiftRule.breakMinutes} min
                  {selectedShiftRule.weeklyOffDays.length ? `, weekly off: ${selectedShiftRule.weeklyOffDays.map((d) => WEEKDAYS[d]).join(', ')}` : ''})
                  {timesEdited ? ' - times edited manually.' : ' - times auto-filled from this shift.'}
                </>
              ) : (
                <span className="text-amber-900">
                  No active shift rule applies to the selected date. Choose a date on or after the shift effective date, or ask Owner/HR to configure a shift.
                </span>
              )}
            </span>
            {selectedShiftRule && (form.checkInTime !== selectedShiftRule.startTime || form.checkOutTime !== selectedShiftRule.endTime) ? (
              <button
                type="button"
                className="btn-secondary !px-2.5 !py-1 text-xs"
                onClick={() => {
                  setTimesEdited(false);
                  setForm((f) => ({ ...f, checkInTime: selectedShiftRule.startTime, checkOutTime: selectedShiftRule.endTime }));
                }}
              >
                Use shift times
              </button>
            ) : null}
          </div>

          <form onSubmit={submitRequest} className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="text-xs font-semibold text-navy/70">
              Request type
              <select aria-label="Request type" className="input mt-1" value={form.requestType} onChange={(e) => setForm({ ...form, requestType: e.target.value })}>
                {REQUEST_TYPES.map((t) => <option key={t} value={t}>{REQUEST_TYPE_LABEL[t]}</option>)}
              </select>
              <span className="mt-1 block text-[11px] font-normal leading-relaxed text-navy/60">
                Choose Complete Attendance for a full day, Missed Check-in/Check-out for one missing punch, or Correction to fix wrong times.
              </span>
            </label>
            <label className="text-xs font-semibold text-navy/70">
              Attendance date
              <input
                aria-label="Attendance date"
                type="date"
                required
                max={todayKeyForInput}
                className="input mt-1"
                value={form.attendanceDate}
                onChange={(e) => selectAttendanceDate(e.target.value)}
              />
              <span className="mt-1 block text-[11px] font-normal leading-relaxed text-navy/60">
                Times below update automatically when you change this date.
              </span>
            </label>
            <label className="text-xs font-semibold text-navy/70">
              Check-in time (IST)
              <input
                aria-label="Check-in time"
                type="time"
                required
                className="input mt-1"
                value={form.checkInTime}
                onChange={(e) => { setTimesEdited(true); setForm({ ...form, checkInTime: e.target.value }); }}
              />
              <span className="mt-1 block text-[11px] font-normal leading-relaxed text-navy/60">
                Auto-filled from shift. Edit only if your actual check-in was different.
              </span>
            </label>
            <label className="text-xs font-semibold text-navy/70">
              Check-out time (IST)
              <input
                aria-label="Check-out time"
                type="time"
                required
                className="input mt-1"
                value={form.checkOutTime}
                onChange={(e) => { setTimesEdited(true); setForm({ ...form, checkOutTime: e.target.value }); }}
              />
              <span className="mt-1 block text-[11px] font-normal leading-relaxed text-navy/60">
                Auto-filled from shift. If check-out is earlier than check-in, it is treated as next day.
              </span>
            </label>
            <label className="text-xs font-semibold text-navy/70 sm:col-span-2">
              Evidence attachment (optional)
              <input
                aria-label="Evidence attachment"
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,.docx,application/pdf,image/jpeg,image/png,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                className="input mt-1"
                onChange={(e) => setAttachmentFile(e.target.files?.[0] ?? null)}
              />
              <span className="mt-1 block text-[11px] font-normal leading-relaxed text-navy/60">
                Optional proof for HR/Owner review. Accepted: PDF, JPG, PNG, DOCX up to 10 MB.
              </span>
            </label>
            <label className="text-xs font-semibold text-navy/70 sm:col-span-2 lg:col-span-3">
              Reason (mandatory)
              <textarea aria-label="Reason" required minLength={5} maxLength={500} rows={3} className="input mt-1" placeholder="Explain why this attendance request is needed (for example: forgot to punch out after evening shift)" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
              <span className="mt-1 block text-[11px] font-normal leading-relaxed text-navy/60">
                Minimum 5 characters, maximum 500. Write clearly so HR can verify quickly and avoid rejection.
              </span>
            </label>
            <div className="sm:col-span-2 lg:col-span-3">
              <button
                type="submit"
                disabled={busy || !selectedShiftRule}
                title={!selectedShiftRule ? 'No active shift applies to the selected date' : undefined}
                className="btn-primary"
              >
                {busy ? 'Submitting…' : 'Submit request'}
              </button>
              {!selectedShiftRule ? (
                <p className="mt-2 text-xs text-amber-900">Submission is disabled for this date because no active shift applies to it.</p>
              ) : null}
            </div>
          </form>
        </section>

        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">My attendance requests</h2>
          <p className="mt-1 text-xs leading-relaxed text-navy/60">
            Pending requests wait for HR/Owner review. Approved requests show the final approved timings (which may differ from requested timings for partial approval).
            Rejected requests show the rejection reason. Official attendance changes only after approval.
          </p>
          {selfData.recentRequests.length ? (
            <div className="mt-3 max-h-[420px] space-y-2 overflow-y-auto pr-1">
              {selfData.recentRequests.map((r) => (
                <div key={r.id} className="rounded-lg border border-navy/10 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-navy">
                      {r.attendanceDate} · {REQUEST_TYPE_LABEL[r.requestType] ?? r.requestType}
                    </span>
                    <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusClass(r.status)}`}>
                      {requestStatusLabel(r)}
                    </span>
                  </div>
                  <p className="mt-1 text-navy/70">
                    Requested: {formatIstTime(r.requestedCheckInUtc)}-{formatIstTime(r.requestedCheckOutUtc)} IST ·
                    Computed: {STATUS_LABEL[r.computedStatus] ?? r.computedStatus} · {formatMinutes(r.computedWorkedMinutes)}
                    {r.computedOvertimeMinutes ? ` (OT ${formatMinutes(r.computedOvertimeMinutes)})` : ''}
                  </p>
                  <p className="mt-1 text-navy/70">Reason: {r.reason}</p>
                  {r.status === 'REJECTED' ? (
                    <p className="mt-1 rounded bg-red-50 px-2 py-1 text-red-700">
                      Rejection reason: {r.decisionReason || 'Not provided'}
                      {r.decidedAt ? ` · ${formatIstDateTime(r.decidedAt)} IST` : ''}
                    </p>
                  ) : null}
                  {r.status === 'APPROVED' ? (
                    <div className="mt-1 rounded bg-emerald-50 px-2 py-1 text-emerald-800">
                      <p>
                        {r.isPartiallyApproved ? 'Partially approved' : 'Approved'} for{' '}
                        {formatIstTime(r.approvedCheckInUtc ?? r.requestedCheckInUtc)}-{formatIstTime(r.approvedCheckOutUtc ?? r.requestedCheckOutUtc)} IST ·
                        {' '}{STATUS_LABEL[r.approvedStatus ?? r.computedStatus] ?? (r.approvedStatus ?? r.computedStatus)} ·
                        {' '}{formatMinutes(r.approvedWorkedMinutes ?? r.computedWorkedMinutes)}
                      </p>
                      <p className="mt-0.5">
                        Approved {r.decidedAt ? `on ${formatIstDateTime(r.decidedAt)} IST` : ''}
                        {r.decisionReason ? ` - ${r.decisionReason}` : ''}
                      </p>
                    </div>
                  ) : null}
                  <p className="mt-1 text-navy/50">
                    Submitted {formatIstDateTime(r.submittedAt)} IST · Window deadline {formatIstDateTime(r.windowDeadlineUtc)} IST
                    {r.attachmentDocumentId ? ' · Attachment included' : ''}
                  </p>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-3 text-xs text-navy/60">No attendance requests yet.</p>
          )}
        </section>
      </div>
    );
  }

  function renderRequestActions(r: AttendanceRequestRow) {
    return (
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary !px-2.5 !py-1 text-xs" onClick={() => openReview(r)}>
          {r.status === 'PENDING' ? 'Review' : 'Details'}
        </button>
        {r.hasAttachment || r.attachment ? (
          <button type="button" className="btn-secondary !px-2.5 !py-1 text-xs" onClick={() => void openAttachment(r.id)}>
            Attachment
          </button>
        ) : null}
      </div>
    );
  }

  function renderHrSection() {
    if (!hrData) return null;
    const counts = hrData.counts;
    return (
      <div className="space-y-6">
        <div className="grid gap-3 grid-cols-2 lg:grid-cols-5">
          {[
            ['Pending', counts.pending, 'text-amber-700'],
            ['Submitted today', counts.submittedToday, 'text-navy'],
            ['Approved', counts.approved, 'text-emerald-700'],
            ['Rejected', counts.rejected, 'text-red-700'],
            ['Expired windows (30d)', counts.expiredWindows, 'text-red-700'],
          ].map(([label, value, tone]) => (
            <div key={String(label)} className="card p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">{label}</p>
              <p className={`mt-1 text-2xl font-bold ${tone}`}>{value}</p>
            </div>
          ))}
        </div>
        <p className="text-xs text-navy/50">
          Today approved: {counts.todayApproved} · Today rejected: {counts.todayRejected} ·
          Expired window range {hrData.expiredWindowRange.from} to {hrData.expiredWindowRange.to} (IST)
        </p>

        <section className="card p-5">
          <h2 className="text-sm font-semibold text-navy">Attendance approval queue</h2>
          <div className="mt-1 rounded-lg border border-navy/10 bg-ice/50 px-3 py-2 text-xs leading-relaxed text-navy/70">
            <p>
              HR and Owner can approve or reject independently - the first decision wins and cannot be changed afterwards. Self-approval is blocked.
            </p>
            <p className="mt-1">
              Click <strong>Review</strong> to open a request. Compare requested times with evidence or the gate register. If the employee actually
              arrived or left at a different time, edit the approved timings before approving (partial approval) - official attendance uses only
              approved timings, while original requested times stay recorded.
            </p>
            <p className="mt-1">
              If that month&apos;s payroll is already finalized (beyond Draft), only Owner can approve with a payroll override reason. Locked payroll is not silently recalculated.
            </p>
          </div>
          <form onSubmit={applyFilters} className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <input aria-label="Employee name or ID" className="input" placeholder="Employee name or code" value={filterForm.employee} onChange={(e) => setFilterForm({ ...filterForm, employee: e.target.value })} />
            <select aria-label="Department filter" className="input" value={filterForm.departmentId} onChange={(e) => setFilterForm({ ...filterForm, departmentId: e.target.value })}>
              <option value="">All departments</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <input aria-label="Attendance date filter" type="date" className="input" value={filterForm.date} onChange={(e) => setFilterForm({ ...filterForm, date: e.target.value })} />
            <select aria-label="Request type filter" className="input" value={filterForm.type} onChange={(e) => setFilterForm({ ...filterForm, type: e.target.value })}>
              <option value="">All request types</option>
              {REQUEST_TYPES.map((t) => <option key={t} value={t}>{REQUEST_TYPE_LABEL[t]}</option>)}
            </select>
            <input aria-label="From date" type="date" className="input" value={filterForm.from} onChange={(e) => setFilterForm({ ...filterForm, from: e.target.value })} />
            <input aria-label="To date" type="date" className="input" value={filterForm.to} onChange={(e) => setFilterForm({ ...filterForm, to: e.target.value })} />
            <select aria-label="Status filter" className="input" value={filterForm.status} onChange={(e) => setFilterForm({ ...filterForm, status: e.target.value })}>
              <option value="">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Rejected</option>
            </select>
            <input aria-label="Approver filter" className="input" placeholder="Approver name or email" value={filterForm.approver} onChange={(e) => setFilterForm({ ...filterForm, approver: e.target.value })} />
            <div className="flex gap-2 sm:col-span-2 lg:col-span-4">
              <button type="submit" className="btn-primary">Apply filters</button>
              <button type="button" className="btn-secondary" onClick={resetFilters}>Reset</button>
            </div>
          </form>

          {reviewRequest ? (
            <div className="mt-5 rounded-xl border border-medical/30 bg-medical/5 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-navy">
                  {reviewRequest.status === 'PENDING' ? 'Review request' : 'Request details'}: {reviewRequest.employee?.fullName} ({reviewRequest.employee?.employeeCode})
                </h3>
                <div className="flex flex-wrap gap-2">
                  {reviewRequest.hasAttachment || reviewRequest.attachment ? (
                    <button type="button" className="btn-secondary !px-2.5 !py-1 text-xs" onClick={() => void openAttachment(reviewRequest.id)}>
                      Open evidence
                    </button>
                  ) : null}
                  <button type="button" className="btn-secondary !px-2.5 !py-1 text-xs" onClick={() => { setReviewRequest(null); setAuditLogs(null); }}>Close</button>
                </div>
              </div>
              <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
                <p><strong>Date:</strong> {reviewRequest.attendanceDate}</p>
                <p><strong>Type:</strong> {REQUEST_TYPE_LABEL[reviewRequest.requestType] ?? reviewRequest.requestType}</p>
                <p><strong>Requested (IST):</strong> {formatIstTime(reviewRequest.requestedCheckInUtc)}-{formatIstTime(reviewRequest.requestedCheckOutUtc)}</p>
                <p><strong>Computed status:</strong> {STATUS_LABEL[reviewRequest.computedStatus] ?? reviewRequest.computedStatus} · {formatMinutes(reviewRequest.computedWorkedMinutes)}</p>
                {reviewRequest.status === 'APPROVED' ? (
                  <p className="sm:col-span-2 text-emerald-800">
                    <strong>Approved (IST):</strong>{' '}
                    {formatIstTime(reviewRequest.approvedCheckInUtc ?? reviewRequest.requestedCheckInUtc)}-{formatIstTime(reviewRequest.approvedCheckOutUtc ?? reviewRequest.requestedCheckOutUtc)} ·
                    {' '}{STATUS_LABEL[reviewRequest.approvedStatus ?? reviewRequest.computedStatus] ?? (reviewRequest.approvedStatus ?? reviewRequest.computedStatus)} ·
                    {' '}{formatMinutes(reviewRequest.approvedWorkedMinutes ?? reviewRequest.computedWorkedMinutes)}
                    {reviewRequest.isPartiallyApproved ? ' · Partial approval (times adjusted from request)' : ''}
                  </p>
                ) : null}
                <p className="sm:col-span-2"><strong>Reason:</strong> {reviewRequest.reason}</p>
                <p><strong>Submitted:</strong> {formatIstDateTime(reviewRequest.submittedAt)} IST</p>
                <p><strong>Window deadline:</strong> {formatIstDateTime(reviewRequest.windowDeadlineUtc)} IST</p>
                {reviewRequest.status === 'PENDING' ? (
                  <p className="sm:col-span-2 rounded-lg border border-navy/10 bg-white/70 px-3 py-2 text-navy/70">
                    <strong>Verification:</strong> compare the requested times with the attached evidence, gate register or manager confirmation.
                    If the employee actually entered or left at a different time, edit the approved timings below before approving. Official attendance will use only the approved timings; requested times stay recorded.
                  </p>
                ) : null}
                {reviewRequest.status !== 'PENDING' ? (
                  <>
                    <p><strong>Status:</strong> {requestStatusLabel(reviewRequest)}</p>
                    <p><strong>Decided by:</strong> {reviewRequest.approver?.fullName ?? reviewRequest.decidedBy ?? '-'} ({reviewRequest.decidedByRole ?? '-'}) · {formatIstDateTime(reviewRequest.decidedAt)} IST</p>
                    {reviewRequest.decisionReason ? <p className="sm:col-span-2"><strong>{reviewRequest.status === 'REJECTED' ? 'Rejection reason' : 'Decision note'}:</strong> {reviewRequest.decisionReason}</p> : null}
                    {reviewRequest.payrollOverride ? <p className="sm:col-span-2 text-amber-800"><strong>Payroll override:</strong> {reviewRequest.payrollOverrideReason}</p> : null}
                  </>
                ) : null}
              </div>

              {reviewRequest.status === 'PENDING' ? (
                <form onSubmit={submitDecision} className="mt-4 grid gap-3 border-t border-navy/10 pt-4 sm:grid-cols-2">
                  <label className="text-xs font-semibold text-navy/70">
                    Decision
                    <select aria-label="Decision" className="input mt-1" value={decision} onChange={(e) => setDecision(e.target.value as 'APPROVED' | 'REJECTED')}>
                      <option value="APPROVED">Approve</option>
                      <option value="REJECTED">Reject</option>
                    </select>
                  </label>
                  <label className="text-xs font-semibold text-navy/70">
                    {decision === 'REJECTED' ? 'Rejection reason (required)' : 'Approval note (optional)'}
                    <input aria-label="Decision reason" required={decision === 'REJECTED'} minLength={decision === 'REJECTED' ? 3 : undefined} maxLength={500} className="input mt-1" value={decisionReason} onChange={(e) => setDecisionReason(e.target.value)} />
                  </label>
                  {decision === 'APPROVED' ? (
                    <>
                      <div className="sm:col-span-2 rounded-lg border border-navy/10 bg-white px-3 py-2 text-xs text-navy/70">
                        <p className="font-semibold text-navy">Approved timings (IST) - partial approval supported</p>
                        <p className="mt-0.5">
                          Requested: {formatIstTime(reviewRequest.requestedCheckInUtc)}-{formatIstTime(reviewRequest.requestedCheckOutUtc)} IST.
                          Verify with evidence/register, then change check-in or check-out to approve only the verified time
                          (example: requested until 18:00 but actually left at 15:00, set approved check-out 15:00).
                        </p>
                        <button
                          type="button"
                          className="btn-secondary mt-2 !px-2 !py-1 text-xs"
                          onClick={() => {
                            setApprovedCheckInTime(istHmFromIso(reviewRequest.requestedCheckInUtc));
                            setApprovedCheckOutTime(istHmFromIso(reviewRequest.requestedCheckOutUtc));
                          }}
                        >
                          Use requested times
                        </button>
                      </div>
                      <label className="text-xs font-semibold text-navy/70">
                        Approved check-in (IST)
                        <input aria-label="Approved check-in time" type="time" required className="input mt-1" value={approvedCheckInTime} onChange={(e) => setApprovedCheckInTime(e.target.value)} />
                      </label>
                      <label className="text-xs font-semibold text-navy/70">
                        Approved check-out (IST)
                        <input aria-label="Approved check-out time" type="time" required className="input mt-1" value={approvedCheckOutTime} onChange={(e) => setApprovedCheckOutTime(e.target.value)} />
                      </label>
                      {(approvedCheckInTime !== istHmFromIso(reviewRequest.requestedCheckInUtc)
                        || approvedCheckOutTime !== istHmFromIso(reviewRequest.requestedCheckOutUtc)) ? (
                        <p className="sm:col-span-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                          Partial approval selected: official attendance will be recorded for {approvedCheckInTime || '-'}-{approvedCheckOutTime || '-'} IST only,
                          not the requested {formatIstTime(reviewRequest.requestedCheckInUtc)}-{formatIstTime(reviewRequest.requestedCheckOutUtc)} IST.
                          The original request remains unchanged in the audit log.
                        </p>
                      ) : null}
                    </>
                  ) : null}
                  {decision === 'APPROVED' && isOwner ? (
                    <>
                      <label className="flex items-center gap-2 text-xs font-semibold text-navy/70 sm:col-span-2">
                        <input type="checkbox" checked={payrollOverride} onChange={(e) => setPayrollOverride(e.target.checked)} />
                        Payroll for this month is finalized — apply Owner payroll override (locked payroll is not silently recalculated)
                      </label>
                      {payrollOverride ? (
                        <label className="text-xs font-semibold text-navy/70 sm:col-span-2">
                          Payroll override reason (min 10 characters)
                          <input aria-label="Payroll override reason" required minLength={10} maxLength={500} className="input mt-1" value={payrollOverrideReason} onChange={(e) => setPayrollOverrideReason(e.target.value)} />
                        </label>
                      ) : null}
                    </>
                  ) : null}
                  <div className="flex flex-wrap gap-2 sm:col-span-2">
                    <button type="submit" disabled={busy} className="btn-primary">{busy ? 'Saving…' : `Confirm ${decision === 'APPROVED' ? 'approval' : 'rejection'}`}</button>
                    <button type="button" className="btn-secondary" onClick={() => { setReviewRequest(null); setAuditLogs(null); }}>Cancel</button>
                  </div>
                </form>
              ) : null}

              <div className="mt-4 border-t border-navy/10 pt-3">
                <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={() => void loadAudit(reviewRequest.id)}>
                  Load immutable audit log
                </button>
                {auditLogs ? (
                  <ul className="mt-2 space-y-2 text-xs">
                    {auditLogs.map((row) => (
                      <li key={row.id} className="rounded-lg border border-navy/10 bg-white p-2">
                        <p className="font-semibold text-navy">{row.action} · {row.actorRole} · {formatIstDateTime(row.createdAt)} IST</p>
                        <p className="text-navy/70">Requested: {formatIstTime(row.requestedTimes?.checkInUtc ?? null)}–{formatIstTime(row.requestedTimes?.checkOutUtc ?? null)} IST · Reason: {row.reason}</p>
                        {row.approverRole ? <p className="text-navy/70">Approver role: {row.approverRole} · Decision: {formatIstDateTime(row.decisionAt)} IST</p> : null}
                        {row.rejectionReason ? <p className="text-red-700">Rejection reason: {row.rejectionReason}</p> : null}
                        {row.originalValues ? <p className="break-all text-navy/50">Before: {JSON.stringify(row.originalValues)}</p> : null}
                        {row.updatedValues ? <p className="break-all text-navy/50">After: {JSON.stringify(row.updatedValues)}</p> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="mt-5 hidden overflow-x-auto lg:block">
            <table className="w-full text-left text-xs">
              <thead className="bg-ice/60 text-[11px] uppercase text-navy/60">
                <tr>
                  <th className="px-3 py-2">Employee</th>
                  <th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2">Type</th>
                  <th className="px-3 py-2">Requested (IST)</th>
                  <th className="px-3 py-2">Approved (IST)</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Approver</th>
                  <th className="px-3 py-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {(listData?.items ?? []).map((r) => (
                  <tr key={r.id} className="border-t border-navy/5 align-top">
                    <td className="px-3 py-2">
                      <p className="font-semibold text-navy">{r.employee?.fullName ?? r.employeeId}</p>
                      <p className="text-navy/50">{r.employee?.employeeCode}{r.employee?.department ? ` · ${r.employee.department.name}` : ''}</p>
                    </td>
                    <td className="px-3 py-2">{r.attendanceDate}</td>
                    <td className="px-3 py-2">{REQUEST_TYPE_LABEL[r.requestType] ?? r.requestType}</td>
                    <td className="px-3 py-2">{formatIstTime(r.requestedCheckInUtc)}-{formatIstTime(r.requestedCheckOutUtc)}</td>
                    <td className="px-3 py-2">
                      {r.status === 'APPROVED'
                        ? `${formatIstTime(r.approvedCheckInUtc ?? r.requestedCheckInUtc)}-${formatIstTime(r.approvedCheckOutUtc ?? r.requestedCheckOutUtc)}`
                        : '-'}
                      {r.status === 'APPROVED' && r.isPartiallyApproved ? <p className="mt-0.5 text-amber-700">Adjusted</p> : null}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusClass(r.status)}`}>
                        {requestStatusLabel(r)}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      {r.approver ? `${r.approver.fullName} (${r.decidedByRole ?? '—'})` : '—'}
                      {r.status === 'REJECTED' && r.decisionReason ? <p className="mt-0.5 text-red-700">{r.decisionReason}</p> : null}
                    </td>
                    <td className="px-3 py-2">{renderRequestActions(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-5 space-y-2 lg:hidden">
            {(listData?.items ?? []).map((r) => (
              <div key={r.id} className="rounded-lg border border-navy/10 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-navy">{r.employee?.fullName ?? r.employeeId} ({r.employee?.employeeCode})</span>
                  <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusClass(r.status)}`}>
                    {requestStatusLabel(r)}
                  </span>
                </div>
                <p className="mt-1 text-navy/70">{r.attendanceDate} · {REQUEST_TYPE_LABEL[r.requestType] ?? r.requestType} · {formatIstTime(r.requestedCheckInUtc)}-{formatIstTime(r.requestedCheckOutUtc)} IST</p>
                {r.status === 'APPROVED' ? (
                  <p className="mt-1 text-emerald-700">
                    Approved: {formatIstTime(r.approvedCheckInUtc ?? r.requestedCheckInUtc)}-{formatIstTime(r.approvedCheckOutUtc ?? r.requestedCheckOutUtc)} IST
                    {r.isPartiallyApproved ? ' (partial)' : ''}
                  </p>
                ) : null}
                {r.status === 'REJECTED' && r.decisionReason ? <p className="mt-1 text-red-700">Rejection: {r.decisionReason}</p> : null}
                <div className="mt-2">{renderRequestActions(r)}</div>
              </div>
            ))}
          </div>

          {listData && !listData.items.length ? <p className="mt-4 text-xs text-navy/60">No attendance requests match the filters.</p> : null}

          {listData && listData.totalPages > 1 ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-navy/60">Page {listData.page} of {listData.totalPages} · {listData.total} total</span>
              <div className="flex gap-2">
                <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={listData.page <= 1} onClick={() => setListPage((p) => Math.max(1, p - 1))}>Previous</button>
                <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={listData.page >= listData.totalPages} onClick={() => setListPage((p) => p + 1)}>Next</button>
              </div>
            </div>
          ) : null}
        </section>

        <div className="grid gap-6 lg:grid-cols-2">
          <section className="card p-5">
            <h2 className="text-sm font-semibold text-navy">Shift policy (IST)</h2>
            <div className="mt-1 rounded-lg border border-navy/10 bg-ice/50 px-3 py-2 text-xs leading-relaxed text-navy/70">
              <p>
                <strong className="text-navy">How shift rules work:</strong> create an active shift with an effective date. If the employee has no
                specific shift assigned, the latest active shift effective on that date is used automatically. If no active shift applies to a date,
                employees cannot submit attendance for that date and times are not auto-filled.
              </p>
              <p className="mt-1">
                Status priority: Holiday &gt; Weekly Off &gt; Half-day (&lt;50% scheduled) &gt; Late &gt; Early Departure &gt; Present.
                Weekly off days and holidays do not create submission windows. Submission deadline is shift start + 48 hours.
              </p>
            </div>
            <form onSubmit={onShiftSubmit} className="mt-3 grid gap-2 sm:grid-cols-2">
              <input aria-label="Shift name" required className="input" placeholder="Shift name" value={shiftForm.name} onChange={(e) => setShiftForm({ ...shiftForm, name: e.target.value })} />
              <input aria-label="Effective from" type="date" required className="input" value={shiftForm.effectiveFrom} onChange={(e) => setShiftForm({ ...shiftForm, effectiveFrom: e.target.value })} />
              <label className="text-xs font-semibold text-navy/70">Start time
                <input aria-label="Start time" type="time" required className="input mt-1" value={shiftForm.startTime} onChange={(e) => setShiftForm({ ...shiftForm, startTime: e.target.value })} />
              </label>
              <label className="text-xs font-semibold text-navy/70">End time
                <input aria-label="End time" type="time" required className="input mt-1" value={shiftForm.endTime} onChange={(e) => setShiftForm({ ...shiftForm, endTime: e.target.value })} />
              </label>
              <label className="text-xs font-semibold text-navy/70">Grace minutes
                <input aria-label="Grace minutes" type="number" min={0} max={120} className="input mt-1" value={shiftForm.graceMinutes} onChange={(e) => setShiftForm({ ...shiftForm, graceMinutes: Number(e.target.value) })} />
              </label>
              <label className="text-xs font-semibold text-navy/70">Break minutes
                <input aria-label="Break minutes" type="number" min={0} max={480} className="input mt-1" value={shiftForm.breakMinutes} onChange={(e) => setShiftForm({ ...shiftForm, breakMinutes: Number(e.target.value) })} />
              </label>
              <div className="text-xs font-semibold text-navy/70 sm:col-span-2">
                Weekly off days
                <div className="mt-1 flex flex-wrap gap-2">
                  {WEEKDAYS.map((day, index) => (
                    <label key={day} className="flex items-center gap-1 rounded-lg border border-navy/10 px-2 py-1 text-xs font-medium">
                      <input
                        type="checkbox"
                        checked={shiftForm.weeklyOffDays.includes(index)}
                        onChange={(e) => setShiftForm({
                          ...shiftForm,
                          weeklyOffDays: e.target.checked
                            ? [...shiftForm.weeklyOffDays, index].sort()
                            : shiftForm.weeklyOffDays.filter((d) => d !== index),
                        })}
                      />
                      {day}
                    </label>
                  ))}
                </div>
              </div>
              <button type="submit" disabled={busy} className="btn-primary sm:col-span-2">Save shift</button>
            </form>
            <div className="mt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-navy/60">Configured shifts ({shifts.length})</h3>
              {shifts.length ? (
                <ul className="mt-2 space-y-1 text-xs">
                  {shifts.map((s) => (
                    <li key={s.id} className="rounded-lg bg-ice/60 px-3 py-2">
                      <strong>{s.name}</strong> · {s.startTime}–{s.endTime} IST · grace {s.graceMinutes}m · break {s.breakMinutes}m · off {s.weeklyOffDays.map((d) => WEEKDAYS[d]).join(', ') || '—'} · effective {s.effectiveFrom.slice(0, 10)}
                    </li>
                  ))}
                </ul>
              ) : <p className="mt-1 text-xs text-navy/60">No shifts configured yet. Employees cannot submit attendance until a shift exists.</p>}
            </div>
          </section>

          <section className="card p-5">
            <h2 className="text-sm font-semibold text-navy">Holidays</h2>
            <p className="mt-1 text-xs leading-relaxed text-navy/60">
              Holidays are organisation-wide dates. On a holiday, attendance status becomes Holiday, the weekly off is overridden, and no submission window is created.
            </p>
            <form onSubmit={onHolidaySubmit} className="mt-3 grid gap-2 sm:grid-cols-2">
              <input aria-label="Holiday name" required className="input" placeholder="Holiday name" value={holidayForm.name} onChange={(e) => setHolidayForm({ ...holidayForm, name: e.target.value })} />
              <input aria-label="Holiday date" type="date" required className="input" value={holidayForm.date} onChange={(e) => setHolidayForm({ ...holidayForm, date: e.target.value })} />
              <label className="flex items-center gap-2 text-xs font-semibold text-navy/70">
                <input type="checkbox" checked={holidayForm.isPaid} onChange={(e) => setHolidayForm({ ...holidayForm, isPaid: e.target.checked })} />
                Paid holiday
              </label>
              <button type="submit" disabled={busy} className="btn-secondary">Add holiday</button>
            </form>
            {holidays.length ? (
              <ul className="mt-4 space-y-1 text-xs">
                {holidays.map((h) => (
                  <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-ice/60 px-3 py-2">
                    <span><strong>{h.date.slice(0, 10)}</strong> · {h.name}</span>
                    <span className="text-navy/50">{h.isPaid ? 'Paid' : 'Unpaid'}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-3 text-xs text-navy/60">No holidays configured.</p>}
          </section>
        </div>
      </div>
    );
  }

  return (
    <Shell title="Attendance">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-navy/10 bg-white px-3 py-2 text-xs text-navy/70">
        <span><strong className="text-navy">Current date and time (IST):</strong> {formatIstClock(serverNowMs)}</span>
        <span>Date and shift times auto-fill in IST. Attendance data refreshes automatically every 30 seconds.</span>
      </div>

      {error ? <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      {isHr ? renderHrSection() : null}

      {hasEmployeeLink ? (
        <div className={isHr ? 'border-t border-navy/10 pt-6' : ''}>
          {isHr ? <h2 className="mb-3 text-base font-bold text-navy">My attendance</h2> : null}
          {selfData ? renderSelfService() : <p className="text-sm text-navy/60" role="status">Loading your attendance…</p>}
        </div>
      ) : !isHr ? (
        <div className="card p-5 text-sm leading-relaxed text-navy/70">
          <p className="font-semibold text-navy">No employee profile is linked to this login.</p>
          <p className="mt-1 text-xs text-navy/70">
            Attendance submission needs an employee record linked to your HRMS user. Ask Owner/HR to open Employees, select your employee profile,
            and create or link the login for your work email. After linking, refresh this page.
          </p>
        </div>
      ) : (
        <p className="text-xs leading-relaxed text-navy/60">
          Your HR/Owner account is not linked to an employee profile, so personal attendance submission is unavailable.
          You can still review and approve employee requests in the approval queue above.
        </p>
      )}
    </Shell>
  );
}
