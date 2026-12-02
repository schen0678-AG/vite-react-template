-- Agentlytics Personal Assistant — core schema (overview.md §4).
-- Database: `agentlytics` (binding PA_DB). Every table carries user_id; every
-- read filters by it. Deletes are soft (deleted_at); there is no change log —
-- D1 Time Travel is the backup.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Next number to hand out per (user, type). Codes are never reused.
CREATE TABLE counters (
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('project', 'requirement', 'feature', 'action')),
  next_number INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, type)
);

-- Project → Requirement → Feature.
CREATE TABLE nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  code TEXT NOT NULL,
  parent_id INTEGER REFERENCES nodes(id),
  type TEXT NOT NULL CHECK (type IN ('project', 'requirement', 'feature')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  detail_yaml TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  impl TEXT,
  agent TEXT,
  agent_status TEXT CHECK (agent_status IN ('pending', 'done', 'failed')),
  last_error TEXT,
  tidied_hash TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  UNIQUE (user_id, code),
  CHECK (
    (type = 'project' AND parent_id IS NULL AND status IN ('active', 'parked') AND impl IS NULL)
    OR (type <> 'project' AND parent_id IS NOT NULL
        AND status IN ('proposed', 'active', 'implemented')
        AND (impl IS NULL OR impl IN ('new', 'change')))
  )
);
CREATE INDEX idx_nodes_user_parent ON nodes(user_id, parent_id);
CREATE INDEX idx_nodes_user_code ON nodes(user_id, code);
CREATE INDEX idx_nodes_user_agent ON nodes(user_id, agent, agent_status);
CREATE INDEX idx_nodes_user_updated ON nodes(user_id, updated_at DESC);

CREATE TABLE actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT 'me',
  assignee TEXT,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  related_node_id INTEGER REFERENCES nodes(id),
  detail_yaml TEXT NOT NULL DEFAULT '',
  agent TEXT,
  agent_status TEXT CHECK (agent_status IN ('pending', 'done', 'failed')),
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  UNIQUE (user_id, code)
);
CREATE INDEX idx_actions_user_parent ON actions(user_id, related_node_id);
CREATE INDEX idx_actions_user_code ON actions(user_id, code);
CREATE INDEX idx_actions_user_agent ON actions(user_id, agent, agent_status);
CREATE INDEX idx_actions_user_status ON actions(user_id, status, priority);

-- References only: the files live in OneDrive / SharePoint.
CREATE TABLE attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  node_id INTEGER REFERENCES nodes(id),
  action_id INTEGER REFERENCES actions(id),
  file_name TEXT NOT NULL,
  link TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  CHECK ((node_id IS NULL) <> (action_id IS NULL))
);
CREATE INDEX idx_attachments_user_node ON attachments(user_id, node_id);
CREATE INDEX idx_attachments_user_action ON attachments(user_id, action_id);

CREATE TABLE contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  "group" TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  default_field TEXT NOT NULL DEFAULT 'none' CHECK (default_field IN ('to', 'cc', 'none')),
  card TEXT NOT NULL DEFAULT '' CHECK (length(card) <= 400),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
CREATE INDEX idx_contacts_user ON contacts(user_id, name);

-- Latest draft per action only (no history).
CREATE TABLE drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  action_id INTEGER NOT NULL REFERENCES actions(id),
  "to" TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, action_id)
);

CREATE TABLE agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  token_hash TEXT,
  last_seen TEXT,
  UNIQUE (user_id, name)
);

CREATE TABLE settings (
  user_id TEXT PRIMARY KEY,
  writing_style TEXT NOT NULL DEFAULT ''
);

-- Full-text search over nodes and actions. Triggers keep it in sync on every
-- write; soft-deleted rows are removed from the index.
CREATE VIRTUAL TABLE search_fts USING fts5(
  code, title, summary, detail,
  kind UNINDEXED, ref_id UNINDEXED, user_id UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TRIGGER nodes_fts_ai AFTER INSERT ON nodes WHEN NEW.deleted_at IS NULL BEGIN
  INSERT INTO search_fts (code, title, summary, detail, kind, ref_id, user_id)
  VALUES (NEW.code, NEW.title, NEW.summary, NEW.detail_yaml, 'node', NEW.id, NEW.user_id);
END;
CREATE TRIGGER nodes_fts_au AFTER UPDATE ON nodes BEGIN
  DELETE FROM search_fts WHERE kind = 'node' AND ref_id = OLD.id;
  INSERT INTO search_fts (code, title, summary, detail, kind, ref_id, user_id)
  SELECT NEW.code, NEW.title, NEW.summary, NEW.detail_yaml, 'node', NEW.id, NEW.user_id
  WHERE NEW.deleted_at IS NULL;
END;
CREATE TRIGGER nodes_fts_ad AFTER DELETE ON nodes BEGIN
  DELETE FROM search_fts WHERE kind = 'node' AND ref_id = OLD.id;
END;

CREATE TRIGGER actions_fts_ai AFTER INSERT ON actions WHEN NEW.deleted_at IS NULL BEGIN
  INSERT INTO search_fts (code, title, summary, detail, kind, ref_id, user_id)
  VALUES (NEW.code, NEW.title, NEW.summary, NEW.detail_yaml, 'action', NEW.id, NEW.user_id);
END;
CREATE TRIGGER actions_fts_au AFTER UPDATE ON actions BEGIN
  DELETE FROM search_fts WHERE kind = 'action' AND ref_id = OLD.id;
  INSERT INTO search_fts (code, title, summary, detail, kind, ref_id, user_id)
  SELECT NEW.code, NEW.title, NEW.summary, NEW.detail_yaml, 'action', NEW.id, NEW.user_id
  WHERE NEW.deleted_at IS NULL;
END;
CREATE TRIGGER actions_fts_ad AFTER DELETE ON actions BEGIN
  DELETE FROM search_fts WHERE kind = 'action' AND ref_id = OLD.id;
END;
