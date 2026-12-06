-- FEA-057 (REQ-006 phase 1): the seven-field agent template.
-- definition_yaml: the agent's definition (role, triggers, memory, inputs,
--   outputs, boundaries, approved_skills), validated against
--   schemas/agent.schema.json on every write. Required by the API for every
--   agent; nullable here only because SQLite can't add a NOT NULL column to
--   existing rows (they are back-filled by scripts/pa-define-agent.mjs).
-- agent_memory: one row per agent, its own domain memory (points with source
--   links, schemas/agent-memory.schema.json); created with the agent.

ALTER TABLE agents ADD COLUMN definition_yaml TEXT;

CREATE TABLE agent_memory (
  agent_id INTEGER PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  points_yaml TEXT NOT NULL DEFAULT 'points: []',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_agent_memory_user ON agent_memory(user_id);
