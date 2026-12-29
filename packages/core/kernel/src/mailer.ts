/**
 * `Mailer` — the core's interface for sending email (ADR 0016 §8, D6): sign-in codes, invites, join answers.
 *
 *   SmtpMailer  every real server: KOLES_SMTP_HOST, _PORT, _USER, _PASS, _FROM, _SECURE
 *   NoMailer    a server without KOLES_SMTP_* (ADR 0026): nothing can be sent
 *   DevMailer   KOLES_DEV=1 only: every letter — codes included — goes to the console and to an in-memory mailbox that
 *               `GET /v1/dev/mail?to=` reads
 */
import nodemailer, { type Transporter } from 'nodemailer';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export interface SentMail extends Mail {
  at: string;
}

/** Console + in-memory mailbox. Keeps the last `limit` letters per address. */
export class DevMailer implements Mailer {
  private readonly boxes = new Map<string, SentMail[]>();

  private readonly opts: { log?: boolean; limit?: number };
  constructor(opts: { log?: boolean; limit?: number } = {}) {
    this.opts = opts;
  }

  send(mail: Mail): Promise<void> {
    const to = mail.to.trim().toLowerCase();
    const box = this.boxes.get(to) ?? [];
    box.push({ ...mail, to, at: new Date().toISOString() });
    this.boxes.set(to, box.slice(-(this.opts.limit ?? 20)));
    if (this.opts.log !== false) console.log(`[mail] to ${to} · ${mail.subject}\n${mail.text.replace(/^/gm, '  | ')}`);
    return Promise.resolve();
  }

  /** Newest first. */
  inbox(to: string): SentMail[] {
    return [...(this.boxes.get(to.trim().toLowerCase()) ?? [])].toReversed();
  }
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** TLS from the first byte (port 465). Otherwise the connection is upgraded with STARTTLS when the server offers it. */
  secure: boolean;
  from: string;
  auth: { user: string; pass: string } | null;
}

/** KOLES_SMTP_* → the SMTP settings; null when none is set, an error when they are half-set. */
export function smtpFromEnv(env: Record<string, string | undefined> = process.env): SmtpConfig | null {
  const v = (name: string) => env[`KOLES_SMTP_${name}`]?.trim() || undefined;
  const host = v('HOST');
  // the trial mailbox of docker-compose.yml takes any sender, and quick starts from before v0.4.0 do not name one. A real mail
  // server never gets an address that is not the operator's
  const from = v('FROM') ?? (host === 'mailpit' ? 'Koles <koles@example.com>' : undefined);
  const user = v('USER');
  const pass = env.KOLES_SMTP_PASS || undefined; // as it is: a password may end with a space
  if (!host && !from && !user && !pass) return null;
  if (!host) throw new Error('KOLES_SMTP_HOST is required to send email');
  if (!from) throw new Error('KOLES_SMTP_FROM is required to send email, e.g. "Koles <koles@example.com>"');
  if (!user !== !pass) throw new Error('KOLES_SMTP_USER and KOLES_SMTP_PASS go together');
  const flag = v('SECURE')?.toLowerCase();
  if (flag && !['1', '0', 'true', 'false'].includes(flag)) throw new Error('KOLES_SMTP_SECURE must be 1 (TLS from the start) or 0 (STARTTLS)');
  const secure = flag ? flag === '1' || flag === 'true' : v('PORT') === '465';
  const port = Number(v('PORT') ?? (secure ? 465 : 587));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`KOLES_SMTP_PORT must be a port number, got ${JSON.stringify(v('PORT'))}`);
  return { host, port, secure, from, auth: user && pass ? { user, pass } : null };
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;

  private readonly config: SmtpConfig;
  constructor(config: SmtpConfig) {
    this.config = config;
    this.transport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      // A password never travels in the clear: without STARTTLS the letter is not sent.
      requireTLS: !config.secure && !!config.auth,
      auth: config.auth ?? undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }

  async send(mail: Mail): Promise<void> {
    await this.transport.sendMail({ from: this.config.from, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
  }

  /** Connects and signs in without sending; throws what the server answered. */
  async verify(): Promise<void> {
    await this.transport.verify();
  }

  close() {
    this.transport.close();
  }
}

/** A server without a mail server: whoever sends a letter is told so, plainly. */
export class NoMailer implements Mailer {
  send(): Promise<void> {
    return Promise.reject(new Error('this server has no mail server: set KOLES_SMTP_HOST and KOLES_SMTP_FROM'));
  }
}

/** Text for the html part of a letter: names come from people. */
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
