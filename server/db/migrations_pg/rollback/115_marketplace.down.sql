-- Rollback 115. Packages, installations and reports are lost.
DROP TABLE IF EXISTS marketplace_reports;
DROP TABLE IF EXISTS marketplace_installs;
DROP TABLE IF EXISTS marketplace_versions;
DROP TABLE IF EXISTS marketplace_packages;
DROP TABLE IF EXISTS marketplace_publishers;
