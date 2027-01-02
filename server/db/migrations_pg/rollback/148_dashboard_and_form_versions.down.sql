-- Rollback for 148_dashboard_and_form_versions.sql: the earlier versions go; each dashboard and form as it is stays.
DROP TABLE IF EXISTS channel_form_versions;
DROP TABLE IF EXISTS dashboard_versions;
