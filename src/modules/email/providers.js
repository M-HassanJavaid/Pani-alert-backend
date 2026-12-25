import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { env, isProduction, isServerless } from '../../config/env.js';
import { logger } from '../../lib/logger.js';

/**
 * @typedef {object} EmailProvider
 * @property {(to: string, email: { subject: string, text: string, html: string, headers: object }, meta: { id: string, purpose: string }) => Promise<{ providerId: string }>} send
 *   Resolves once the mail server accepts the message. Rejects when it should be retried, or with
 *   `permanent: true` when the address can never work.
 */

/** Development and test: prints the message instead of sending it. */
export class ConsoleEmailProvider {
  async send(to, { subject, text }, meta) {
    logger.info({ to, purpose: meta.purpose }, `EMAIL: ${subject}\n${text}`);
    return { providerId: `console-${randomUUID()}` };
  }
}

/** Names reserved for examples and tests, which can never receive mail (RFC 2606). */
const RESERVED = /(@|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/;

/** Sends through any SMTP account with Nodemailer. */
export class SmtpEmailProvider {
  constructor({ host, port, user, pass, from, requireTLS = isProduction }) {
    this.from = from;
    this.preview = new ConsoleEmailProvider();
    this.transport = nodemailer.createTransport({
      // A kept connection goes stale while a serverless function is paused.
      pool: !isServerless,
      host,
      port,
      // Port 465 is encrypted from the start; the others switch with STARTTLS.
      secure: port === 465,
      requireTLS: port !== 465 && requireTLS,
      auth: user ? { user, pass } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }

  async send(to, email, meta) {
    // Demo accounts use example.com. Sending there would only bounce and hurt the account.
    if (RESERVED.test(to)) return this.preview.send(to, email, meta);
    try {
      const { messageId } = await this.transport.sendMail({
        ...email,
        from: this.from,
        to,
        // The same id on every retry, so a mail server can spot a repeat.
        messageId: `<${meta.id}@${this.from.split('@').pop().replace(/>$/, '')}>`,
      });
      return { providerId: messageId };
    } catch (err) {
      if (err.code === 'EENVELOPE' && err.responseCode >= 500) err.permanent = true;
      throw err;
    }
  }

  close() {
    this.transport.close();
  }
}

export const createProvider = () =>
  env.EMAIL_PROVIDER === 'smtp'
    ? new SmtpEmailProvider({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        user: env.EMAIL_NAME,
        pass: env.EMAIL_PASSWORD,
        from: env.EMAIL_FROM ?? `Paani Alert <${env.EMAIL_NAME}>`,
      })
    : new ConsoleEmailProvider();
