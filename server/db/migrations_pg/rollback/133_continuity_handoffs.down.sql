-- Drops the offers between devices and the clipboard choice; offers last a minute, so nothing lasting is lost.
ALTER TABLE users DROP COLUMN IF EXISTS continuity;
DROP TABLE IF EXISTS handoffs;
