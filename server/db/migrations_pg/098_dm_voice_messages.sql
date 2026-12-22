-- 098: voice messages in direct messages (P8-07 / X-P8-E).
--
-- A DM voice message is an ordinary dm_messages row whose fileUrl points at the audio
-- (authorised per participant by middleware/uploadAuthz.ts, as for any DM attachment).
-- Two nullable columns carry what the player needs without a second table:
--   "voiceDuration"  whole seconds, as sent by the client (bounded by the route)
--   "voiceWaveform"  canonical base64 of 1..64 amplitude bytes (lib/voiceWaveform.ts)
-- NULL on every existing row and on every non-voice message. Additive, metadata-only.
ALTER TABLE dm_messages ADD COLUMN IF NOT EXISTS "voiceDuration" INTEGER;
ALTER TABLE dm_messages ADD COLUMN IF NOT EXISTS "voiceWaveform" TEXT;
