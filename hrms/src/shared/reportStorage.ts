import { issueSignedToken, presignUrl, put } from '@vercel/blob';
import { env, isProd } from './config.js';
import { AppError } from './errors.js';
import { REPORT_FORMAT_META, type ReportFormat } from './reportFormats.js';
import { MAX_SIGNED_URL_SECONDS, isS3Configured, presignPrivateDownload, putPrivateObject } from './s3.js';

export interface ReportStorageAdapter {
  isConfigured(): boolean;
  putReport(key: string, content: Buffer, contentType: string): Promise<{ bytes: number }>;
  presignDownload(key: string, expiresInSeconds?: number): Promise<{ downloadUrl: string; expiresInSeconds: number }>;
  getReport?(key: string): Promise<Buffer | null>;
}

export type ReportStorageProvider = 's3' | 'vercel_blob';

export const REPORT_SIGNED_URL_SECONDS = MAX_SIGNED_URL_SECONDS; // 300s

export function isReportBlobConfigured(): boolean {
  return Boolean(env.BLOB_READ_WRITE_TOKEN || (env.BLOB_STORE_ID && process.env.VERCEL_OIDC_TOKEN));
}

/** Match documentStorage provider priority: explicit preference, otherwise Vercel Blob then S3. */
export function selectReportStorageProvider(
  preferred: string,
  blobConfigured: boolean,
  s3Configured: boolean,
): ReportStorageProvider | null {
  if (preferred === 'vercel_blob') return blobConfigured ? 'vercel_blob' : null;
  if (preferred === 's3') return s3Configured ? 's3' : null;
  if (blobConfigured) return 'vercel_blob';
  if (s3Configured) return 's3';
  return null;
}

export function getReportStorageProvider(): ReportStorageProvider | null {
  return selectReportStorageProvider(env.DOCUMENT_STORAGE_PROVIDER, isReportBlobConfigured(), isS3Configured());
}

const s3Adapter: ReportStorageAdapter = {
  isConfigured: isS3Configured,
  putReport: (key, content, contentType) => putPrivateObject(key, content, contentType),
  presignDownload: (key, expiresInSeconds = REPORT_SIGNED_URL_SECONDS) =>
    presignPrivateDownload(key, expiresInSeconds),
};

const blobAdapter: ReportStorageAdapter = {
  isConfigured: isReportBlobConfigured,
  async putReport(key, content, contentType) {
    if (!isReportBlobConfigured()) {
      throw AppError.serviceUnavailable('Private report storage is not configured');
    }
    await put(key, content, {
      access: 'private',
      contentType,
      addRandomSuffix: false,
      allowOverwrite: true,
    });
    return { bytes: content.length };
  },
  async presignDownload(key, expiresInSeconds = REPORT_SIGNED_URL_SECONDS) {
    if (!isReportBlobConfigured()) {
      throw AppError.serviceUnavailable('Private report storage is not configured');
    }
    const ttl = Math.min(Math.max(1, Math.floor(expiresInSeconds)), MAX_SIGNED_URL_SECONDS);
    const validUntil = Date.now() + ttl * 1000;
    const signedToken = await issueSignedToken({
      pathname: key,
      operations: ['get'],
      validUntil,
    });
    const { presignedUrl } = await presignUrl(signedToken, {
      access: 'private',
      operation: 'get',
      pathname: key,
      validUntil,
    });
    return { downloadUrl: presignedUrl, expiresInSeconds: ttl };
  },
};

const providerAdapter: ReportStorageAdapter = {
  isConfigured: () => getReportStorageProvider() !== null,
  async putReport(key, content, contentType) {
    const provider = getReportStorageProvider();
    if (provider === 'vercel_blob') return blobAdapter.putReport(key, content, contentType);
    if (provider === 's3') return s3Adapter.putReport(key, content, contentType);
    throw AppError.serviceUnavailable(
      'Private report storage is not configured. Add Vercel Blob storage or S3 credentials to the HRMS environment.',
    );
  },
  async presignDownload(key, expiresInSeconds = REPORT_SIGNED_URL_SECONDS) {
    const provider = getReportStorageProvider();
    if (provider === 'vercel_blob') return blobAdapter.presignDownload(key, expiresInSeconds);
    if (provider === 's3') return s3Adapter.presignDownload(key, expiresInSeconds);
    throw AppError.serviceUnavailable(
      'Private report storage is not configured. Add Vercel Blob storage or S3 credentials to the HRMS environment.',
    );
  },
};

let adapter: ReportStorageAdapter = providerAdapter;

/** Test-only adapter injection; production always uses private S3 or private Vercel Blob storage. */
export function setReportStorageAdapter(next: ReportStorageAdapter | null): void {
  if (isProd) throw AppError.forbidden('Storage adapter is fixed in production');
  adapter = next ?? providerAdapter;
}

export function reportStorage(): ReportStorageAdapter {
  return adapter;
}

export function buildReportKey(exportId: string, kind: string, format: ReportFormat = 'CSV'): string {
  const safeId = exportId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeKind = kind.replace(/[^a-z0-9-]/gi, '').toLowerCase();
  if (!safeId || !safeKind) throw AppError.badRequest('Invalid report key');
  const extension = REPORT_FORMAT_META[format]?.extension;
  if (!extension) throw AppError.badRequest('Invalid report format');
  return `reports/${safeId}/${safeKind}.${extension}`;
}
