-- 086: reversible — dropping the fence trigger/function restores the exact
-- pre-fence behaviour. No data is destroyed; re-applying 086 recreates
-- identical objects (LOSSLESS_PASS). Rolling back reopens the documented
-- preflight-to-commit expiry race, so this down exists for ordered schema
-- reversal, not for production use.
DROP TRIGGER IF EXISTS messages_channel_write_fence ON messages;
DROP FUNCTION IF EXISTS messages_channel_write_fence();
