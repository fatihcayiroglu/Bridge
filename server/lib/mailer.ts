// server/lib/mailer.ts — Nodemailer e-posta gönderici
// SMTP veya Resend/Sendgrid API destekler
// E-posta yoksa konsola basar (development modu)

import nodemailer from 'nodemailer';
import type { SendMailOptions } from 'nodemailer';
import logger from './logger';
import { envSafeInt } from './envNumbers';
import { mailWords, type MailKind } from './mailTexts';

/**
 * Bu modülün gerçekten kullandığı YÜZEY.
 *
 * Eskiden `Pick<Transporter, 'sendMail'>` yazılıydı. Nodemailer 10 ile
 * `sendMail` AŞIRI YÜKLENMİŞ bir imzaya sahip (promise + callback), ve
 * geliştirme/test taşıyıcısı yalnızca promise biçimini uygular; bu yüzden
 * kütüphane tipini ödünç almak yanlış bir sözleşme ilan ediyordu.
 * Uygulama tek bir çağrı biçimi kullanır: `await sendMail(options)`.
 */
interface MailSender {
  sendMail(options: SendMailOptions): Promise<{ messageId?: string }>;
}

let _transporter: MailSender | null = null;

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getTransporter(): MailSender {
  if (_transporter) return _transporter;

  if (process.env.SMTP_HOST) {
    _transporter = nodemailer.createTransport({
      host:   process.env.SMTP_HOST,
      port: envSafeInt('SMTP_PORT', 587, { min: 1, max: 65_535 }),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  } else {
    // A production instance must never pretend that a verification/reset
    // message was sent when no SMTP authority exists. In development/test we
    // keep a non-network transport, but deliberately do not log message bodies
    // because they contain single-use verification/reset credentials.
    if (process.env.NODE_ENV === 'production') {
      throw new Error('SMTP_HOST is required for production email delivery');
    }
    _transporter = {
      sendMail: async (opts: SendMailOptions) => {
        logger.info({ to: opts.to, subject: opts.subject, event: 'mailer.dev.sent' }, '📧 [DEV MAIL]');
        return { messageId: 'dev-' + Date.now() };
      }
    };
  }
  return _transporter;
}

const FROM = process.env.SMTP_FROM || '"Bridge" <noreply@bridge.local>';
const BASE = process.env.INSTANCE_URL || 'http://localhost:3001';

/** One look for every mail: the mark, what happened, one button, what else to know. Nothing is loaded from anywhere. */
async function send(kind: MailKind, to: string, username: string, url: string, locale: unknown, facts: Array<[string, string]> = []): Promise<void> {
  const words = mailWords(locale);
  const [subject, body, button, note] = words.mails[kind];
  const hello = escapeHtml(words.hello).replace('{name}', () => `<strong>${escapeHtml(username)}</strong>`);
  const rows = facts.map(([name, value]) => `<tr><td style="padding:6px 12px 6px 0;color:#5b6470;">${escapeHtml(name)}</td><td style="padding:6px 0;">${escapeHtml(value)}</td></tr>`).join('');
  await getTransporter().sendMail({
    from: FROM,
    to,
    subject: `Bridge — ${subject}`,
    text: [words.hello.replace('{name}', () => username), body, ...facts.map(([name, value]) => `${name}: ${value}`), `${button}: ${url}`, note].join('\n\n'),
    html: `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1b1f24;line-height:1.5;">
      <p style="font-size:20px;font-weight:700;margin:0 0 20px;">Bridge</p>
      <p>${hello}</p>
      <p>${escapeHtml(body)}</p>
      ${rows ? `<table style="border-collapse:collapse;font-size:14px;margin:12px 0;">${rows}</table>` : ''}
      <p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="display:inline-block;background:#0b6bcb;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600;">${escapeHtml(button)}</a></p>
      <p style="color:#5b6470;font-size:13px;">${escapeHtml(note)}</p>
    </div>`,
  });
}

const sendVerificationEmail = (email: string, token: string, username: string, locale?: unknown): Promise<void> =>
  send('verify', email, username, `${BASE}/api/email/verify?token=${encodeURIComponent(token)}`, locale);

const sendPasswordResetEmail = (email: string, token: string, username: string, locale?: unknown): Promise<void> =>
  send('reset', email, username, `${BASE}/reset-password?token=${encodeURIComponent(token)}`, locale);

/** Something happened to an account that its owner should know, whoever did it. */
const sendSecurityNotice = (kind: Exclude<MailKind, 'verify' | 'reset' | 'device'>, email: string, username: string, locale?: unknown): Promise<void> =>
  send(kind, email, username, `${BASE}/`, locale);

async function sendSuspiciousLoginAlert({ to, username, ip, userAgent, time, locale }: {
  to: string;
  username: string;
  ip: string;
  userAgent: string;
  time: string;
  locale?: unknown;
}): Promise<void> {
  const words = mailWords(locale);
  await send('device', to, username, `${BASE}/`, locale, [[words.time, time], [words.ip, ip], [words.device, userAgent]]);
}

export { sendVerificationEmail, sendPasswordResetEmail, sendSecurityNotice, sendSuspiciousLoginAlert };
