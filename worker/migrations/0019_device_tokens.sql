-- One device per computer, one token for all its agents. Tokens a computer already uses (one per agent, from before) stay valid after the
-- devices are merged: each one points at the device that took over. The device's own token is still devices.token_hash.
CREATE TABLE IF NOT EXISTS device_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  user_email TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS device_tokens_device_idx ON device_tokens (device_id);
