-- 117: the secret of an authenticator app may be kept sealed (lib/totpSecret.ts: `v1:` and AES-256-GCM in base64url), so that
-- a copy of the database makes no codes. The rule of 057 knew only the open form and refused to turn two-step verification on.
-- What is kept in the open stays valid and is sealed the next time a code is accepted.
-- schema.ts and 057_authentication_security_state_inline.ts carry the same function.
CREATE OR REPLACE FUNCTION bridge_valid_totp_secret(value text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT (char_length(value) BETWEEN 16 AND 134 AND value ~ '^[A-Za-z2-7]{16,128}={0,6}$')
      OR (char_length(value) BETWEEN 62 AND 256 AND value ~ '^v1:[A-Za-z0-9_-]+$')
$$;
