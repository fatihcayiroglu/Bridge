-- Drops only the waveform column. The waveform is derived display data, the
-- audio file itself and every other voice_messages column are untouched.
ALTER TABLE voice_messages DROP COLUMN IF EXISTS waveform;
