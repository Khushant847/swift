'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { apiFetch, HrmsApiError, isMfaError } from '@/lib/api';
import { uploadEmployeeDocument, type DocumentKind } from '@/lib/upload';
import { ErrorNotice } from '@/components/ErrorNotice';
import { Shell } from '@/components/Shell';

type SensitiveField = 'fatherName' | 'aadhaar' | 'pan' | 'address';

interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  email: string;
  departmentId: string;
  designationId: string | null;
  status: string;
  joiningDate: string;
  qualification: string | null;
  bloodGroup: string | null;
}

interface EmployeeProfile extends Employee {
  phone: string | null;
  reportingManagerId: string | null;
  exitDate: string | null;
  createdAt: string;
  fatherNameMasked: string | null;
  aadhaarMasked: string | null;
  panMasked: string | null;
  addressMasked: string | null;
  hasSensitive: Record<SensitiveField, boolean>;
  login: {
    userId: string;
    email: string;
    isActive: boolean;
    mfaEnabled: boolean;
    lastLoginAt: string | null;
  } | null;
}

interface Department { id: string; name: string }
interface Designation { id: string; title: string; departmentId: string | null }
interface HistoryRow { id: string; field: string; oldValue: string | null; newValue: string | null; effectiveAt: string }

interface EmployeeDocument {
  id: string;
  kind: DocumentKind;
  originalName: string | null;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  downloadUrl: string;
  expiresInSeconds: number;
}

const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] as const;

const DOCUMENT_KIND_LABELS: Record<DocumentKind, string> = {
  PROFILE_PHOTO: 'Profile photo',
  QUALIFICATION_PROOF: 'Qualification proof',
  ID_PROOF: 'ID proof',
  OTHER: 'Other document',
};

const SENSITIVE_LABELS: Record<SensitiveField, string> = {
  fatherName: "Father's name",
  aadhaar: 'Aadhaar number',
  pan: 'PAN number',
  address: 'Address',
};

interface OnboardForm {
  employeeCode: string;
  fullName: string;
  email: string;
  phone: string;
  departmentId: string;
  designationId: string;
  joiningDate: string;
  fatherName: string;
  aadhaar: string;
  pan: string;
  address: string;
  qualification: string;
  bloodGroup: string;
  emergencyContact: string;
}

interface EditForm {
  fullName: string;
  email: string;
  phone: string;
  departmentId: string;
  designationId: string;
  joiningDate: string;
  qualification: string;
  bloodGroup: string;
  fatherName: string;
  aadhaar: string;
  pan: string;
  address: string;
}

const EMPTY_ONBOARD: OnboardForm = {
  employeeCode: '', fullName: '', email: '', phone: '', departmentId: '', designationId: '',
  joiningDate: '', fatherName: '', aadhaar: '', pan: '', address: '', qualification: '',
  bloodGroup: '', emergencyContact: '',
};

function editFormFromProfile(profile: EmployeeProfile): EditForm {
  return {
    fullName: profile.fullName,
    email: '',
    phone: profile.phone ?? '',
    departmentId: profile.departmentId,
    designationId: profile.designationId ?? '',
    joiningDate: profile.joiningDate.slice(0, 10),
    qualification: profile.qualification ?? '',
    bloodGroup: profile.bloodGroup ?? '',
    fatherName: '',
    aadhaar: '',
    pan: '',
    address: '',
  };
}

interface UiError { message: string; mfa: boolean }

function toUiError(err: unknown, fallback: string): UiError {
  return { message: err instanceof HrmsApiError ? err.message : fallback, mfa: isMfaError(err) };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function EmployeesPage() {
  const { loading, user, grants } = useAuth();
  const router = useRouter();
  const canWrite = grants.some((g) => g.role === 'HR_ADMIN' || g.role === 'SUPER_ADMIN');
  const isOwner = grants.some((g) => g.role === 'SUPER_ADMIN');

  const [rows, setRows] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [designations, setDesignations] = useState<Designation[]>([]);
  const [error, setError] = useState<UiError | null>(null);
  const [onboardError, setOnboardError] = useState<UiError | null>(null);
  const [quickAddError, setQuickAddError] = useState<UiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newDeptName, setNewDeptName] = useState('');
  const [newDesignationTitle, setNewDesignationTitle] = useState('');
  const [orgBusy, setOrgBusy] = useState<'department' | 'designation' | null>(null);

  const [form, setForm] = useState<OnboardForm>(EMPTY_ONBOARD);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [profile, setProfile] = useState<EmployeeProfile | null>(null);
  const [documents, setDocuments] = useState<EmployeeDocument[]>([]);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [docsError, setDocsError] = useState<UiError | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [revealed, setRevealed] = useState<Partial<Record<SensitiveField, string | null>> | null>(null);
  const [revealBusy, setRevealBusy] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [uploadKind, setUploadKind] = useState<DocumentKind>('PROFILE_PHOTO');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadInputKey, setUploadInputKey] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [credentialsCopied, setCredentialsCopied] = useState(false);
  const [loginCredentials, setLoginCredentials] = useState<{
    employeeName: string;
    email: string;
    userId: string;
    temporaryPassword: string;
  } | null>(null);

  const load = useCallback(async () => {
    try {
      const [emps, depts, desigs] = await Promise.all([
        apiFetch<Employee[]>('/employees?limit=100'),
        apiFetch<Department[]>('/departments'),
        apiFetch<Designation[]>('/designations'),
      ]);
      setRows(emps);
      setDepartments(depts);
      setDesignations(desigs);
      setForm((f) => ({ ...f, departmentId: f.departmentId || depts[0]?.id || '' }));
      setError(null);
    } catch (err) {
      setError(toUiError(err, 'Unable to load employees'));
    }
  }, []);

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [loading, user, router]);
  useEffect(() => {
    if (!loading && user) void load();
  }, [loading, user, load]);

  const openEmployee = useCallback(async (id: string) => {
    setActiveId(id);
    setProfile(null);
    setDocuments([]);
    setHistory([]);
    setRevealed(null);
    setEditOpen(false);
    setEditForm(null);
    setDocsError(null);
    setLoginCredentials(null);
    setCredentialsCopied(false);
    setDetailLoading(true);
    try {
      const [p, h] = await Promise.all([
        apiFetch<EmployeeProfile>(`/employees/${id}`),
        apiFetch<HistoryRow[]>(`/employees/${id}/history`).catch(() => []),
      ]);
      setProfile(p);
      setHistory(h);
    } catch (err) {
      setError(toUiError(err, 'Unable to load employee profile'));
    } finally {
      setDetailLoading(false);
    }
    try {
      const docs = await apiFetch<EmployeeDocument[]>(`/employees/${id}/documents`);
      setDocuments(docs);
      setDocsError(null);
    } catch (err) {
      setDocuments([]);
      setDocsError(toUiError(err, 'Unable to load documents'));
    }
  }, []);

  async function reloadDocuments(id: string) {
    try {
      const docs = await apiFetch<EmployeeDocument[]>(`/employees/${id}/documents`);
      setDocuments(docs);
      setDocsError(null);
    } catch (err) {
      setDocuments([]);
      setDocsError(toUiError(err, 'Unable to load documents'));
    }
  }

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setOnboardError(null);
    setQuickAddError(null);
    setNotice(null);
    try {
      const payload: Record<string, string> = {
        employeeCode: form.employeeCode.trim(),
        fullName: form.fullName.trim(),
        email: form.email.trim(),
        departmentId: form.departmentId,
        joiningDate: form.joiningDate,
      };
      const optionalFields: Array<[keyof OnboardForm, string]> = [
        ['designationId', form.designationId],
        ['phone', form.phone],
        ['fatherName', form.fatherName],
        ['aadhaar', form.aadhaar],
        ['pan', form.pan],
        ['address', form.address],
        ['qualification', form.qualification],
        ['bloodGroup', form.bloodGroup],
        ['emergencyContact', form.emergencyContact],
      ];
      for (const [key, value] of optionalFields) {
        if (value.trim()) payload[key] = value.trim();
      }
      const created = await apiFetch<EmployeeProfile>('/employees', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(payload),
      });
      setForm((f) => ({ ...EMPTY_ONBOARD, departmentId: f.departmentId || departments[0]?.id || '' }));
      setOnboardError(null);
      setNotice(`${created.fullName} created. Upload profile photo and qualification documents below.`);
      await load();
      await openEmployee(created.id);
    } catch (err) {
      setOnboardError(toUiError(err, 'Create failed'));
    } finally {
      setBusy(false);
    }
  }

  async function onQuickAddDepartment() {
    const name = newDeptName.trim();
    if (name.length < 2) return;
    setOrgBusy('department');
    setError(null);
    setQuickAddError(null);
    setNotice(null);
    try {
      const dept = await apiFetch<Department>('/departments', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ name }),
      });
      setDepartments((prev) => {
        const next = prev.some((d) => d.id === dept.id) ? prev : [...prev, dept];
        return [...next].sort((a, b) => a.name.localeCompare(b.name));
      });
      setNewDeptName('');
      setForm((f) => ({ ...f, departmentId: dept.id, designationId: '' }));
      setQuickAddError(null);
      setNotice(`Department "${dept.name}" added and selected`);
    } catch (err) {
      setQuickAddError(toUiError(err, 'Department creation failed'));
    } finally {
      setOrgBusy(null);
    }
  }

  async function onQuickAddDesignation() {
    const title = newDesignationTitle.trim();
    if (title.length < 2) return;
    setOrgBusy('designation');
    setError(null);
    setQuickAddError(null);
    setNotice(null);
    try {
      const created = await apiFetch<Designation>('/designations', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ title, departmentId: form.departmentId || null }),
      });
      setDesignations((prev) => {
        const next = prev.some((d) => d.id === created.id) ? prev : [...prev, created];
        return [...next].sort((a, b) => a.title.localeCompare(b.title));
      });
      setNewDesignationTitle('');
      setForm((f) => ({ ...f, designationId: created.id }));
      setQuickAddError(null);
      setNotice(`Designation "${created.title}" added and selected`);
    } catch (err) {
      setQuickAddError(toUiError(err, 'Designation creation failed'));
    } finally {
      setOrgBusy(null);
    }
  }

  async function onDeactivate(id: string) {
    if (!confirm('Deactivate this employee and revoke their sessions?')) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/employees/${id}/deactivate`, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({}),
      });
      setNotice('Employee deactivated');
      await load();
      if (activeId === id) await openEmployee(id);
    } catch (err) {
      setError(toUiError(err, 'Deactivation failed'));
    }
  }

  async function onCreateLogin() {
    if (!profile || !isOwner) return;
    if (!confirm(`Create an HRMS login for ${profile.fullName} (${profile.email})?`)) return;
    setLoginBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await apiFetch<{ employeeId: string; userId: string; email: string; temporaryPassword: string }>(
        `/employees/${profile.id}/login`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': crypto.randomUUID() },
          body: JSON.stringify({}),
        },
      );
      setLoginCredentials({
        employeeName: profile.fullName,
        email: data.email,
        userId: data.userId,
        temporaryPassword: data.temporaryPassword,
      });
      setCredentialsCopied(false);
      setNotice(`Login created for ${profile.fullName}. Share the temporary password securely; it is shown only once.`);
      const refreshed = await apiFetch<EmployeeProfile>(`/employees/${profile.id}`);
      setProfile(refreshed);
    } catch (err) {
      setError(toUiError(err, 'Login creation failed'));
    } finally {
      setLoginBusy(false);
    }
  }

  async function onResetLoginPassword() {
    if (!profile || !isOwner || !profile.login) return;
    if (!confirm(`Reset the HRMS password for ${profile.fullName}? All active sessions will be signed out.`)) return;
    setLoginBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await apiFetch<{ employeeId: string; userId: string; email: string; temporaryPassword: string }>(
        `/employees/${profile.id}/login/reset-password`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': crypto.randomUUID() },
          body: JSON.stringify({}),
        },
      );
      setLoginCredentials({
        employeeName: profile.fullName,
        email: data.email,
        userId: data.userId,
        temporaryPassword: data.temporaryPassword,
      });
      setCredentialsCopied(false);
      setNotice(`Password reset for ${profile.fullName}. Previous sessions were revoked.`);
      const refreshed = await apiFetch<EmployeeProfile>(`/employees/${profile.id}`);
      setProfile(refreshed);
    } catch (err) {
      setError(toUiError(err, 'Password reset failed'));
    } finally {
      setLoginBusy(false);
    }
  }

  async function onCopyLoginDetails() {
    if (!loginCredentials) return;
    const text = [
      'Swift Workforce login',
      `URL: ${window.location.origin}/workforce/login`,
      `Email: ${loginCredentials.email}`,
      `Temporary password: ${loginCredentials.temporaryPassword}`,
      `Change password after signing in: ${window.location.origin}/workforce/security/mfa`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCredentialsCopied(true);
      setNotice('Login details copied to clipboard');
    } catch {
      setError({ message: 'Unable to copy automatically. Select and copy the password manually.', mfa: false });
    }
  }

  async function onReveal() {
    if (!profile || !canWrite) return;
    const fields = (Object.keys(profile.hasSensitive) as SensitiveField[]).filter((field) => profile.hasSensitive[field]);
    if (!fields.length) return;
    setRevealBusy(true);
    setError(null);
    try {
      const data = await apiFetch<Partial<Record<SensitiveField, string | null>>>(
        `/employees/${profile.id}/reveal-sensitive`,
        { method: 'POST', body: JSON.stringify({ fields }) },
      );
      setRevealed(data);
      setNotice('Sensitive details revealed. This action is recorded in the audit log.');
    } catch (err) {
      setError(toUiError(err, 'Unable to reveal sensitive details'));
    } finally {
      setRevealBusy(false);
    }
  }

  function openEdit() {
    if (!profile) return;
    setEditForm(editFormFromProfile(profile));
    setEditOpen(true);
  }

  async function onSaveEdit(e: FormEvent) {
    e.preventDefault();
    if (!profile || !editForm) return;
    const payload: Record<string, string | null> = {};
    if (editForm.fullName.trim() !== profile.fullName) payload.fullName = editForm.fullName.trim();
    if (editForm.email.trim() && editForm.email.trim().toLowerCase() !== profile.email) {
      payload.email = editForm.email.trim().toLowerCase();
    }
    if (editForm.phone.trim() && editForm.phone.trim() !== (profile.phone ?? '')) payload.phone = editForm.phone.trim();
    if (editForm.departmentId !== profile.departmentId) payload.departmentId = editForm.departmentId;
    if (editForm.designationId !== (profile.designationId ?? '')) payload.designationId = editForm.designationId || null;
    if (editForm.joiningDate !== profile.joiningDate.slice(0, 10)) payload.joiningDate = editForm.joiningDate;
    if (editForm.qualification.trim() && editForm.qualification.trim() !== (profile.qualification ?? '')) {
      payload.qualification = editForm.qualification.trim();
    }
    if (editForm.bloodGroup && editForm.bloodGroup !== (profile.bloodGroup ?? '')) payload.bloodGroup = editForm.bloodGroup;
    if (editForm.fatherName.trim()) payload.fatherName = editForm.fatherName.trim();
    if (editForm.aadhaar.trim()) payload.aadhaar = editForm.aadhaar.trim();
    if (editForm.pan.trim()) payload.pan = editForm.pan.trim();
    if (editForm.address.trim()) payload.address = editForm.address.trim();

    if (!Object.keys(payload).length) {
      setNotice('No changes to save');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await apiFetch<EmployeeProfile>(`/employees/${profile.id}`, {
        method: 'PATCH',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(payload),
      });
      setProfile(updated);
      setEditOpen(false);
      setEditForm(null);
      setRevealed(null);
      setNotice('Employee profile updated');
      await load();
      const h = await apiFetch<HistoryRow[]>(`/employees/${profile.id}/history`).catch(() => []);
      setHistory(h);
    } catch (err) {
      setError(toUiError(err, 'Update failed'));
    } finally {
      setBusy(false);
    }
  }

  async function onUpload(e: FormEvent) {
    e.preventDefault();
    if (!activeId || !uploadFile) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const doc = await uploadEmployeeDocument(activeId, uploadFile, uploadKind);
      setNotice(`${DOCUMENT_KIND_LABELS[doc.kind]} uploaded`);
      setUploadFile(null);
      setUploadInputKey((k) => k + 1);
      await reloadDocuments(activeId);
    } catch (err) {
      setError(toUiError(err, 'Document upload failed'));
    } finally {
      setUploading(false);
    }
  }

  async function onDeleteDocument(doc: EmployeeDocument) {
    if (!activeId) return;
    if (!confirm(`Delete ${doc.originalName ?? DOCUMENT_KIND_LABELS[doc.kind]}? This cannot be undone.`)) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/employees/${activeId}/documents/${doc.id}`, {
        method: 'DELETE',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      setNotice('Document deleted');
      await reloadDocuments(activeId);
    } catch (err) {
      setError(toUiError(err, 'Document delete failed'));
    }
  }

  if (loading || !user) {
    return <main className="flex min-h-screen items-center justify-center"><p role="status" className="text-sm text-navy/60">Loading…</p></main>;
  }

  const deptName = (id: string) => departments.find((d) => d.id === id)?.name ?? '—';
  const designationsFor = (departmentId: string) =>
    designations.filter((d) => !d.departmentId || d.departmentId === departmentId);
  const profilePhoto = documents.find((doc) => doc.kind === 'PROFILE_PHOTO' && doc.mimeType.startsWith('image/'));
  const hasSensitiveValues = profile
    ? (Object.keys(profile.hasSensitive) as SensitiveField[]).some((field) => profile.hasSensitive[field])
    : false;

  return (
    <Shell title="Employees">
      {error ? <ErrorNotice message={error.message} mfa={error.mfa} /> : null}
      {notice ? <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div> : null}

      {!departments.length && canWrite ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          No departments exist yet. Use <strong>Quick add</strong> in the onboarding section below, or <Link href="/admin" className="font-semibold underline">create one in Admin</Link>, before onboarding employees.
        </div>
      ) : null}

      <section className="card overflow-hidden">
        <div className="border-b border-navy/10 px-5 py-4">
          <h2 className="text-sm font-semibold text-navy">Employees in your authorized scope</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-ice/60 text-xs uppercase text-navy/60">
              <tr><th className="px-5 py-3">Code</th><th className="px-5 py-3">Name</th><th className="px-5 py-3">Department</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Actions</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className={`border-t border-navy/5 ${activeId === r.id ? 'bg-ice/50' : ''}`}>
                  <td className="px-5 py-3 font-medium">{r.employeeCode}</td>
                  <td className="px-5 py-3">{r.fullName}</td>
                  <td className="px-5 py-3">{deptName(r.departmentId)}</td>
                  <td className="px-5 py-3">{r.status}</td>
                  <td className="px-5 py-3">
                    <div className="flex gap-2">
                      <button type="button" onClick={() => void openEmployee(r.id)} className="btn-secondary !px-2.5 !py-1 text-xs">View profile</button>
                      {canWrite && r.status !== 'OFFBOARDED' ? (
                        <button type="button" onClick={() => void onDeactivate(r.id)} className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50">Deactivate</button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
              {!rows.length ? <tr><td colSpan={5} className="px-5 py-6 text-navy/60">No employees in scope yet.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      {activeId ? (
        <section className="card p-5">
          {detailLoading && !profile ? (
            <p role="status" className="text-sm text-navy/60">Loading profile…</p>
          ) : profile ? (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex items-start gap-4">
                  {profilePhoto ? (
                    <img src={profilePhoto.downloadUrl} alt={`${profile.fullName} profile photo`} className="h-20 w-20 rounded-xl object-cover ring-1 ring-navy/10" />
                  ) : (
                    <div className="flex h-20 w-20 items-center justify-center rounded-xl bg-ice text-xs text-navy/50">No photo</div>
                  )}
                  <div>
                    <h2 className="text-base font-semibold text-navy">{profile.fullName}</h2>
                    <p className="text-xs text-navy/60">{profile.employeeCode} · {profile.email}</p>
                    <p className="mt-1 text-xs text-navy/60">
                      {deptName(profile.departmentId)}
                      {profile.designationId ? ` · ${designations.find((d) => d.id === profile.designationId)?.title ?? 'Designation'}` : ''}
                      {' · '}{profile.status}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {canWrite ? <button type="button" onClick={openEdit} className="btn-secondary !py-1.5 text-xs">Edit profile</button> : null}
                  <button type="button" onClick={() => { setActiveId(null); setProfile(null); setDocuments([]); setRevealed(null); setLoginCredentials(null); }} className="btn-secondary !py-1.5 text-xs">Close</button>
                </div>
              </div>

              {isOwner ? (
                <div className="rounded-xl border border-navy/10 p-4">
                  <h3 className="text-sm font-semibold text-navy">Employee login</h3>
                  {profile.login ? (
                    <div className="mt-2 space-y-2">
                      <p className="text-xs text-navy/60">
                        Linked HRMS account: <span className="font-semibold text-navy">{profile.login.email}</span>
                        {' · '}{profile.login.isActive ? 'Active' : 'Inactive'}
                        {' · '}MFA {profile.login.mfaEnabled ? 'enabled' : 'not enabled'}
                      </p>
                      <p className="text-xs text-navy/50">
                        User ID: <code className="select-all font-mono">{profile.login.userId}</code>
                        {profile.login.lastLoginAt
                          ? ` · Last login ${new Date(profile.login.lastLoginAt).toLocaleString('en-IN')}`
                          : ' · Never signed in'}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {profile.status !== 'OFFBOARDED' && profile.login.isActive ? (
                          <button type="button" onClick={() => void onResetLoginPassword()} disabled={loginBusy} className="btn-secondary !py-1.5 text-xs">
                            {loginBusy ? 'Working…' : 'Reset password'}
                          </button>
                        ) : null}
                      </div>
                      <p className="text-xs text-navy/50">
                        Need HR or Manager access? After creating the login, grant the role to this User ID from{' '}
                        <Link href="/admin" className="font-semibold underline">Admin</Link>.
                      </p>
                    </div>
                  ) : (
                    <div className="mt-2 space-y-2">
                      <p className="text-xs text-navy/60">
                        No HRMS login is linked to this employee yet. Create a login so they can sign in at{' '}
                        <code>/workforce/login</code> and use employee self-service attendance.
                      </p>
                      {profile.status !== 'OFFBOARDED' ? (
                        <button type="button" onClick={() => void onCreateLogin()} disabled={loginBusy} className="btn-primary !py-1.5 text-xs">
                          {loginBusy ? 'Creating…' : 'Create login'}
                        </button>
                      ) : (
                        <p className="text-xs text-navy/50">Offboarded employees cannot receive a new login.</p>
                      )}
                    </div>
                  )}
                  {loginCredentials ? (
                    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                      <p className="font-semibold">One-time login details for {loginCredentials.employeeName}</p>
                      <p className="mt-1">Share these securely now. The temporary password is shown only once and is not stored in readable form.</p>
                      <dl className="mt-2 space-y-1">
                        <div>
                          <dt className="inline font-semibold">Login URL: </dt>
                          <dd className="inline">/workforce/login</dd>
                        </div>
                        <div>
                          <dt className="inline font-semibold">Email: </dt>
                          <dd className="inline select-all font-mono">{loginCredentials.email}</dd>
                        </div>
                        <div>
                          <dt className="inline font-semibold">Temporary password: </dt>
                          <dd className="inline select-all font-mono">{loginCredentials.temporaryPassword}</dd>
                        </div>
                      </dl>
                      <p className="mt-2">
                        Ask the employee to change this password immediately after signing in at{' '}
                        <Link href="/security/mfa" className="font-semibold underline">Security &amp; password</Link>.
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button type="button" onClick={() => void onCopyLoginDetails()} className="btn-secondary !py-1 text-xs">
                          {credentialsCopied ? 'Copied' : 'Copy login details'}
                        </button>
                        <button type="button" onClick={() => setLoginCredentials(null)} className="btn-secondary !py-1 text-xs">Dismiss</button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div><span className="block text-xs text-navy/50">Joining date</span>{profile.joiningDate.slice(0, 10)}</div>
                <div><span className="block text-xs text-navy/50">Phone</span>{profile.phone ?? '—'}</div>
                <div><span className="block text-xs text-navy/50">Qualification</span>{profile.qualification ?? '—'}</div>
                <div><span className="block text-xs text-navy/50">Blood group</span>{profile.bloodGroup ?? '—'}</div>
                <div><span className="block text-xs text-navy/50">Aadhaar</span>{revealed?.aadhaar ?? profile.aadhaarMasked ?? '—'}</div>
                <div><span className="block text-xs text-navy/50">PAN</span>{revealed?.pan ?? profile.panMasked ?? '—'}</div>
                <div><span className="block text-xs text-navy/50">Father&apos;s name</span>{revealed?.fatherName ?? profile.fatherNameMasked ?? '—'}</div>
                <div className="sm:col-span-2"><span className="block text-xs text-navy/50">Address</span>{revealed?.address ?? profile.addressMasked ?? '—'}</div>
              </div>

              {canWrite && hasSensitiveValues ? (
                <div className="rounded-lg border border-navy/10 bg-ice/40 px-4 py-3">
                  <p className="text-xs text-navy/60">
                    Aadhaar, PAN, father&apos;s name and address are encrypted at rest and masked by default.
                    Revealing full values is restricted to HR/Owner with MFA and is recorded in the audit log.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {revealed ? (
                      <button type="button" onClick={() => setRevealed(null)} className="btn-secondary !py-1.5 text-xs">Hide sensitive details</button>
                    ) : (
                      <button type="button" onClick={() => void onReveal()} disabled={revealBusy} className="btn-secondary !py-1.5 text-xs">
                        {revealBusy ? 'Revealing…' : 'Reveal sensitive details'}
                      </button>
                    )}
                  </div>
                </div>
              ) : null}

              {editOpen && editForm ? (
                <form onSubmit={onSaveEdit} className="rounded-xl border border-navy/10 p-4">
                  <h3 className="text-sm font-semibold text-navy">Edit profile</h3>
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <label className="text-xs text-navy/60">Full name
                      <input required minLength={2} className="input mt-1" value={editForm.fullName} onChange={(e) => setEditForm({ ...editForm, fullName: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">New email (optional)
                      <input type="email" className="input mt-1" autoComplete="off" placeholder={profile.email} value={editForm.email} onChange={(e) => setEditForm({ ...editForm, email: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">Phone
                      <input className="input mt-1" value={editForm.phone} onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">Department
                      <select required className="input mt-1" value={editForm.departmentId} onChange={(e) => setEditForm({ ...editForm, departmentId: e.target.value, designationId: '' })}>
                        {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                      </select>
                    </label>
                    <label className="text-xs text-navy/60">Designation
                      <select className="input mt-1" value={editForm.designationId} onChange={(e) => setEditForm({ ...editForm, designationId: e.target.value })}>
                        <option value="">No designation</option>
                        {designationsFor(editForm.departmentId).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
                      </select>
                    </label>
                    <label className="text-xs text-navy/60">Joining date
                      <input type="date" required className="input mt-1" value={editForm.joiningDate} onChange={(e) => setEditForm({ ...editForm, joiningDate: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">Qualification
                      <input className="input mt-1" value={editForm.qualification} onChange={(e) => setEditForm({ ...editForm, qualification: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">Blood group
                      <select className="input mt-1" value={editForm.bloodGroup} onChange={(e) => setEditForm({ ...editForm, bloodGroup: e.target.value })}>
                        <option value="">Not specified</option>
                        {BLOOD_GROUPS.map((bg) => <option key={bg} value={bg}>{bg}</option>)}
                      </select>
                    </label>
                    <label className="text-xs text-navy/60">New father&apos;s name (optional)
                      <input className="input mt-1" autoComplete="off" value={editForm.fatherName} onChange={(e) => setEditForm({ ...editForm, fatherName: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">New Aadhaar number (optional)
                      <input className="input mt-1" inputMode="numeric" autoComplete="off" placeholder={profile.aadhaarMasked ?? '12-digit Aadhaar'} value={editForm.aadhaar} onChange={(e) => setEditForm({ ...editForm, aadhaar: e.target.value })} />
                    </label>
                    <label className="text-xs text-navy/60">New PAN (optional)
                      <input className="input mt-1" autoComplete="off" placeholder={profile.panMasked ?? 'ABCDE1234F'} value={editForm.pan} onChange={(e) => setEditForm({ ...editForm, pan: e.target.value.toUpperCase() })} />
                    </label>
                    <label className="text-xs text-navy/60 sm:col-span-2">New address (optional)
                      <textarea className="input mt-1" rows={2} autoComplete="off" value={editForm.address} onChange={(e) => setEditForm({ ...editForm, address: e.target.value })} />
                    </label>
                  </div>
                  <p className="mt-2 text-xs text-navy/50">New email and sensitive fields are only updated when you enter a new value; existing values stay intact otherwise. If the employee has an HRMS login, its sign-in email updates too.</p>
                  <div className="mt-3 flex gap-2">
                    <button type="submit" disabled={busy} className="btn-primary !py-2">{busy ? 'Saving…' : 'Save changes'}</button>
                    <button type="button" onClick={() => { setEditOpen(false); setEditForm(null); }} className="btn-secondary !py-2">Cancel</button>
                  </div>
                </form>
              ) : null}

              <div>
                <h3 className="text-sm font-semibold text-navy">Photo &amp; documents</h3>
                {canWrite ? (
                  <form onSubmit={onUpload} className="mt-3 flex flex-wrap items-end gap-2">
                    <label className="text-xs text-navy/60">Document type
                      <select className="input mt-1 !w-auto" value={uploadKind} onChange={(e) => setUploadKind(e.target.value as DocumentKind)}>
                        {(Object.keys(DOCUMENT_KIND_LABELS) as DocumentKind[]).map((kind) => (
                          <option key={kind} value={kind}>{DOCUMENT_KIND_LABELS[kind]}</option>
                        ))}
                      </select>
                    </label>
                    <label className="text-xs text-navy/60">File (max 10 MB)
                      <input
                        key={uploadInputKey}
                        type="file"
                        className="input mt-1 !w-auto !py-2"
                        accept={uploadKind === 'PROFILE_PHOTO' ? 'image/jpeg,image/png' : 'application/pdf,image/jpeg,image/png,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document'}
                        onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                      />
                    </label>
                    <button type="submit" disabled={uploading || !uploadFile} className="btn-primary !py-2">{uploading ? 'Uploading…' : 'Upload'}</button>
                  </form>
                ) : null}
                {docsError ? (
                  <p className="mt-2 text-xs text-amber-700">
                    {docsError.message}
                    {docsError.mfa ? <> <Link href="/security/mfa" className="font-semibold underline">Enable MFA</Link></> : null}
                  </p>
                ) : null}
                <ul className="mt-3 space-y-2 text-sm">
                  {documents.map((doc) => (
                    <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-ice/60 px-3 py-2">
                      <div>
                        <span className="font-medium">{DOCUMENT_KIND_LABELS[doc.kind]}</span>
                        {doc.originalName ? <span className="text-navy/60"> · {doc.originalName}</span> : null}
                        <span className="block text-xs text-navy/50">{formatBytes(doc.sizeBytes)} · uploaded {new Date(doc.uploadedAt).toLocaleString('en-IN')} · link expires in {doc.expiresInSeconds}s</span>
                      </div>
                      <div className="flex gap-2">
                        <a href={doc.downloadUrl} target="_blank" rel="noopener noreferrer" className="btn-secondary !px-2.5 !py-1 text-xs">Open</a>
                        {canWrite ? (
                          <button type="button" onClick={() => void onDeleteDocument(doc)} className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50">Delete</button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                  {!documents.length && !docsError ? <li className="text-xs text-navy/50">No documents uploaded yet.</li> : null}
                </ul>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-navy">Change history</h3>
                {history.length ? (
                  <ul className="mt-2 space-y-2 text-xs">
                    {history.map((h) => (
                      <li key={h.id} className="rounded-lg bg-ice/60 px-3 py-2">
                        <span className="font-semibold">{h.field}</span>: {h.oldValue ?? '—'} → {h.newValue ?? '—'}
                        <span className="ml-2 text-navy/50">{new Date(h.effectiveAt).toLocaleString('en-IN')}</span>
                      </li>
                    ))}
                  </ul>
                ) : <p className="mt-2 text-xs text-navy/60">No recorded changes.</p>}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {canWrite ? (
        <section className="card p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-navy">Onboard employee</h2>
              <p className="text-xs text-navy/50">Sensitive identity fields are encrypted at rest and shown masked. Upload photo and documents after creating the employee.</p>
            </div>
          </div>
          <div className="mt-4 rounded-xl border border-navy/10 bg-ice/40 p-4">
            <h3 className="text-sm font-semibold text-navy">Quick add department or designation</h3>
            <p className="mt-1 text-xs text-navy/50">Missing an option? Add it here and it will be selected automatically. Owner/HR Admin must have authenticator MFA enabled.</p>
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <form onSubmit={(e) => { e.preventDefault(); void onQuickAddDepartment(); }} className="space-y-1.5">
                <div className="flex flex-wrap gap-2">
                  <input aria-label="New department name" required minLength={2} maxLength={120} className="input min-w-[200px] flex-1" placeholder="New department name" value={newDeptName} onChange={(e) => setNewDeptName(e.target.value)} />
                  <button type="submit" disabled={orgBusy !== null || newDeptName.trim().length < 2} className="btn-secondary !py-2 text-xs">
                    {orgBusy === 'department' ? 'Adding…' : 'Add department'}
                  </button>
                </div>
                <p className="text-xs text-navy/50">
                  {departments.length ? 'New departments appear in the Department dropdown below.' : 'No departments yet. Add the first department here.'}
                </p>
              </form>
              <form onSubmit={(e) => { e.preventDefault(); void onQuickAddDesignation(); }} className="space-y-1.5">
                <div className="flex flex-wrap gap-2">
                  <input aria-label="New designation title" required minLength={2} maxLength={120} className="input min-w-[200px] flex-1" placeholder="New designation (e.g. Service Engineer)" value={newDesignationTitle} onChange={(e) => setNewDesignationTitle(e.target.value)} />
                  <button type="submit" disabled={orgBusy !== null || newDesignationTitle.trim().length < 2} className="btn-secondary !py-2 text-xs">
                    {orgBusy === 'designation' ? 'Adding…' : 'Add designation'}
                  </button>
                </div>
                <p className="text-xs text-navy/50">
                  {form.departmentId
                    ? 'Linked to the department currently selected below.'
                    : 'Select a department below first to link this designation to it.'}
                </p>
              </form>
            </div>
            {quickAddError ? <div className="mt-3"><ErrorNotice message={quickAddError.message} mfa={quickAddError.mfa} /></div> : null}
          </div>
          <form onSubmit={onCreate} className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="text-xs text-navy/60">Employee code *
              <input aria-label="Employee code" required minLength={2} maxLength={40} className="input mt-1" placeholder="e.g. SI-001" value={form.employeeCode} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">Full name *
              <input aria-label="Full name" required minLength={2} maxLength={160} className="input mt-1" placeholder="Full name" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">Work email *
              <input aria-label="Email" type="email" required maxLength={200} className="input mt-1" placeholder="name@swiftinstruments.in" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">Phone
              <input aria-label="Phone" className="input mt-1" inputMode="tel" placeholder="+91XXXXXXXXXX" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">Father&apos;s name
              <input aria-label="Father's name" className="input mt-1" value={form.fatherName} onChange={(e) => setForm({ ...form, fatherName: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">Aadhaar number
              <input aria-label="Aadhaar number" className="input mt-1" inputMode="numeric" placeholder="12-digit Aadhaar" value={form.aadhaar} onChange={(e) => setForm({ ...form, aadhaar: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">PAN
              <input aria-label="PAN" className="input mt-1" placeholder="ABCDE1234F" value={form.pan} onChange={(e) => setForm({ ...form, pan: e.target.value.toUpperCase() })} />
            </label>
            <label className="text-xs text-navy/60">Qualification
              <input aria-label="Qualification" className="input mt-1" placeholder="e.g. B.Tech Mechanical" value={form.qualification} onChange={(e) => setForm({ ...form, qualification: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60">Blood group
              <select aria-label="Blood group" className="input mt-1" value={form.bloodGroup} onChange={(e) => setForm({ ...form, bloodGroup: e.target.value })}>
                <option value="">Not specified</option>
                {BLOOD_GROUPS.map((bg) => <option key={bg} value={bg}>{bg}</option>)}
              </select>
            </label>
            <label className="text-xs text-navy/60">Department *
              <select aria-label="Department" required className="input mt-1" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value, designationId: '' })}>
                <option value="">Select department…</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
            <label className="text-xs text-navy/60">Designation
              <select aria-label="Designation" className="input mt-1" value={form.designationId} onChange={(e) => setForm({ ...form, designationId: e.target.value })}>
                <option value="">No designation</option>
                {designationsFor(form.departmentId).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
              </select>
            </label>
            <label className="text-xs text-navy/60">Joining date *
              <input aria-label="Joining date" type="date" required className="input mt-1" value={form.joiningDate} onChange={(e) => setForm({ ...form, joiningDate: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60 sm:col-span-2 lg:col-span-3">Address
              <textarea aria-label="Address" rows={2} className="input mt-1" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </label>
            <label className="text-xs text-navy/60 sm:col-span-2 lg:col-span-3">Emergency contact
              <input aria-label="Emergency contact" className="input mt-1" placeholder="Name and phone" value={form.emergencyContact} onChange={(e) => setForm({ ...form, emergencyContact: e.target.value })} />
            </label>
            {onboardError ? <div className="sm:col-span-2 lg:col-span-3"><ErrorNotice message={onboardError.message} mfa={onboardError.mfa} /></div> : null}
            <div className="sm:col-span-2 lg:col-span-3">
              <button type="submit" disabled={busy || !departments.length} className="btn-primary">{busy ? 'Saving…' : 'Create employee'}</button>
            </div>
          </form>
        </section>
      ) : null}
    </Shell>
  );
}
