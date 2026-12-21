-- 106: personal-data access requests (P10, 2026-12-10).
--
-- The standard export (GET /api/account/export) is a portability archive: it withholds other people's data,
-- network metadata and infrastructure details. A person can ask for that withheld information here; an operator
-- answers by hand within the due time and closes the request with a fixed resolution. Categories, statuses and
-- resolutions are fixed lists; no free text is stored. At most one open request per person.
--
-- Every column the CHECKs read is NOT NULL or tested with IS NOT NULL, so no CHECK passes by evaluating to NULL.
-- Additive only. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
CREATE TABLE IF NOT EXISTS personal_data_requests (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  categories TEXT[] NOT NULL
    CONSTRAINT personal_data_requests_categories_valid CHECK (
      cardinality(categories) BETWEEN 1 AND 5
      AND array_position(categories, NULL) IS NULL
      AND categories <@ ARRAY['client_error_metadata', 'notification_actors', 'federation_received_content',
                              'moderation_records', 'other']::text[]
    ),
  status TEXT NOT NULL DEFAULT 'received'
    CONSTRAINT personal_data_requests_status_valid CHECK (status IN ('received', 'completed', 'refused')),
  resolution TEXT,
  "createdAt" BIGINT NOT NULL,
  "dueAt" BIGINT NOT NULL,
  "closedAt" BIGINT,
  "closedBy" TEXT,
  CONSTRAINT personal_data_requests_due_valid CHECK ("dueAt" > "createdAt"),
  CONSTRAINT personal_data_requests_closed_valid CHECK (
    (status = 'received' AND resolution IS NULL AND "closedAt" IS NULL AND "closedBy" IS NULL)
    OR (status = 'completed' AND resolution IS NOT NULL AND resolution IN ('fulfilled', 'no_data')
        AND "closedAt" IS NOT NULL AND "closedBy" IS NOT NULL)
    OR (status = 'refused' AND resolution IS NOT NULL AND resolution IN ('identity_not_verified', 'manifestly_unfounded')
        AND "closedAt" IS NOT NULL AND "closedBy" IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_personal_data_requests_user ON personal_data_requests("userId");
CREATE UNIQUE INDEX IF NOT EXISTS uniq_personal_data_requests_open
  ON personal_data_requests("userId") WHERE status = 'received';
