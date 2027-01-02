-- Migration 147: courses a community builds for its games (D10-10-20, D10-20-02): Mini Golf courses of one to nine holes
-- of walls and slopes (games/golf.ts `parseCourse`), Parkour Party courses of two to forty platforms
-- (games/parkour.ts `parseParkourCourse`), Mini Kart Racing tracks of four to twenty-four corners (games/kart.ts
-- `parseKartTrack`), Last One Standing floors of ten to twenty rows of tiles and gaps (games/lastone.ts
-- `parseLastOneFloor`), Hide & Seek mazes of up to twenty-four walls with a seeker's and the hiders' place
-- (games/hideseek.ts `parseHideSeekMaze`), Mini Football pitches, their length, width and goal
-- (games/football.ts `parseFootballPitch`), and Dodgeball Arena courts, their length, width and balls
-- (games/dodgeball.ts `parseDodgeCourt`). Each is checked by the server before it is kept, so that every cup can be
-- reached from its tee, every finish from the start, every stretch of a track raced, every tile of a floor run to and
-- the hiders' place walked to from the seeker's; the host of a round chooses one. `layout` is the holes, the platforms,
-- the corners, the rows, the pieces or the measures as they were built. Each change keeps the course as it was before it (D10-20-10),
-- the newest 20 a course.
-- Read and written only in SQL by db/repositories/GameCourseRepository.ts.
CREATE TABLE IF NOT EXISTS game_courses (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  game TEXT NOT NULL CHECK (game IN ('mini-golf', 'parkour-party', 'mini-kart-racing', 'last-one-standing', 'hide-and-seek', 'mini-football', 'dodgeball-arena')),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  layout JSONB NOT NULL CHECK (jsonb_typeof(layout) = 'array' AND jsonb_array_length(layout) BETWEEN 1 AND 40),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "updatedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_game_courses_name ON game_courses ("serverId", game, lower(name));
CREATE INDEX IF NOT EXISTS idx_game_courses_updated_by ON game_courses("updatedBy");
CREATE TABLE IF NOT EXISTS game_course_versions (
  "courseId" TEXT NOT NULL REFERENCES game_courses(_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  layout JSONB NOT NULL CHECK (jsonb_typeof(layout) = 'array' AND jsonb_array_length(layout) BETWEEN 1 AND 40),
  "savedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("courseId", version)
);
CREATE INDEX IF NOT EXISTS idx_game_course_versions_saved_by ON game_course_versions("savedBy");
