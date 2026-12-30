// server/routes/ai/translate.ts — Message translation route
/**
 * @openapi
 * /ai/translate:
 *   post:
 *     tags: [AI]
 *     summary: Metin çevir
 *     description: >
 *       LibreTranslate varsa önce onu dener; yoksa LLM ile çevirir.
 *       İkisi de yoksa 503 döner.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [text]
 *             properties:
 *               text:       { type: string, maxLength: 1000 }
 *               targetLang: { type: string, default: tr, example: en }
 *               sourceLang: { type: string, default: auto }
 *     responses:
 *       200:
 *         description: Çeviri tamamlandı
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 translated: { type: string }
 *                 provider:   { type: string }
 *                 targetLang: { type: string }
 *       400: { description: 'Geçersiz giriş' }
 *       429: { description: 'Rate limit aşıldı' }
 *       503: { description: 'Çeviri servisi yapılandırılmamış' }
 */

import express from 'express';
const router = express.Router();

import { authMiddleware } from '../../middleware/auth';
import { limits } from '../../middleware/rateLimit';
import { PROVIDER, safeProvider, aiFailureForClient } from '../../lib/aiProvider';
import { consentCovers, consentNeeded, sentText, type AiSend } from '../../lib/aiConsent';
import { aiFor } from '../../lib/aiForPerson';
import { serverAllowsAi, AI_DISABLED_FOR_SERVER, AI_DISABLED_FOR_SERVER_MESSAGE } from '../../lib/aiServerPolicy';
import { fetchT } from '../../lib/fetch';
import { safeCastAuthed as castAuthed } from '../../lib/authSafe';
import { Members } from '../../db/repositories';

const TRANSLATE_URL = process.env.LIBRETRANSLATE_URL;
const TRANSLATE_KEY = process.env.LIBRETRANSLATE_KEY || '';

const LANG_NAMES: Record<string, string> = {
  tr: 'Türkçe', en: 'İngilizce', de: 'Almanca', fr: 'Fransızca',
  es: 'İspanyolca', ar: 'Arapça', zh: 'Çince', ja: 'Japonca', ru: 'Rusça',
};

const NO_SERVICE = {
  error: 'Çeviri servisi yok',
  hint:  'GROQ_API_KEY veya LIBRETRANSLATE_URL ekle (.env)',
  free: {
    groq:           'groq.com (ücretsiz kayıt)',
    libretranslate: 'docker run -p 5000:5000 libretranslate/libretranslate',
  },
};

// POST /api/ai/translate
router.post('/', authMiddleware, limits.ai(), async (req, res) => {
  const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
  const text = body.text;
  const targetLang = body.targetLang ?? 'tr';
  const sourceLang = body.sourceLang ?? 'auto';
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'text gerekli' });
  if (text.length > 1000) return res.status(400).json({ error: 'Max 1000 karakter' });
  const languageCode = /^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$/;
  if (typeof targetLang !== 'string' || !languageCode.test(targetLang) ||
      typeof sourceLang !== 'string' || !languageCode.test(sourceLang)) {
    return res.status(400).json({ error: 'sourceLang/targetLang geçersiz' });
  }

  // P6: text from a server's channel carries that server's id. The requester
  // must be a member, and a server whose owner turned AI off has nothing
  // translated by a machine service. (Text sent WITHOUT a serverId cannot be
  // attributed by the server; clients send it for server content.)
  if (body.serverId !== undefined) {
    if (typeof body.serverId !== 'string' || !body.serverId.trim()) return res.status(400).json({ error: 'serverId geçersiz' });
    const sid = body.serverId.trim();
    if (!await Members.findOne(castAuthed(req).user.id, sid)) return res.status(403).json({ error: 'Üye değilsiniz' });
    if (!await serverAllowsAi(sid)) {
      return res.status(403).json({ error: AI_DISABLED_FOR_SERVER_MESSAGE, code: AI_DISABLED_FOR_SERVER });
    }
  }

  // D10-13-05/07: whichever service would translate, the person sees first what goes to it and says yes to that text.
  const ai = await aiFor(castAuthed(req).user.id);
  const service = TRANSLATE_URL ? 'libretranslate' : ai.enabled ? (ai.personal ? 'personal' : safeProvider(PROVIDER)) : null;
  if (service === null) return res.status(503).json(NO_SERVICE);
  const send: AiSend = {
    purpose: 'translation', provider: service,
    instruction: TRANSLATE_URL ? `libretranslate ${sourceLang} ${targetLang}` : 'Çeviri asistanı. Sadece çeviriyi ver.',
    parts: [{ label: 'text', text: TRANSLATE_URL ? text : `"${text}" → ${LANG_NAMES[targetLang] || targetLang}` }],
  };
  if (!consentCovers(body.consent, send)) return res.status(428).json(consentNeeded(send));

  // LibreTranslate (self-hosted, free)
  if (TRANSLATE_URL) {
    try {
      const r = await fetchT(`${TRANSLATE_URL}/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: text, source: sourceLang, target: targetLang, api_key: TRANSLATE_KEY }),
        timeoutMs: 10_000,
        skipSsrfCheck: true, // LIBRETRANSLATE_URL yönetici tarafından yapılandırılır (self-hosted)
      });
      const d = await r.json() as { translatedText?: string };
      if (r.ok && d.translatedText)
        return res.json({ translated: d.translatedText, provider: safeProvider('libretranslate'), targetLang });
    } catch { /* no answer from the service the person said yes to */ }
    // The person said yes to LibreTranslate, not to an AI provider: a failure there sends nothing elsewhere.
    return res.status(503).json({ error: 'Çeviri servisi şu an yanıt vermiyor' });
  }

  // D10-13-03: the person's own key answers when they keep one.
  if (ai.enabled) {
    try {
      const translated = await ai.call(send.instruction, sentText(send));
      return res.json({ translated, provider: ai.personal ? 'personal' : safeProvider(PROVIDER), targetLang });
    } catch (err) {
      // P5 AI-07: an outage is a 503 with a generic reason, not a 500.
      return res.status(503).json({ error: aiFailureForClient(err, 'ai.translate') });
    }
  }

  res.status(503).json(NO_SERVICE);
});

export default router;

// CommonJS compatibility for legacy Jest/supertest suites.
module.exports = router;
module.exports.default = router;
