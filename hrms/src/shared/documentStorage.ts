import { del, head, issueSignedToken, presignUrl } from '@vercel/blob';
import { env } from './config.js';
import { AppError } from './errors.js';
import {
  ALLOWED_DOCUMENT_MIME,
  ALLOWED_PHOTO_MIME,
  MAX_DOCUMENT_BYTES,
  buildDocumentKey,
  deleteS3Object,
  extensionForMime,
  isS3Configured,
  presignDocumentDownload,
  presignDocumentUpload,
  verifyUploadedDocument,
} from './s3.js';

export const DOCUMENT_KINDS = ['PROFILE_PHOTO', 'QUALIFICATION_PROOF', 'ID_PROOF', 'OTHER'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export type DocumentStorageProvider = 's3' | 'vercel_blob';

export const MAX_SIGNED_URL_SECONDS = 300;

export function isBlobConfigured(): boolean {
  return Boolean(env.BLOB_READ_WRITE_TOKEN || (env.BLOB_STORE_ID && process.env.VERCEL_OIDC_TOKEN));
}

export function getDocumentStorageProvider(): DocumentStorageProvider | null {
  const preferred = env.DOCUMENT_STORAGE_PROVIDER;
  if (preferred === 'vercel_blob') return isBlobConfigured() ? 'vercel_blob' : null;
  if (preferred === 's3') return isS3Configured() ? 's3' : null;
  if (isBlobConfigured()) return 'vercel_blob';
  if (isS3Configured()) return 's3';
  return null;
}

export function isDocumentStorageConfigured(): boolean {
  return getDocumentStorageProvider() !== null;
}

export function isDocumentStorageConfiguredFor(provider: string): boolean {
  if (provider === 'vercel_blob') return isBlobConfigured();
  if (provider === 's3') return isS3Configured();
  return false;
}

export function allowedMimeTypesForKind(kind: string): string[] {
  if (kind === 'PROFILE_PHOTO') return [...ALLOWED_PHOTO_MIME];
  return [...ALLOWED_DOCUMENT_MIME.keys()];
}

export function isAllowedMimeForKind(kind: string, mimeType: string): boolean {
  return allowedMimeTypesForKind(kind).includes(mimeType);
}

export function buildStorageKey(employeeId: string, mimeType: string): string {
  return buildDocumentKey(employeeId, mimeType);
}

/** Validate that a storage key is a generated key bound to this exact employee and MIME type. */
export function assertDocumentKeyForEmployee(
  storageKey: string,
  employeeId: string,
  expectedMime?: string,
): void {
  const safeId = employeeId.replace(/[^A-Za-z0-9_-]/g, '');
  if (
    !/^employees\/[A-Za-z0-9_-]+\/[0-9a-f-]{36}\.[a-z0-9]+$/.test(storageKey) ||
    !storageKey.startsWith(`employees/${safeId}/`) ||
    storageKey.includes('..') ||
    storageKey.includes('\\')
  ) {
    throw AppError.badRequest('Invalid document key');
  }
  if (expectedMime) {
    const ext = extensionForMime(expectedMime);
    if (!ext || !storageKey.endsWith(`.${ext}`)) {
      throw AppError.badRequest('Document key does not match document type');
    }
  }
}

export async function presignStorageUpload(
  provider: DocumentStorageProvider,
  storageKey: string,
  mimeType: string,
  sizeBytes: number,
): Promise<{ uploadUrl: string; expiresInSeconds: number }> {
  if (provider !== 's3') throw AppError.badRequest('Upload URL is only used for S3 storage');
  if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
  return presignDocumentUpload(storageKey, mimeType, sizeBytes);
}

export async function verifyUploadedStorageDocument(
  provider: string,
  storageKey: string,
  employeeId: string,
  expectedBytes: number,
  expectedMime: string,
): Promise<void> {
  assertDocumentKeyForEmployee(storageKey, employeeId, expectedMime);
  if (provider === 's3') {
    if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    await verifyUploadedDocument(storageKey, employeeId, expectedBytes, expectedMime);
    return;
  }
  if (provider === 'vercel_blob') {
    if (!isBlobConfigured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    let info;
    try {
      info = await head(storageKey);
    } catch {
      throw AppError.badRequest('Uploaded document not found');
    }
    if (info.pathname !== storageKey) throw AppError.badRequest('Uploaded document key mismatch');
    if (info.size <= 0 || info.size > MAX_DOCUMENT_BYTES || info.size !== expectedBytes) {
      throw AppError.badRequest('Uploaded document size does not match');
    }
    const actualMime = (info.contentType ?? '').split(';')[0]?.trim().toLowerCase();
    if (actualMime !== expectedMime.toLowerCase()) {
      throw AppError.badRequest('Uploaded document type does not match');
    }
    return;
  }
  throw AppError.badRequest('Unsupported document storage provider');
}

export async function presignStorageDownload(
  provider: string,
  storageKey: string,
  expiresInSeconds = MAX_SIGNED_URL_SECONDS,
): Promise<{ downloadUrl: string; expiresInSeconds: number }> {
  const ttl = Math.min(Math.max(1, Math.floor(expiresInSeconds)), MAX_SIGNED_URL_SECONDS);
  if (provider === 's3') {
    if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    return presignDocumentDownload(storageKey, ttl);
  }
  if (provider === 'vercel_blob') {
    if (!isBlobConfigured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    const validUntil = Date.now() + ttl * 1000;
    const signedToken = await issueSignedToken({
      pathname: storageKey,
      operations: ['get'],
      validUntil,
    });
    const { presignedUrl } = await presignUrl(signedToken, {
      access: 'private',
      operation: 'get',
      pathname: storageKey,
      validUntil,
    });
    return { downloadUrl: presignedUrl, expiresInSeconds: ttl };
  }
  throw AppError.serviceUnavailable('Private document storage is not configured');
}

export async function deleteStorageDocument(provider: string, storageKey: string): Promise<void> {
  if (provider === 's3') {
    if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    await deleteS3Object(storageKey);
    return;
  }
  if (provider === 'vercel_blob') {
    if (!isBlobConfigured()) throw AppError.serviceUnavailable('Private document storage is not configured');
    await del(storageKey);
    return;
  }
  throw AppError.badRequest('Unsupported document storage provider');
}
