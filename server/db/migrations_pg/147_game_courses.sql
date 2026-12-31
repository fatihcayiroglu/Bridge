-- Migration 147: Mini Golf courses a community draws (D10-10-20, D10-20-02, games/golf.ts `parseCourse`). A course is
-- one to nine holes of walls and slopes, checked by the server before it is kept, so that every cup can be reached from
-- its tee; the host of a round chooses one. Each change keeps the course as it was before it (D10-20-10), the newest 20
-- a course. Read and written only in SQL by db/repositories/GameCourseRepository.ts.
CREATE TABLE IF NOT EXISTS game_courses (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  holes JSONB NOT NULL CHECK (jsonb_typeof(holes) = 'array' AND jsonb_array_length(holes) BETWEEN 1 AND 9),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "updatedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_game_courses_name ON game_courses ("serverId", lower(name));
CREATE INDEX IF NOT EXISTS idx_game_courses_updated_by ON game_courses("updatedBy");
CREATE TABLE IF NOT EXISTS game_course_versions (
  "courseId" TEXT NOT NULL REFERENCES game_courses(_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  holes JSONB NOT NULL CHECK (jsonb_typeof(holes) = 'array' AND jsonb_array_length(holes) BETWEEN 1 AND 9),
  "savedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("courseId", version)
);
CREATE INDEX IF NOT EXISTS idx_game_course_versions_saved_by ON game_course_versions("savedBy");
