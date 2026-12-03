-- Phase 4 (agent platform). Agents already exist since 0001; this adds what
-- the per-agent token and the Settings page need.
-- token_hash: SHA-256 of the agent's bearer token (the token itself is shown
--   once and never stored); unique so a token resolves to exactly one agent.
-- last_error: the agent's last run failure that has no record to hang on
--   (e.g. a pa-inbox email that failed); cleared by the next good run.

CREATE UNIQUE INDEX idx_agents_token_hash ON agents(token_hash) WHERE token_hash IS NOT NULL;
ALTER TABLE agents ADD COLUMN last_error TEXT;
ALTER TABLE agents ADD COLUMN created_at TEXT;
UPDATE agents SET created_at = datetime('now');
