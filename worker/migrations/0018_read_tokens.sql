-- Read-only tokens for GET /v1/usage: not devices, so they never show in the device list or the statistics, and they cannot send data.
CREATE TABLE IF NOT EXISTS read_tokens (
  id TEXT PRIMARY KEY,
  user_email TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS read_tokens_user_idx ON read_tokens (user_email);
