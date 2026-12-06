-- FEA-060 (REQ-006 phase 4): Skill 1, the customer communication sheet.
-- One sheet per customer (a business, keyed by its normalised name) per agent.
-- sheet_yaml: the sheet (schemas/customer-sheet.schema.json): eight sections of
--   items, each confirmed or unknown, plus extra open questions. Agents write it
--   only through the approved customer-sheet skill; Steven edits it on the
--   website. Soft delete only; no history (D1 Time Travel is the backup).

CREATE TABLE customer_sheets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  customer TEXT NOT NULL,
  customer_key TEXT NOT NULL,
  sheet_yaml TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT
);
CREATE INDEX idx_customer_sheets_user ON customer_sheets(user_id, agent_id);
CREATE UNIQUE INDEX idx_customer_sheets_live ON customer_sheets(user_id, agent_id, customer_key) WHERE deleted_at IS NULL;
