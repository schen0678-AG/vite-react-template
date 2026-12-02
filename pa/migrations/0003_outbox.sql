-- Outbox (phase 2.5): drafts no longer need an action (a chat draft has none),
-- and gain status / created_at / sent_at / deleted_at. SQLite can't drop NOT
-- NULL, so the table is rebuilt. Nothing references drafts.

CREATE TABLE drafts_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  action_id INTEGER REFERENCES actions(id),
  "to" TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'sent')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT,
  deleted_at TEXT
);

INSERT INTO drafts_new (id, user_id, action_id, "to", cc, subject, body, status, created_at, updated_at)
SELECT id, user_id, action_id, "to", cc, subject, body, 'ready', updated_at, updated_at FROM drafts;

DROP TABLE drafts;
ALTER TABLE drafts_new RENAME TO drafts;

-- One live draft per action (latest text only); chat drafts are unlimited.
CREATE UNIQUE INDEX idx_drafts_user_action ON drafts(user_id, action_id)
  WHERE action_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX idx_drafts_user_status ON drafts(user_id, status);
