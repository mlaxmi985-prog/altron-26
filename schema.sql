-- ALTRON cloud storage (PostgreSQL / Supabase). Safe to run more than once.
CREATE TABLE IF NOT EXISTS vault_notes (
  id         TEXT PRIMARY KEY,
  created_ms BIGINT  NOT NULL,
  updated_ms BIGINT  NOT NULL,
  deleted    BOOLEAN NOT NULL DEFAULT FALSE,
  body       TEXT,   -- plain note text (NULL when encrypted or deleted)
  enc        JSONB   -- {"iv","data"} AES-GCM box made on the phone
);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS automation_logs (
  id      BIGSERIAL PRIMARY KEY,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  level   TEXT NOT NULL,
  message TEXT NOT NULL
);

-- Single owner: only the backend's direct database connection may read or write.
-- RLS with no policies blocks Supabase's public anon/authenticated API keys.
ALTER TABLE vault_notes     ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings        ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_logs ENABLE ROW LEVEL SECURITY;
