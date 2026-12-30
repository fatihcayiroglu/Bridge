-- Drops Bridge Labs switches, their history and each person's choice; every feature is then on as the catalogue has it.
ALTER TABLE users DROP COLUMN IF EXISTS labs;
DROP TABLE IF EXISTS lab_switch_history;
DROP TABLE IF EXISTS lab_switches;
