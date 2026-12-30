// server/routes/email.ts — E-posta doğrulama & şifre sıfırlama
import express from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
const router     = express.Router();
import * as bcrypt from '../lib/passwordHash';
import { Notifications, Users } from '../db/repositories';
import { authMiddleware, revokeAllRefreshTokens, _invalidateTokenCache } from '../middleware/auth';
import { sendSecurityNotice } from '../lib/mailer';
import { beginReset, beginVerification, holderOf, isVerified, kept, later, PAUSE_SEC, RESET, tidyEmail, VERIFY, waitingEmail } from '../lib/accountEmail';
import { noteActivity } from '../lib/accountSessions';
import { isLeaked, LEAKED_TEXT } from '../lib/leakedPassword';
import { passwordProblem, PASSWORD_PROBLEM_TEXT } from '../lib/passwordPolicy';
import type { Response } from 'express';
import { limits } from '../middleware/rateLimit';
import logger from '../lib/logger';
import { disconnectLiveUserSessions } from '../lib/sessionRevocation';
import { isPersistedEpochExpired } from '../lib/persistedEpoch';
import { requireStepUp } from '../lib/stepUp';
import * as captcha from '../lib/captcha';
import { sendWait } from '../lib/sendWait';

const oneAMinute = (res: Response) =>
  sendWait(res, PAUSE_SEC, { error: 'A link was sent a moment ago', code: 'MAIL_PAUSE' });

/**
 * @openapi
 * /email/add:
 *   post:
 *     summary: E-posta adresi ekle veya değiştir
 *     tags: [Email]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email, maxLength: 254 }
 *     responses:
 *       200:
 *         description: Doğrulama e-postası gönderildi
 *       400:
 *         description: Geçersiz e-posta
 *       403:
 *         description: 'STEP_UP_REQUIRED — a fresh account-security proof is needed (X-Bridge-Step-Up)'
 */
// POST /api/email/add — Kullanıcı e-posta ekler/değiştirir
// P7 B2: the recovery address controls password reset, so changing it needs a
// fresh `account-security` step-up proof (a stolen session alone is not enough).
router.post('/add', authMiddleware, limits.email(), requireStepUp('email.change'), async (req, res) => {
  const _u = castAuthed(req).user;
  const email = tidyEmail((req.body as Record<string, unknown> | null | undefined)?.email);
  if (!email) return res.status(400).json({ error: 'Provide a valid email address' });
  const user = await Users.findById(_u.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.email === email && isVerified(user.emailVerified)) {
    await Users.update(user._id, { emailPending: null });
    return res.json({ ok: true, verified: true });
  }
  if (!await beginVerification(user, email)) return oneAMinute(res);
  res.json({ ok: true, message: 'Verification email has been sent' });
});

/**
 * @openapi
 * /email/verify:
 *   get:
 *     summary: E-posta doğrulama linkini işle
 *     tags: [Email]
 *     parameters:
 *       - { name: token, in: query, required: true, schema: { type: string } }
 *     responses:
 *       302:
 *         description: E-posta doğrulandı — uygulamaya yönlendirir (/?email=verified)
 *       400:
 *         description: Geçersiz veya süresi dolmuş token
 */
// GET /api/email/verify?token=... — E-posta doğrulama linki
router.get('/verify', async (req, res) => {
  // A person comes here from a mail: they get back to the app, which says in their language what happened.
  const refuse = (error: string) => req.headers.accept?.includes('text/html')
    ? res.redirect(302, '/?email=expired')
    : res.status(400).send(error);
  const token = req.query.token;
  if (typeof token !== 'string' || token.length < 1 || token.length > 256) return refuse('Missing or invalid token');
  if (!token.startsWith(VERIFY)) return refuse('Invalid or expired link');

  const user = await Users.findByEmailToken(kept(token));
  const email = user && waitingEmail(user);
  if (!user || !email) return refuse('Invalid or expired link');
  try {
    if (isPersistedEpochExpired(user.emailTokenExp)) return refuse('Link expired. Request a new one.');
  } catch {
    return refuse('Invalid or expired link');
  }
  const before = isVerified(user.emailVerified) && user.email && user.email !== email ? user.email : null;
  if (!await Users.confirmEmail(user._id, email, kept(token))) return refuse('Invalid or expired link');
  await noteActivity(user._id, 'recovery_email_changed');
  if (before) later('email.changed_notice_failed', () => sendSecurityNotice('address_changed', before, user.username, user.locale));
  res.redirect(302, '/?email=verified');
});

/**
 * @openapi
 * /email/resend:
 *   post:
 *     summary: Doğrulama e-postasını yeniden gönder
 *     tags: [Email]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: E-posta gönderildi
 *       400:
 *         description: E-posta yok veya zaten doğrulanmış
 */
// POST /api/email/resend — Doğrulama e-postasını yeniden gönder
// Signed in, or with the ticket a sign-in gave out that is refused until the address is verified.
router.post('/resend', limits.email(), async (req, res, next) => {
  const ticket = (req.body as Record<string, unknown> | null | undefined)?.resendToken;
  if (ticket === undefined) return next();
  const holder = await holderOf(ticket);
  const user = holder ? await Users.findById(holder) : null;
  const email = user && waitingEmail(user);
  if (user && email && !await beginVerification(user, email)) return oneAMinute(res);
  res.json({ ok: true });
}, authMiddleware, async (req, res) => {
  const _u = castAuthed(req).user;
  const user = await Users.findById(_u.id);
  const email = user && waitingEmail(user);
  if (!user || !email) return res.status(400).json({ error: 'No email is waiting to be verified' });
  if (!await beginVerification(user, email)) return oneAMinute(res);
  res.json({ ok: true });
});

/**
 * @openapi
 * /email/forgot:
 *   post:
 *     summary: Şifre sıfırlama e-postası gönder
 *     tags: [Email]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email, maxLength: 254 }
 *     responses:
 *       200:
 *         description: İstek alındı (enumeration önleme)
 */
// POST /api/email/forgot — Şifre sıfırlama talebi
router.post('/forgot', limits.email(), (req, res) => {
  // The same answer, as quickly, whatever was sent and whoever has the address.
  const email = tidyEmail((req.body as Record<string, unknown> | null | undefined)?.email);
  if (email) beginReset(email);
  res.json({ ok: true, message: 'If the address exists, a reset email has been sent' });
});

/**
 * @openapi
 * /email/reset-password:
 *   post:
 *     summary: Token ile şifreyi sıfırla
 *     tags: [Email]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, newPassword]
 *             properties:
 *               token:       { type: string, minLength: 1, maxLength: 256 }
 *               newPassword: { type: string, minLength: 8, maxLength: 128 }
 *     responses:
 *       200:
 *         description: Şifre güncellendi
 *       400:
 *         description: Geçersiz token veya kısa şifre
 */
// POST /api/email/reset-password — Token ile yeni şifre
router.post('/reset-password', limits.passwordReset(), async (req, res) => {
  const { token, newPassword } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof token !== 'string' || token.length < 1 || token.length > 256
      || typeof newPassword !== 'string')
    return res.status(400).json({ error: 'token and newPassword are required' });
  // What is wrong with the password can be put right with the same link.
  const problem = passwordProblem(newPassword);
  if (problem) return res.status(400).json({ error: PASSWORD_PROBLEM_TEXT[problem], code: problem });
  const refuse = () => res.status(400).json({ error: 'Invalid or expired link', code: 'LINK_INVALID' });
  if (!token.startsWith(RESET)) return refuse();

  const user = await Users.findByEmailToken(kept(token));
  if (!user?.email || !isVerified(user.emailVerified)) return refuse();
  try {
    if (isPersistedEpochExpired(user.emailTokenExp)) return refuse();
  } catch {
    return refuse();
  }
  const isName = passwordProblem(newPassword, user.username);
  if (isName) return res.status(400).json({ error: PASSWORD_PROBLEM_TEXT[isName], code: isName });
  if (await isLeaked(newPassword)) return res.status(400).json({ error: LEAKED_TEXT, code: 'PASSWORD_LEAKED' });

  // Second factor and passkeys stay as they are: a mailbox alone does not open an account that has them.
  if (!await Users.resetPasswordByLink(user._id, await bcrypt.hash(newPassword, 12), kept(token))) return refuse();
  await revokeAllRefreshTokens(user._id);
  _invalidateTokenCache(user._id);
  await disconnectLiveUserSessions(user._id, 'password_reset');
  await noteActivity(user._id, 'password_changed');
  // They have just shown that the mailbox is theirs, and may sign in here although somebody else guesses at the name.
  await captcha.vouchForDevice(req, user._id).catch(() => undefined);
  try {
    await Notifications.removeAllPushTargetsForUser(user._id);
  } catch (err) {
    logger.error({ err, userId: user._id, event: 'auth.push_targets.revoke_failed' }, 'Push targets could not be revoked with the sessions');
  }
  const { email, username, locale } = user;
  later('auth.password_changed_notice_failed', () => sendSecurityNotice('password_changed', email, username, locale));
  res.json({ ok: true, message: 'Password updated. You can sign in now.' });
});

export default router;

// CommonJS compatibility for legacy Jest/supertest suites.
module.exports = router;
module.exports.default = router;
