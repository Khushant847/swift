import pino from 'pino';

/** Structured logs with mandatory redaction of credentials, tokens and PII. */
export const logger = pino({
  level: process.env.NODE_ENV === 'test' ? 'silent' : process.env.LOG_LEVEL || 'info',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.password',
      '*.currentPassword',
      '*.newPassword',
      '*.passwordHash',
      '*.token',
      '*.secret',
      '*.mfaSecretEnc',
      '*.csrfToken',
      '*.fieldEncryptionKey',
    ],
    censor: '[REDACTED]',
  },
});
