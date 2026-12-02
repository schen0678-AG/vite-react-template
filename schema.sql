-- `pa` database: CRM + Maths Practice tables.
-- The Personal Assistant now lives in its own D1 database `agentlytics`
-- (binding PA_DB) — schema in pa/migrations/. The old projects/features/todos
-- tables are dropped by migrations/drop-old-assistant.sql.

DROP TABLE IF EXISTS entries;
DROP INDEX IF EXISTS idx_entries_category;
DROP INDEX IF EXISTS idx_entries_created_at;

-- CRM: minimal lead capture (voice/text → Claude → leads)
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  product_interest TEXT NOT NULL DEFAULT '',
  estimated_value REAL,
  status TEXT NOT NULL DEFAULT 'New',
  summary TEXT NOT NULL DEFAULT '',
  raw_transcript TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT 'en-US',
  salesperson TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at);
CREATE INDEX IF NOT EXISTS idx_leads_salesperson ON leads(salesperson);

-- CRM: Contacts (manual entry, voice, or business card scan)
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  wechat TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',   -- 'manual' | 'voice' | 'card_scan'
  language TEXT NOT NULL DEFAULT 'en-US',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_contacts_created_at ON contacts(created_at);
CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company);

-- CRM: Deals (created from leads via convert flow)
CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  lead_id INTEGER,
  company TEXT NOT NULL DEFAULT '',
  contact_name TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'New Opportunity',
  probability INTEGER NOT NULL DEFAULT 25,
  deal_value REAL,
  expected_close_date TEXT,
  notes TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT 'en-US',
  salesperson TEXT NOT NULL DEFAULT '',
  commission_rate REAL NOT NULL DEFAULT 0.05,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage);
CREATE INDEX IF NOT EXISTS idx_deals_created_at ON deals(created_at);
CREATE INDEX IF NOT EXISTS idx_deals_salesperson ON deals(salesperson);

-- ─────────────────────────────────────────────────────────────────────────
-- Maths Practice (kid study app). All tables scoped by user_id (parent's
-- Google `sub`). Money is stored as integer cents. Additive — no migration of
-- the tables above. One student per account by default; student_id kept so
-- more can be added later.
-- ─────────────────────────────────────────────────────────────────────────

-- The student (the kid) + the parent-editable reward rule.
CREATE TABLE IF NOT EXISTS math_students (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT 'Star',
  avatar TEXT NOT NULL DEFAULT '🦊',
  grade TEXT NOT NULL DEFAULT 'Year 8',
  block_minutes INTEGER NOT NULL DEFAULT 30,             -- minutes per earning block
  dollars_per_block_cents INTEGER NOT NULL DEFAULT 500,  -- $5 per block
  daily_cap_cents INTEGER NOT NULL DEFAULT 1000,         -- max $10/day from time
  perfect_set_bonus_cents INTEGER NOT NULL DEFAULT 200,  -- $2 for a 5/5 set
  streak_bonus_cents INTEGER NOT NULL DEFAULT 100,       -- $1 for showing up (daily)
  daily_explain_cap INTEGER NOT NULL DEFAULT 15,         -- max "explain more" API calls/day
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_students_user ON math_students(user_id);

-- An imported exam (one screenshot → one pack of questions).
CREATE TABLE IF NOT EXISTS math_exams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'Untitled exam',
  subject TEXT NOT NULL DEFAULT 'Maths',
  grade TEXT NOT NULL DEFAULT 'Year 8',
  source TEXT NOT NULL DEFAULT 'screenshot',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_exams_user ON math_exams(user_id, created_at DESC);

-- A single question + its predefined worked solution (generated offline).
CREATE TABLE IF NOT EXISTS math_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  exam_id INTEGER NOT NULL REFERENCES math_exams(id) ON DELETE CASCADE,
  number INTEGER NOT NULL DEFAULT 0,
  topic TEXT NOT NULL DEFAULT 'General',
  subtopic TEXT NOT NULL DEFAULT '',
  difficulty TEXT NOT NULL DEFAULT 'medium',             -- easy | medium | hard
  answer_type TEXT NOT NULL DEFAULT 'text',              -- numeric | text | mc
  options TEXT NOT NULL DEFAULT '[]',                    -- JSON array (mc only)
  question_text TEXT NOT NULL DEFAULT '',
  correct_answer TEXT NOT NULL DEFAULT '',
  worked_solution TEXT NOT NULL DEFAULT '',              -- detailed teacher explanation
  hint TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',                        -- '' or a base64 data URI (cropped chart)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_questions_exam ON math_questions(user_id, exam_id);
CREATE INDEX IF NOT EXISTS idx_math_questions_topic ON math_questions(user_id, topic);

-- Every answer the kid gives. is_correct NULL = awaiting self-confirm.
CREATE TABLE IF NOT EXISTS math_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  question_id INTEGER NOT NULL REFERENCES math_questions(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL,
  given_answer TEXT NOT NULL DEFAULT '',
  is_correct INTEGER,                                    -- 1 | 0 | NULL (pending)
  marked_by TEXT NOT NULL DEFAULT 'auto',               -- auto | self
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_attempts_student ON math_attempts(user_id, student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_math_attempts_question ON math_attempts(user_id, question_id);

-- One practice session per day; accrues time, counts and earnings.
CREATE TABLE IF NOT EXISTS math_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  day TEXT NOT NULL,                                     -- YYYY-MM-DD (local)
  active_seconds INTEGER NOT NULL DEFAULT 0,
  questions_attempted INTEGER NOT NULL DEFAULT 0,
  questions_correct INTEGER NOT NULL DEFAULT 0,
  earned_cents INTEGER NOT NULL DEFAULT 0,               -- time-based earnings credited so far
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_math_sessions_day ON math_sessions(user_id, student_id, day);

-- Wallet is the SUM over this ledger (never a stored mutable total).
CREATE TABLE IF NOT EXISTS math_wallet_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                                    -- earn | bonus | streak | redeem | adjust
  amount_cents INTEGER NOT NULL,                         -- signed (earn +, redeem -)
  reason TEXT NOT NULL DEFAULT '',
  ref_type TEXT NOT NULL DEFAULT '',
  ref_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_ledger_student ON math_wallet_ledger(user_id, student_id, created_at DESC);

-- Rewards catalogue (parent-managed).
CREATE TABLE IF NOT EXISTS math_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER,
  name TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '🎁',
  cost_cents INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_rewards_user ON math_rewards(user_id, active);

-- Redemption requests → parent approves/denies.
CREATE TABLE IF NOT EXISTS math_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  reward_id INTEGER,
  name TEXT NOT NULL DEFAULT '',
  cost_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'requested',             -- requested | approved | denied | fulfilled
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_math_redemptions_user ON math_redemptions(user_id, status);

-- Earned achievements. UNIQUE keeps awards idempotent.
CREATE TABLE IF NOT EXISTS math_badges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  emoji TEXT NOT NULL DEFAULT '🏅',
  earned_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, student_id, code)
);

-- Daily counter that bounds the only metered endpoint (/api/math/explain).
CREATE TABLE IF NOT EXISTS math_explain_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  student_id INTEGER NOT NULL,
  question_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_math_explain_day ON math_explain_log(user_id, student_id, day);
