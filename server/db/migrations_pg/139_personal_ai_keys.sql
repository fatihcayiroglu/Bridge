-- Migration 139: a person's own key for an AI provider (D10-13-03, lib/personalAiKey.ts).
-- One row a person at most; the key is sealed (AES-256-GCM, bound to the person and the provider) and never read back
-- to anybody. Read and written only in SQL by db/repositories/PersonalAiKeyRepository.ts.
CREATE TABLE IF NOT EXISTS personal_ai_keys (
  "userId" TEXT PRIMARY KEY REFERENCES users(_id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'groq', 'openrouter', 'gemini')),
  model TEXT NOT NULL CHECK (char_length(model) BETWEEN 1 AND 80),
  sealed TEXT NOT NULL,
  "lastFour" TEXT NOT NULL CHECK (char_length("lastFour") = 4),
  "createdAt" BIGINT NOT NULL
);
