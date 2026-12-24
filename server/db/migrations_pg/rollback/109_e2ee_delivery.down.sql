-- Undelivered encrypted messages and all encrypted files go with it; what devices have received they keep. Conversations that were
-- encrypted would accept readable messages again, so tell their members before running this.
DROP TABLE IF EXISTS e2ee_files;
DROP TABLE IF EXISTS e2ee_welcomes;
DROP TABLE IF EXISTS e2ee_log;
DROP TABLE IF EXISTS e2ee_conversations;
DROP TABLE IF EXISTS e2ee_key_packages;
DROP TABLE IF EXISTS e2ee_devices;
