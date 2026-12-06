-- Install keys: the skills pack at /setup/claude-setup.tgz is only served to
-- a request carrying a live install key (Authorization: Bearer ink_...).
--
-- One row per key, issued by the signed-in user on Settings -> Install keys.
-- Only the SHA-256 of the key is stored; the plaintext is shown once. A
-- revoked key keeps its row (revoked_at set) so the list shows what was used.

CREATE TABLE install_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_install_keys_user ON install_keys(user_id);
