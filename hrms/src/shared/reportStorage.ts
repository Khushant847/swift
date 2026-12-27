import { isProd } from './config.js';
import { AppError } from './errors.js';
import { MAX_SIGNED_URL_SECONDS, isS3Configured, presignPrivateDownload, putPrivateObject } from './s3.js';

export interface ReportStorageAdapter {
  isConfigured(): boolean;
  putReport(key: string, content: Buffer, contentType: string): Promise<{ bytes: number }>;
  presignDownload(key: string, expiresInSeconds?: number): Promise<{ downloadUrl: string; expiresInSeconds: number }>;
  getReport?(key: string): Promise<Buffer | null>;
}

export const REPORT_SIGNED_URL_SECONDS = MAX_SIGNED_URL_SECONDS; // 300s

const s3Adapter: ReportStorageAdapter = {
  isConfigured: isS3Configured,
  putReport: (key, content, contentType) => putPrivateObject(key, content, contentType),
  presignDownload: (key, expiresInSeconds = REPORT_SIGNED_URL_SECONDS) =>
    presignPrivateDownload(key, expiresInSeconds),
};

let adapter: ReportStorageAdapter = s3Adapter;

/** Test-only adapter injection; production always uses private S3. */
export function setReportStorageAdapter(next: ReportStorageAdapter | null): void {
  if (isProd) throw AppError.forbidden('Storage adapter is fixed in production');
  adapter = next ?? s3Adapter;
}

export function reportStorage(): ReportStorageAdapter {
  return adapter;
}

export function buildReportKey(exportId: string, kind: string): string {
  const safeId = exportId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeKind = kind.replace(/[^a-z0-9-]/gi, '').toLowerCase();
  if (!safeId || !safeKind) throw AppError.badRequest('Invalid report key');
  return `reports/${safeId}/${safeKind}.csv`;
}
