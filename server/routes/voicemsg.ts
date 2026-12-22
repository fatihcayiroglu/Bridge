/**
 * @openapi
 * tags:
 *   - name: VoiceMsg
 *     description: VoiceMsg API endpoints

 *
 * /voicemsg:
 *   post:
 *     tags: [Messages]
 *     summary: Sesli mesaj yükle ve transkripsiyon başlat
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file:      { type: string, format: binary, description: 'WebM/OGG ses dosyası' }
 *               channelId: { type: string }
 *               duration:  { type: integer, description: 'Saniye cinsinden süre' }
 *     responses:
 *       201:
 *         description: Sesli mesaj yüklendi
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url:          { type: string }
 *                 duration:     { type: integer }
 *                 transcriptId: { type: string }
 *       403: { $ref: '#/components/responses/Forbidden' }
 *
 * /voicemsg/{vmId}/transcript:
 *   get:
 *     tags: [Messages]
 *     summary: Sesli mesaj transkripsiyonunu getir
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: vmId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Transkripsiyon metni
 *       202:
 *         description: Transkripsiyon henüz hazır değil
 *       404: { $ref: '#/components/responses/NotFound' }
 */

// server/routes/voicemsg.ts — Voice Messages + AI Transcription
// Sprint 73: CDN entegrasyonu — getStorageAdapter() ile local/S3/R2/MinIO/B2 desteği
import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
const router = express.Router();
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { Channels, Dms, Members, Messages, Users, VoiceMessages } from '../db/repositories';
import { isMemberTimedOut, parseMemberTimeoutUntil } from '../lib/memberTimeout';
import { authMiddleware} from '../middleware/auth';
import logger from '../lib/logger';
import { limits } from '../middleware/rateLimit';
import { getPrivateStorageAdapter } from '../lib/storageAdapter';
import { PERMS, hasAllPermissions, resolvePermissions } from '../lib/permissions';

import { uploadRoot } from '../lib/runtimePaths';
import { parseNonNegativeSafeIntText } from '../lib/queryNumbers';
import { transcriptionTarget } from '../lib/aiProvider';
import { serverAllowsAi } from '../lib/aiServerPolicy';
import { channelLiveForMedia } from '../lib/channelContentAvailability';
import { decodeWaveform, encodeWaveform, parseWaveform } from '../lib/voiceWaveform';
import { publishPersistedMessage } from '../lib/channelActivity';
import { evaluateDmAccess } from '../lib/dmAccessPolicy';
import { claimNewDmConversation } from '../lib/abusePolicy';
import { checkDmSendRate } from '../socket/handlers/dm';
// ── AI TRANSKRİPSİYON ─────────────────────────────────────────
// P6 AI-09: the provider decision lives in lib/aiProvider (AI_PROVIDER governs
// it); the server's own setting is checked by the caller before this runs.
async function transcribeAudio(filePath: string): Promise<string | null> {
  const target = transcriptionTarget();
  if (!target) return null;

  const fileBuffer = fs.readFileSync(filePath);
  const fileName   = path.basename(filePath);

  // Node >=22 exposes the WHATWG FormData/Blob implementation used by native
  // fetch. Avoid the legacy `form-data` stream package and its extra runtime
  // dependency chain; undici sets the multipart boundary header itself.
  const form = new FormData();
  // The container decides the codec the provider must decode; webm/ogg/mp4 are all recorded by browsers.
  const ext = path.extname(fileName).toLowerCase();
  const type = ext === '.ogg' ? 'audio/ogg' : ext === '.m4a' ? 'audio/mp4' : 'audio/webm';
  form.append('file', new Blob([fileBuffer], { type }), fileName);
  form.append('model', target.model);
  form.append('response_format', 'text');

  try {
    const r = await fetch(target.url, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${target.key}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) {
      logger.warn({ status: r.status, event: 'transcription.api.http_error' }, '[Transcription] API hata');
      return null;
    }
    const text = (await r.text()).trim();
    return text || null;
  } catch (_err) { const err = _err as Error;
    logger.warn({ err, event: 'transcription.error' }, '[Transcription] Hata');
    return null;
  }
}

const UPLOAD_DIR = uploadRoot();
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const VOICE_MIME_EXT: Record<string, string> = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  // Safari (macOS/iOS) MediaRecorder produces AAC in MP4 and cannot record webm/ogg.
  'audio/mp4': '.m4a',
};

// Multipart alanlarını okuyabilmek için multer gerekir; ancak diskStorage
// kullanılırsa channel/server yetkisi doğrulanmadan önce saldırgan diske dosya
// yazdırabilir. Buffer bellekte (10 MB üst sınır) tutulur, fiziksel dosya ancak
// canonical channel authorization başarıyla geçtikten sonra oluşturulur.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (VOICE_MIME_EXT[file.mimetype]) cb(null, true);
    else cb(Object.assign(new Error('Voice message file type not allowed'), { status: 415 }));
  },
});

function safeUnlink(filePath: string): void {
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (err) {
    logger.warn({ err, filePath, event: 'voicemsg.local_cleanup_failed' }, 'Voice message yerel cleanup başarısız');
  }
}

async function cleanupUploadedObject(
  store: ReturnType<typeof getPrivateStorageAdapter>,
  result: { url: string; key: string | null; provider: string },
  localPath: string,
): Promise<void> {
  try {
    const key = result.key ?? store.keyFromUrl(result.url);
    if (key) await store.deleteFile(key);
  } catch (err) {
    logger.error({ err, url: result.url, event: 'voicemsg.storage_rollback_failed' }, 'Voice message storage rollback başarısız');
  }
  // Remote provider nesnesinden ayrı tuttuğumuz transkripsiyon kopyasıdır.
  if (result.provider !== 'local') safeUnlink(localPath);
}

router.post('/', authMiddleware, limits.upload(), upload.single('audio'), async (req, res) => {
  const _u = castAuthed(req).user;
  if (!req.file) return res.status(400).json({ error: 'No audio file' });
  const { channelId, serverId, duration } = req.body as Record<string, string>;
  if (!channelId || !serverId) return res.status(400).json({ error: 'channelId and serverId required' });

  // Client-supplied serverId/channelId yalnız locator'dır, authority değildir.
  // Kanalın gerçekten belirtilen sunucuya ait olduğu ve kullanıcının bu kanalda
  // voice-message gönderebildiği server-side resolver ile kanıtlanır.
  const channel = await Channels.findByIdAndServer(channelId, serverId);
  // Before any byte is written: an expired channel takes no new voice message (P7 D2).
  if (!channel || !await channelLiveForMedia(channelId, serverId)) return res.status(403).json({ error: 'Channel unavailable' });
  const perms = await resolvePermissions(_u.id, serverId, channelId);
  if (!hasAllPermissions(perms, PERMS.VIEW_CHANNELS, PERMS.SEND_MESSAGES, PERMS.ATTACH_FILES)) {
    return res.status(403).json({ error: 'Missing channel permissions' });
  }
  // A voice message is a channel message: a timed-out member is refused here
  // as on `file:send`, before any byte is written or stored.
  const membership = await Members.findOne(_u.id, serverId);
  if (!membership) return res.status(403).json({ error: 'Missing channel permissions' });
  if (isMemberTimedOut(membership.timeoutUntil)) {
    return res.status(403).json({ error: 'You are timed out', until: parseMemberTimeoutUntil(membership.timeoutUntil) });
  }

  const parsedDuration = parseNonNegativeSafeIntText(duration, 0);
  if (parsedDuration === null) return res.status(400).json({ error: 'duration must be a non-negative safe integer' });

  // Optional idempotency key (P8-07): a client retry after a lost response must not post a second
  // voice message. messages("userId", "ackId") is unique, so the key is scoped to this user and
  // checked only AFTER the channel permissions above (no existence leak to outsiders).
  const rawAck = (req.body as Record<string, unknown>).ackId;
  let ackId: string | null = null;
  if (rawAck !== undefined && rawAck !== '') {
    if (typeof rawAck !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(rawAck)) return res.status(400).json({ error: 'ackId invalid' });
    ackId = rawAck;
    const prior = await Messages.findByAckIdForUser(ackId, _u.id) as Record<string, unknown> | null;
    if (prior) {
      if (String(prior.channelId) !== channelId || prior.type !== 'voice_message') return res.status(409).json({ error: 'ackId already used' });
      const priorVm = await VoiceMessages.findOne({ channelId, url: String(prior.fileUrl ?? '') }) as Record<string, unknown> | null;
      const { ackId: _dupAck, ...priorPublic } = prior;
      return res.json({ ok: true, duplicate: true, msg: priorPublic, ...(priorVm?._id ? { vmId: priorVm._id } : {}) });
    }
  }

  // Optional waveform (P8-07): untrusted client input, validated before any byte is written.
  // Absent or blank means none; malformed is refused, never silently stored or dropped.
  const rawWaveform = (req.body as Record<string, unknown>).waveform;
  let waveform: string | null = null;
  if (typeof rawWaveform === 'string' ? rawWaveform.trim() !== '' : rawWaveform !== undefined) {
    const parsedWaveform = parseWaveform(rawWaveform);
    if (!parsedWaveform.ok) return res.status(400).json({ error: 'waveform invalid', reason: parsedWaveform.reason });
    waveform = encodeWaveform(parsedWaveform.bars);
  }

  const ext = VOICE_MIME_EXT[req.file.mimetype];
  if (!ext) return res.status(415).json({ error: 'Voice message file type not allowed' });
  const fileName = `vm_${Date.now()}_${uuidv4().slice(0, 8)}${ext}`;
  const filePath = path.join(UPLOAD_DIR, fileName);
  fs.writeFileSync(filePath, req.file.buffer);

  const store = getPrivateStorageAdapter();
  const displayName = _u.displayName || _u.username;
  let result: Awaited<ReturnType<typeof store.uploadFile>> | null = null;
  let vm: Awaited<ReturnType<typeof VoiceMessages.insert>> | null = null;
  try {
    // Local modda fiziksel dosya zaten server/uploads altındadır; remote modda
    // transkripsiyon bitene kadar yerel kopyayı koruruz.
    result = await store.uploadFile(filePath, `uploads/${fileName}`, {
      deleteLocal: false,
      contentType: req.file.mimetype,
    });
    // Voice messages are private channel attachments. Keep their persisted
    // reference on Bridge even when bytes live in S3/R2/MinIO/B2; uploadAuthz
    // re-checks current channel visibility before proxying remote bytes.
    const fileUrl = `/uploads/${fileName}`;

    vm = await VoiceMessages.insert({
      _id: uuidv4(), channelId, serverId,
      userId: _u.id,
      // `voice_messages."displayName"` is NOT NULL with no default and was never written here,
      // so this insert could only fail on real PostgreSQL — the unit-test store does not
      // enforce NOT NULL (Final21 Phase 16: every insert audited against the schema).
      displayName,
      url: fileUrl, duration: parsedDuration, waveform, createdAt: Date.now(),
    });
    if (!vm?._id) throw new Error('Voice message persistence failed');

    const msg = await Messages.create({
      _id: uuidv4(), channelId, serverId,
      userId: _u.id, username: _u.username,
      displayName, avatarColor: _u.avatarColor || '#2d9cdb',
      content: '', type: 'voice_message',
      fileUrl, fileName, fileType: req.file.mimetype,
      reactions: {}, createdAt: Date.now(),
      ...(ackId ? { ackId } : {}),
    });
    if (!msg?._id) throw new Error('Message persistence failed');
    // The message is durable. Publish it like every other creator (history cache + `channel:<id>` room);
    // a publish fault must not turn a stored voice message into a failed upload.
    // The idempotency key is the sender's business: it is not broadcast or echoed back.
    const publicMsg = { ...msg } as typeof msg & { ackId?: unknown };
    delete publicMsg.ackId;
    try { await publishPersistedMessage(req.app.get('io'), publicMsg); }
    catch (publishErr) { logger.warn({ err: publishErr, event: 'voicemsg.publish_failed' }, 'Voice message stored but not broadcast'); }

    res.json({ ok: true, msg: publicMsg, vmId: vm._id, ...(waveform ? { waveform } : {}) });

    const vmId = String(vm._id);
    const messageId = String(msg._id);
    const provider = result.provider;
    setImmediate(async () => {
      try {
        // P6: a server that turned AI off never has its members' audio sent out.
        const transcript = await serverAllowsAi(String(channel.serverId)) ? await transcribeAudio(filePath) : null;
        if (transcript) {
          await VoiceMessages.update({ _id: vmId }, { $set: { transcript } });
          await Messages.update(messageId, { transcript });
          const io = req.app.get('io'); if (io) {
            io.to(`channel:${channelId}`).emit('message:transcript', { messageId, transcript });
          }
        }
      } catch (_err) { const err = _err as Error;
        logger.warn({ err, event: 'transcription.background.error' }, '[Transcription] Arka plan hatası');
      } finally {
        // Remote provider'da bu kopya yalnız transkripsiyon içindi. Local
        // provider'da ise aynı dosya /uploads URL'sinin gerçek backing object'i.
        if (provider !== 'local') safeUnlink(filePath);
      }
    });
  } catch (err) {
    // İki tablo transaction paylaşmıyor. Voice row yazıldıktan sonra Message
    // insert'i başarısız olursa önce DB referansını geri al; DB rollback
    // başarısızsa fiziksel objeyi korumak fail-closed davranıştır.
    let safeToDeleteObject = true;
    if (vm?._id) {
      try { await VoiceMessages.remove({ _id: vm._id }); }
      catch (rollbackErr) {
        safeToDeleteObject = false;
        logger.error({ rollbackErr, vmId: vm._id, event: 'voicemsg.db_rollback_failed' }, 'Voice message DB rollback başarısız');
      }
    }
    if (result && safeToDeleteObject) await cleanupUploadedObject(store, result, filePath);
    else if (!result) safeUnlink(filePath);
    throw err;
  }
});

/**
 * P8-07 — voice note in a DIRECT conversation.
 *
 * A DM voice note is a dm_messages row (content '', fileUrl/fileType of the audio, plus
 * "voiceDuration"/"voiceWaveform" from migration 098). The same rules as a DM text apply, in the
 * same order as `dm:send` (socket/handlers/dm.ts): block/privacy policy, idempotency key,
 * the shared DM send budget, the new-conversation budget. Only then is any byte written.
 * Byte access is authorised per participant by middleware/uploadAuthz.ts through
 * dm_messages."fileUrl". DM audio is never sent to a transcription provider.
 */
router.post('/dm/:userId', authMiddleware, limits.upload(), upload.single('audio'), async (req, res) => {
  const me = castAuthed(req).user;
  if (!req.file) return res.status(400).json({ error: 'No audio file' });
  const toUserId = String(req.params.userId ?? '');
  if (!toUserId || toUserId === me.id) return res.status(400).json({ error: 'Invalid recipient' });

  const other = await Users.findById(toUserId);
  if (!other) return res.status(404).json({ error: 'User not available', code: 'USER_NOT_FOUND' });
  const access = await evaluateDmAccess(me.id, other as { _id: string; dmPrivacy?: unknown });
  if (!access.allowed) return res.status(403).json({ error: 'Direct messages to this user are not allowed', code: 'DM_POLICY_DENIED' });

  const parsedDuration = parseNonNegativeSafeIntText((req.body as Record<string, string>).duration, 0);
  if (parsedDuration === null || parsedDuration > 3600) return res.status(400).json({ error: 'duration must be 0..3600 seconds' });
  const rawWaveform = (req.body as Record<string, unknown>).waveform;
  let waveform: string | null = null;
  if (typeof rawWaveform === 'string' ? rawWaveform.trim() !== '' : rawWaveform !== undefined) {
    const parsedWaveform = parseWaveform(rawWaveform);
    if (!parsedWaveform.ok) return res.status(400).json({ error: 'waveform invalid', reason: parsedWaveform.reason });
    waveform = encodeWaveform(parsedWaveform.bars);
  }

  const dmId = Dms.buildDmId(me.id, toUserId);
  const rawNonce = (req.body as Record<string, unknown>).clientNonce;
  let clientNonce: string | null = null;
  if (rawNonce !== undefined && rawNonce !== '') {
    if (typeof rawNonce !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(rawNonce)) return res.status(400).json({ error: 'clientNonce invalid' });
    clientNonce = rawNonce;
    const existing = await Dms.findByClientNonce(me.id, clientNonce) as Record<string, unknown> | null;
    if (existing) {
      if (String(existing.dmId ?? '') !== dmId || !existing.fileUrl) return res.status(409).json({ error: 'clientNonce already used' });
      return res.json({ ok: true, duplicate: true, msg: existing });
    }
  }

  if (!await checkDmSendRate(me.id)) return res.status(429).json({ error: 'Too many direct messages', code: 'RATE_LIMITED' });
  if (!access.existingConversation) {
    const budget = await claimNewDmConversation(me.id);
    if (!budget.allowed) return res.status(429).json({ error: 'Too many new conversations', code: 'DM_NEW_CONVERSATION_LIMIT' });
  }

  const ext = VOICE_MIME_EXT[req.file.mimetype];
  if (!ext) return res.status(415).json({ error: 'Voice message file type not allowed' });
  const fileName = `vm_${Date.now()}_${uuidv4().slice(0, 8)}${ext}`;
  const filePath = path.join(UPLOAD_DIR, fileName);
  fs.writeFileSync(filePath, req.file.buffer);
  const store = getPrivateStorageAdapter();
  let stored: Awaited<ReturnType<typeof store.uploadFile>> | null = null;
  try {
    stored = await store.uploadFile(filePath, `uploads/${fileName}`, { deleteLocal: false, contentType: req.file.mimetype });
    const fileUrl = `/uploads/${fileName}`;
    await Dms.findOrCreateConversation(me.id, toUserId);
    const msg = await Dms.insertMessage({
      dmId, userId: me.id, displayName: me.displayName || me.username, avatarColor: me.avatarColor || '#2d9cdb',
      content: '', fileUrl, fileName, fileType: req.file.mimetype,
      voiceDuration: parsedDuration, voiceWaveform: waveform,
      reactions: {}, e2e: false,
      ...(clientNonce ? { clientNonce } : {}),
    }) as unknown as Record<string, unknown> | null;
    if (!msg?._id) throw new Error('DM voice message persistence failed');
    if (stored.provider !== 'local') safeUnlink(filePath);

    const { clientNonce: _privateNonce, ...publicMsg } = msg;
    const io = req.app.get('io');
    if (io) {
      try {
        io.to(`user:${me.id}`).emit('dm:message', msg);
        io.to(`user:${toUserId}`).emit('dm:message', publicMsg);
        io.to(`user:${toUserId}`).emit('inbox:changed', { reason: 'dm' });
      } catch (emitErr) { logger.warn({ err: emitErr, event: 'voicemsg.dm_emit_failed' }, 'DM voice note stored but not broadcast'); }
    }
    res.json({ ok: true, msg: publicMsg });
  } catch (err) {
    if (stored) await cleanupUploadedObject(store, stored, filePath);
    else safeUnlink(filePath);
    throw err;
  }
});

/**
 * Channel-content gate shared by every voice-message read: the channel must exist in
 * the stated server and not be expired (P7 D2), and the caller must be able to view
 * the channel and read its history. Answers the HTTP response itself on refusal.
 */
async function authorizeVoiceRead(
  req: express.Request, res: express.Response, vm: { channelId?: unknown; serverId?: unknown },
): Promise<boolean> {
  const _u = castAuthed(req).user;
  const channelId = String(vm.channelId ?? '');
  const serverId = String(vm.serverId ?? '');
  const channel = channelId && serverId ? await Channels.findByIdAndServer(channelId, serverId) : null;
  if (!channel || !await channelLiveForMedia(channelId, serverId)) { res.status(404).json({ error: 'Voice message not found' }); return false; }
  const perms = await resolvePermissions(_u.id, serverId, channelId);
  if (!hasAllPermissions(perms, PERMS.VIEW_CHANNELS, PERMS.READ_HISTORY)) {
    res.status(403).json({ error: 'Missing channel permissions' }); return false;
  }
  return true;
}

/** What a player needs and nothing else: no URL, no uploader id, no transcript text. */
function voiceMeta(vm: Record<string, unknown>, messageId?: string) {
  const waveform = decodeWaveform(vm.waveform) ? String(vm.waveform) : null;
  return {
    vmId: String(vm._id),
    ...(messageId ? { messageId } : {}),
    duration: typeof vm.duration === 'number' && Number.isFinite(vm.duration) ? vm.duration : 0,
    waveform,
    transcriptStatus: vm.transcript ? 'done' : 'pending',
  };
}

// Declared before /:vmId so "by-message" is never read as an id.
router.get('/by-message/:messageId', authMiddleware, async (req, res) => {
  const messageId = String(req.params.messageId ?? '');
  const msg = messageId ? await Messages.findById(messageId) as Record<string, unknown> | null : null;
  if (!msg || msg.type !== 'voice_message' || typeof msg.fileUrl !== 'string') {
    return res.status(404).json({ error: 'Voice message not found' });
  }
  const vm = await VoiceMessages.findOne({ channelId: String(msg.channelId ?? ''), url: msg.fileUrl }) as Record<string, unknown> | null;
  if (!vm) return res.status(404).json({ error: 'Voice message not found' });
  if (!await authorizeVoiceRead(req, res, vm)) return;
  res.json(voiceMeta(vm, messageId));
});

router.get('/:vmId', authMiddleware, async (req, res) => {
  const vm = await VoiceMessages.findOne({ _id: String(req.params.vmId ?? '') }) as Record<string, unknown> | null;
  if (!vm) return res.status(404).json({ error: 'Voice message not found' });
  if (!await authorizeVoiceRead(req, res, vm)) return;
  res.json(voiceMeta(vm));
});

router.get('/:vmId/transcript', authMiddleware, async (req, res) => {
  const vm = await VoiceMessages.findOne({ _id: String(req.params.vmId ?? '') });
  if (!vm) return res.status(404).json({ error: 'Voice message not found' });
  if (!await authorizeVoiceRead(req, res, vm)) return;
  if (!vm.transcript) return res.json({ transcript: null, status: 'pending' });
  res.json({ transcript: vm.transcript, status: 'done' });
});

export default router;

// CommonJS compatibility for legacy Jest/supertest suites.
module.exports = router;
module.exports.default = router;
