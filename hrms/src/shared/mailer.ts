import net from 'node:net';
import tls from 'node:tls';
import { env, isProd } from './config.js';
import { logger } from './logger.js';
import { AppError } from './errors.js';

/** Minimal dependency-free SMTP transport (STARTTLS or implicit TLS) for Phase 8. */
export function isEmailConfigured(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

function sanitizeHeader(value: string): string {
  // Prevent CRLF header injection; keep printable ASCII/Unicode text only.
  const cleaned = value.replace(/[\r\n\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  if (!cleaned || cleaned.length > 300) throw AppError.badRequest('Invalid mail header');
  return cleaned;
}

interface SmtpSession {
  socket: net.Socket | tls.TLSSocket;
  readResponse(): Promise<{ code: number; lines: string[] }>;
  send(command: string): Promise<{ code: number; lines: string[] }>;
  upgradeToTls(): Promise<SmtpSession>;
  close(): void;
  detach(): void;
}

function createSession(socket: net.Socket | tls.TLSSocket): SmtpSession {
  let buffer = '';
  let pending: { resolve: (r: { code: number; lines: string[] }) => void; reject: (e: Error) => void } | null = null;
  let lines: string[] = [];
  let closed = false;
  const timer = setTimeout(() => fail(new Error('SMTP timeout')), 10_000);

  function fail(err: Error) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const p = pending;
    pending = null;
    socket.destroy();
    p?.reject(err);
  }

  function onData(chunk: Buffer) {
    buffer += chunk.toString('utf8');
    if (buffer.length > 64 * 1024) return fail(new Error('SMTP response too large'));
    let idx: number;
    while ((idx = buffer.indexOf('\r\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      lines.push(line);
      if (line.length >= 4 && line[3] === ' ') {
        const p = pending;
        pending = null;
        const code = Number(line.slice(0, 3));
        const collected = lines;
        lines = [];
        p?.resolve({ code, lines: collected });
      }
    }
  }

  socket.on('data', onData);
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('SMTP connection closed')));

  return {
    socket,
    readResponse() {
      if (closed || pending) return Promise.reject(new Error('SMTP session busy or closed'));
      return new Promise((resolve, reject) => { pending = { resolve, reject }; });
    },
    send(command) {
      if (closed || pending) return Promise.reject(new Error('SMTP session busy or closed'));
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        socket.write(`${command}\r\n`, 'utf8', (err) => { if (err) fail(err); });
      });
    },
    async upgradeToTls() {
      this.detach();
      const secure = tls.connect({ socket, servername: env.SMTP_HOST, rejectUnauthorized: true });
      await new Promise<void>((resolve, reject) => {
        secure.once('secureConnect', resolve);
        secure.once('error', reject);
      });
      return createSession(secure);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      socket.destroy();
    },
    detach() {
      closed = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', fail);
      socket.off('close', fail);
    },
  };
}

function wrapBase64(input: string): string {
  const encoded = Buffer.from(input, 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

/**
 * Send a plain-text transactional email when SMTP is configured.
 * Throws on transport failure; callers record the failure without rolling back business writes.
 */
export async function sendTransactionalMail(input: {
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  if (!isProd) {
    logger.info({ subject: sanitizeHeader(input.subject) }, 'Dev mail (not sent)');
    return;
  }
  if (!isEmailConfigured()) {
    throw AppError.serviceUnavailable('Email delivery not configured');
  }

  const host = env.SMTP_HOST;
  const port = env.SMTP_PORT;
  const implicitTls = port === 465;
  let session = createSession(
    implicitTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port }),
  );
  try {
    const greeting = await session.readResponse();
    if (greeting.code !== 220) throw new Error('SMTP greeting rejected');
    let ehlo = await session.send('EHLO swift-workforce');
    if (ehlo.code !== 250) throw new Error('SMTP EHLO rejected');
    const capabilities = ehlo.lines.join('\n').toUpperCase();
    if (!implicitTls && capabilities.includes('STARTTLS')) {
      const startTls = await session.send('STARTTLS');
      if (startTls.code !== 220) throw new Error('SMTP STARTTLS rejected');
      session = await session.upgradeToTls();
      ehlo = await session.send('EHLO swift-workforce');
      if (ehlo.code !== 250) throw new Error('SMTP EHLO after TLS rejected');
    } else if (!implicitTls) {
      throw new Error('SMTP transport requires STARTTLS');
    }

    const auth = (await session.send('AUTH PLAIN ' + Buffer.from(`\0${env.SMTP_USER}\0${env.SMTP_PASS}`, 'utf8').toString('base64')));
    if (auth.code !== 235) throw new Error('SMTP authentication rejected');

    const from = sanitizeHeader(env.MAIL_FROM.split('<').pop()?.replace(/>$/, '') || 'no-reply@swiftinstruments.co.in');
    const to = sanitizeHeader(input.to);
    const subject = sanitizeHeader(input.subject);
    if ((await session.send(`MAIL FROM:<${from}>`)).code !== 250) throw new Error('SMTP MAIL FROM rejected');
    if ((await session.send(`RCPT TO:<${to}>`)).code !== 250) throw new Error('SMTP RCPT TO rejected');
    if ((await session.send('DATA')).code !== 354) throw new Error('SMTP DATA rejected');

    const message = [
      `From: ${sanitizeHeader(env.MAIL_FROM)}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(input.text),
      '.',
    ].join('\r\n');
    // Dot-stuffing is unnecessary for base64 body, but guard header lines defensively.
    if ((await session.send(message)).code !== 250) throw new Error('SMTP message rejected');
    await session.send('QUIT').catch(() => undefined);
  } finally {
    session.close();
  }
}
