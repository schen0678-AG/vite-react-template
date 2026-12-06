-- FEA-058 (REQ-006 phase 2): the skill approval rule.
-- skill_proposals: a skill an agent proposes (proposal_yaml, validated against
--   schemas/skill-proposal.schema.json). status 'proposed' waits for Steven;
--   'approved' is the current spec of a skill on the agent's approved list.
--   kind 'change' proposes a new version of an approved skill (replaces_id =
--   its approved row). missing_note: the request that showed the gap.
--   The approved list itself stays in agents.definition_yaml (approved_skills),
--   written only by Steven's approve / remove routes.
-- skill_rejections: skills Steven rejected; the agent may not propose that name
--   again until Steven allows it (the row is deleted).

CREATE TABLE skill_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  skill_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'new' CHECK (kind IN ('new', 'change')),
  replaces_id INTEGER,
  proposal_yaml TEXT NOT NULL,
  missing_note TEXT,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE INDEX idx_skill_proposals_agent ON skill_proposals(user_id, agent_id);
CREATE UNIQUE INDEX idx_skill_proposals_one_per_status ON skill_proposals(agent_id, skill_name, status);

CREATE TABLE skill_rejections (
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  rejected_on TEXT NOT NULL,
  PRIMARY KEY (agent_id, skill_name)
);
