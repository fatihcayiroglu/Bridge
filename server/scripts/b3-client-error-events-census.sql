-- P7 B3: read-only census of the dormant client_error_events table.
-- Reports counts and time bounds only. Never selects an IP, user agent, URL,
-- user id or message value. Safe to run on production by an operator:
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f server/scripts/b3-client-error-events-census.sql
--
-- The transaction is READ ONLY: PostgreSQL rejects any write inside it. The
-- table may be absent (rolled-back installs); then table_present = false and
-- the other columns are NULL.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

SELECT to_regclass('public.client_error_events') IS NOT NULL AS table_present \gset

\if :table_present
SELECT
  true                                                   AS table_present,
  count(*)                                               AS total_rows,
  count(*) FILTER (WHERE nullif(btrim(ip), '') IS NOT NULL)          AS rows_with_ip,
  count(*) FILTER (WHERE nullif(btrim(user_agent), '') IS NOT NULL)  AS rows_with_user_agent,
  count(*) FILTER (WHERE nullif(btrim(user_id), '') IS NOT NULL
                     AND user_id <> 'deleted-user')                  AS rows_with_user_id,
  count(*) FILTER (WHERE nullif(btrim(url), '') IS NOT NULL)         AS rows_with_url,
  to_timestamp(min(created_at) / 1000.0)                             AS oldest_created_at,
  to_timestamp(max(created_at) / 1000.0)                             AS newest_created_at
FROM client_error_events;
\else
SELECT false AS table_present, NULL::bigint AS total_rows, NULL::bigint AS rows_with_ip,
       NULL::bigint AS rows_with_user_agent, NULL::bigint AS rows_with_user_id, NULL::bigint AS rows_with_url,
       NULL::timestamptz AS oldest_created_at, NULL::timestamptz AS newest_created_at;
\endif

ROLLBACK;
