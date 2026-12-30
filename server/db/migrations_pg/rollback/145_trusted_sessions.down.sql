-- Rollback for 145_trusted_sessions.sql: the owner's marks of trusted devices go; no session ends.
DROP TABLE IF EXISTS trusted_sessions;
