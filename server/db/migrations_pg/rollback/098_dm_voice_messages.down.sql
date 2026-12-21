-- Drops only the two voice columns. The DM messages and their audio references stay;
-- a voice note then renders as a plain audio attachment.
ALTER TABLE dm_messages DROP COLUMN IF EXISTS "voiceWaveform";
ALTER TABLE dm_messages DROP COLUMN IF EXISTS "voiceDuration";
