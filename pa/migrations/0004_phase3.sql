-- Phase 3 (website + chat assistant).
-- plan_docs: the plan viewer (/plans/REQ-xxx) reads it; plan-writer fills it in
--   phase 5. Latest only, one live plan per requirement.
-- chat_usage: per-user monthly cost of the website chat assistant (the only
--   paid API use); non-admins are capped.
-- users.onboarded_at: null → the website shows the template picker once.

CREATE TABLE plan_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  node_id INTEGER NOT NULL REFERENCES nodes(id),
  md TEXT NOT NULL DEFAULT '',
  html TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
CREATE UNIQUE INDEX idx_plan_docs_user_node ON plan_docs(user_id, node_id) WHERE deleted_at IS NULL;

CREATE TABLE chat_usage (
  user_id TEXT NOT NULL,
  month TEXT NOT NULL, -- YYYY-MM (UTC)
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, month)
);

ALTER TABLE users ADD COLUMN onboarded_at TEXT;
-- Everyone registered before the website existed already has their projects.
UPDATE users SET onboarded_at = datetime('now');
