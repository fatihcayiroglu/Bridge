-- Drops only the fence table. Fences hold no user content; a missing row means the
-- next accepted write simply re-creates it with the writer's token.
DROP TABLE IF EXISTS job_fences;
