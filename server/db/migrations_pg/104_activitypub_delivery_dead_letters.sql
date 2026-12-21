-- Terminal queue metadata only. The activity and its delivery target are discarded.
CREATE TABLE IF NOT EXISTS ap_delivery_dead_letters (
  _id TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('attempts_exhausted', 'permanent_failure', 'poison_message', 'invalid_state')),
  attempts INTEGER CHECK (attempts >= 0),
  "failedAt" BIGINT NOT NULL CHECK ("failedAt" >= 0)
);
CREATE INDEX IF NOT EXISTS idx_ap_delivery_dead_letters_age ON ap_delivery_dead_letters("failedAt", _id);
