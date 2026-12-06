-- FEA-063 (REQ-022): quiet regrouping by pipeline-agent.
--
-- One row per project the pipeline agent has regrouped. A project is due
-- again when the latest change of its requirements and features (or of a node
-- one of its pipeline works points at) is later than grouped_at, and that
-- change is at least PIPELINE_QUIET_MINUTES old, so a burst of edits gives a
-- single run. Failures are recorded here (never on the nodes): a failed run
-- counts as handled until the next change, so there is no retry loop.

CREATE TABLE pipeline_runs (
  user_id TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES nodes(id),
  grouped_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, project_id)
);
