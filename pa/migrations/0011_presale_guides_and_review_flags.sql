-- FEA-061 (REQ-006 phase 5): Skill 2, the pre-sale benefit and solution guide,
-- and the Solar Domain Expert's co-review duty.
--
-- presale_guides: one current guide per customer sheet (regenerating replaces
--   it). guide_yaml: schemas/presale-guide.schema.json. format: how Steven
--   asked to see it (web page or Word); both renderings come from the same
--   guide. Written only through the approved presale-guide skill; never sent.
--   Soft delete only (D1 Time Travel is the backup).
-- review_flags: co-review annotations. When another agent (an /agent-mcp
--   token) creates or changes a solar action or requirement that conflicts
--   with a decision Steven stated earlier, the conflict and its reason are
--   left here, never in the item's own detail_yaml (a later whole-YAML update
--   would wipe it). target_type 'action' -> actions.id, 'node' -> nodes.id.
--   Only Steven dismisses a flag.

CREATE TABLE presale_guides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  customer_sheet_id INTEGER NOT NULL REFERENCES customer_sheets(id),
  customer TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'web' CHECK (format IN ('web', 'word')),
  guide_yaml TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
CREATE UNIQUE INDEX idx_presale_guides_live ON presale_guides(user_id, customer_sheet_id) WHERE deleted_at IS NULL;

CREATE TABLE review_flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('action', 'node')),
  target_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  decision_point TEXT NOT NULL,
  raised_by TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE INDEX idx_review_flags_target ON review_flags(user_id, target_type, target_id, status);
