-- Migration 140: typing together in a channel's page (D10-11-11, D10-12-11; lib/pageCrdt.ts, docs/ADR-0020-pages-typed-together.md).
-- channel_page_live holds the page's shared text (its characters with their ids) and the number of the last change;
-- channel_page_ops the changes since the last compaction, so a device that was away a moment catches up. Nothing in either
-- names a person: an editing session is a random word, and both go with the page (and so with the channel and community).
-- Read and written only in SQL by db/repositories/ChannelPageRepository.ts.
CREATE TABLE IF NOT EXISTS channel_page_live (
  "pageId" TEXT PRIMARY KEY REFERENCES channel_pages(_id) ON DELETE CASCADE,
  seq BIGINT NOT NULL DEFAULT 0 CHECK (seq >= 0),
  "compactedSeq" BIGINT NOT NULL DEFAULT 0 CHECK ("compactedSeq" >= 0),
  state TEXT NOT NULL,
  "historyAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_page_ops (
  "pageId" TEXT NOT NULL REFERENCES channel_pages(_id) ON DELETE CASCADE,
  seq BIGINT NOT NULL CHECK (seq >= 1),
  replica TEXT NOT NULL CHECK (replica ~ '^[A-Za-z0-9_-]{4,32}$'),
  ops TEXT NOT NULL,
  "createdAt" BIGINT NOT NULL,
  PRIMARY KEY ("pageId", seq)
);
