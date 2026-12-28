import { upload } from '@vercel/blob/client';
import { API_BASE, HrmsApiError, apiFetch, csrfToken } from './api';

export type DocumentKind = 'PROFILE_PHOTO' | 'QUALIFICATION_PROOF' | 'ID_PROOF' | 'OTHER';

export interface UploadTarget {
  provider: 'vercel_blob' | 's3';
  storageKey: string;
  handleUploadPath?: string;
  uploadUrl?: string;
  expiresInSeconds: number;
  maxBytes?: number;
}

export interface UploadedDocument {
  id: string;
  employeeId: string;
  kind: DocumentKind;
  provider: string;
  originalName: string | null;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
}

export interface UploadedAttendanceEvidence {
  id: string;
  employeeId: string;
  kind: string;
  provider: string;
  originalName: string | null;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
}

const MAX_BYTES = 10 * 1024 * 1024;
const DOC_MIME = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const PHOTO_MIME = new Set(['image/jpeg', 'image/png']);

const EXT_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function inferMimeType(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MIME[ext] ?? '';
}

export async function uploadEmployeeDocument(
  employeeId: string,
  file: File,
  kind: DocumentKind,
): Promise<UploadedDocument> {
  const mimeType = inferMimeType(file);
  if (!mimeType || (kind === 'PROFILE_PHOTO' ? !PHOTO_MIME.has(mimeType) : !DOC_MIME.has(mimeType))) {
    throw new HrmsApiError(400, kind === 'PROFILE_PHOTO'
      ? 'Profile photo must be a JPG or PNG image'
      : 'Document must be PDF, JPG, PNG or DOCX');
  }
  if (file.size <= 0 || file.size > MAX_BYTES) {
    throw new HrmsApiError(400, 'File must be between 1 byte and 10 MB');
  }

  const target = await apiFetch<UploadTarget>(`/employees/${employeeId}/documents/presign`, {
    method: 'POST',
    body: JSON.stringify({ kind, mimeType, sizeBytes: file.size }),
  });

  let storageKey = target.storageKey;
  if (target.provider === 'vercel_blob') {
    if (!target.handleUploadPath) throw new HrmsApiError(500, 'Upload target is missing');
    const headers: Record<string, string> = {};
    const token = csrfToken();
    if (token) headers['x-csrf-token'] = token;
    const blob = await upload(storageKey, file, {
      access: 'private',
      handleUploadUrl: `${API_BASE}/api/v1${target.handleUploadPath}`,
      clientPayload: JSON.stringify({ kind, mimeType, sizeBytes: file.size, storageKey }),
      headers,
      contentType: mimeType,
    });
    storageKey = blob.pathname;
  } else {
    if (!target.uploadUrl) throw new HrmsApiError(500, 'Upload URL is missing');
    const put = await fetch(target.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: file,
    });
    if (!put.ok) throw new HrmsApiError(put.status || 502, 'Document upload to storage failed');
  }

  return apiFetch<UploadedDocument>(`/employees/${employeeId}/documents`, {
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      kind,
      provider: target.provider,
      storageKey,
      mimeType,
      sizeBytes: file.size,
      originalName: file.name,
    }),
  });
}

/** Upload private attendance evidence for the signed-in employee's own request. */
export async function uploadAttendanceEvidence(file: File): Promise<UploadedAttendanceEvidence> {
  const mimeType = inferMimeType(file);
  if (!mimeType || !DOC_MIME.has(mimeType)) {
    throw new HrmsApiError(400, 'Attachment must be PDF, JPG, PNG or DOCX');
  }
  if (file.size <= 0 || file.size > MAX_BYTES) {
    throw new HrmsApiError(400, 'File must be between 1 byte and 10 MB');
  }

  const target = await apiFetch<UploadTarget>('/attendance/attachments/presign', {
    method: 'POST',
    body: JSON.stringify({ mimeType, sizeBytes: file.size }),
  });

  let storageKey = target.storageKey;
  if (target.provider === 'vercel_blob') {
    if (!target.handleUploadPath) throw new HrmsApiError(500, 'Upload target is missing');
    const headers: Record<string, string> = {};
    const token = csrfToken();
    if (token) headers['x-csrf-token'] = token;
    const blob = await upload(storageKey, file, {
      access: 'private',
      handleUploadUrl: `${API_BASE}/api/v1${target.handleUploadPath}`,
      clientPayload: JSON.stringify({ mimeType, sizeBytes: file.size, storageKey }),
      headers,
      contentType: mimeType,
    });
    storageKey = blob.pathname;
  } else {
    if (!target.uploadUrl) throw new HrmsApiError(500, 'Upload URL is missing');
    const put = await fetch(target.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: file,
    });
    if (!put.ok) throw new HrmsApiError(put.status || 502, 'Attachment upload to storage failed');
  }

  return apiFetch<UploadedAttendanceEvidence>('/attendance/attachments/confirm', {
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({
      provider: target.provider,
      storageKey,
      mimeType,
      sizeBytes: file.size,
      originalName: file.name,
    }),
  });
}
