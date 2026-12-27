import { randomUUID } from 'node:crypto';
import { S3Client, HeadObjectCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from './config.js';
import { AppError } from './errors.js';

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
const ALLOWED_MIME = new Map<string, string>([
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
]);

let client: S3Client | null = null;

export function isS3Configured(): boolean {
  return Boolean(env.S3_BUCKET && env.S3_ENDPOINT && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY);
}

function s3(): S3Client {
  if (!isS3Configured()) throw AppError.serviceUnavailable('Private document storage is not configured');
  if (!client) {
    client = new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    });
  }
  return client;
}

export function buildDocumentKey(employeeId: string, mimeType: string): string {
  const ext = ALLOWED_MIME.get(mimeType);
  if (!ext) throw AppError.badRequest('Unsupported document type');
  // employeeId is a Prisma cuid; sanitize defensively before using in an S3 key.
  const safeId = employeeId.replace(/[^A-Za-z0-9_-]/g, '');
  return ` employees/${safeId}/${randomUUID()}.${ext}`.trimStart();
}

export async function presignDocumentUpload(s3Key: string, mimeType: string) {
  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: s3Key,
    ContentType: mimeType,
    ContentLength: MAX_DOCUMENT_BYTES,
    ServerSideEncryption: 'AES256',
  });
  const uploadUrl = await getSignedUrl(s3(), command, { expiresIn: 120 });
  return { uploadUrl, expiresInSeconds: 120 };
}

export async function presignDocumentDownload(s3Key: string) {
  const command = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: s3Key });
  const downloadUrl = await getSignedUrl(s3(), command, { expiresIn: 300 });
  return { downloadUrl, expiresInSeconds: 300 };
}

/** Confirm the client actually uploaded an object of expected size before recording metadata. */
export async function verifyUploadedDocument(s3Key: string, expectedBytes: number): Promise<void> {
  if (!s3Key.startsWith('employees/') || s3Key.includes('..')) throw AppError.badRequest('Invalid document key');
  const head = await s3().send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: s3Key }));
  const actual = head.ContentLength ?? 0;
  if (actual <= 0 || actual > MAX_DOCUMENT_BYTES || actual !== expectedBytes) {
    throw AppError.badRequest('Uploaded document size does not match');
  }
}

const MAX_REPORT_BYTES = 5 * 1024 * 1024; // 5 MiB CSV cap for 100-employee exports
export const MAX_SIGNED_URL_SECONDS = 300; // ≤5 min signed URLs

function assertPrivateKey(s3Key: string): void {
  if (
    (!s3Key.startsWith('reports/') && !s3Key.startsWith('employees/')) ||
    s3Key.includes('..') || s3Key.includes('\\')
  ) {
    throw AppError.badRequest('Invalid private object key');
  }
}

/** Worker-side private upload for generated report exports (never public-read). */
export async function putPrivateObject(
  s3Key: string,
  body: Buffer,
  contentType: string,
): Promise<{ bytes: number }> {
  assertPrivateKey(s3Key);
  if (body.length === 0 || body.length > MAX_REPORT_BYTES) {
    throw AppError.badRequest('Report size out of bounds');
  }
  await s3().send(new PutObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: s3Key,
    Body: body,
    ContentType: contentType,
    ContentLength: body.length,
    ContentDisposition: 'attachment; filename="report.csv"',
    ServerSideEncryption: 'AES256',
  }));
  return { bytes: body.length };
}

/** Short-lived private download URL; expiresIn is clamped to ≤300s. */
export async function presignPrivateDownload(
  s3Key: string,
  expiresInSeconds = MAX_SIGNED_URL_SECONDS,
): Promise<{ downloadUrl: string; expiresInSeconds: number }> {
  assertPrivateKey(s3Key);
  const ttl = Math.min(Math.max(1, Math.floor(expiresInSeconds)), MAX_SIGNED_URL_SECONDS);
  const command = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: s3Key });
  const downloadUrl = await getSignedUrl(s3(), command, { expiresIn: ttl });
  return { downloadUrl, expiresInSeconds: ttl };
}
