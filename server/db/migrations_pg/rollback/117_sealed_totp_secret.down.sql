-- Rollback 117. The server of before cannot read a sealed secret: the people it belongs to could not sign in any more. The
-- rollback refuses while there is one; opening them needs AP_ENCRYPTION_KEY and is never done by a script of the database.
LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE "twoFactorSecret" LIKE 'v1:%') THEN
    RAISE EXCEPTION 'Cannot roll back 117: sealed two-step secrets exist';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION bridge_valid_totp_secret(value text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT char_length(value) BETWEEN 16 AND 134
     AND value ~ '^[A-Za-z2-7]{16,128}={0,6}$'
$$;
