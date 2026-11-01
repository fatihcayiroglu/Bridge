-- 089: fence relation lookups must resolve the canonical application tables,
-- not same-name temporary tables supplied by an otherwise non-owner writer.
-- Merely listing public is insufficient: pg_temp is implicitly searched first
-- unless explicitly placed after it. Keep pg_catalog first for builtins.
-- Function-local settings are restored automatically after each invocation.
-- No body, privilege, row, lock mode or expiry semantics is changed.
ALTER FUNCTION public.messages_channel_write_fence()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.channel_tombstone_write_interlock()
  SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.thread_channel_write_fence()
  SET search_path = pg_catalog, public, pg_temp;
