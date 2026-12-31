-- Rollback for 147_game_courses.sql: the courses communities drew go, with their earlier versions; Mini Golf plays its
-- three holes again.
DROP TABLE IF EXISTS game_course_versions;
DROP TABLE IF EXISTS game_courses;
