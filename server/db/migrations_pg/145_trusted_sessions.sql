-- 145: sessions the owner has marked as their own device (D10-04-12, D12-06-10).
--
-- A row says that, after proving it was them a moment before (step-up 'session.trust'), the owner of the account
-- marked one of its sessions (a refresh-token family) as a device they recognise, under a name of their choosing.
-- It is a record for the owner and changes no rule of signing in: no check is skipped for a trusted session. A row goes
-- with its session, and with the account.
--
-- Additive only. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
CREATE TABLE IF NOT EXISTS trusted_sessions (
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  name TEXT,
  "trustedAt" BIGINT NOT NULL,
  PRIMARY KEY ("userId", family)
);
