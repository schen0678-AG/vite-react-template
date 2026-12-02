// Shared data models for the Maths Practice feature. Mirrors the JSON returned
// by the /api/math/* worker routes. Money is always integer cents.

export interface MathStudent {
  id: number;
  name: string;
  avatar: string;
  grade: string;
  block_minutes: number;
  dollars_per_block_cents: number;
  daily_cap_cents: number;
  perfect_set_bonus_cents: number;
  streak_bonus_cents: number;
  daily_explain_cap: number;
}

export type AnswerType = "numeric" | "text" | "mc";

// A question as served to the kid during practice — NO answer/solution.
export interface PracticeQuestion {
  id: number;
  number: number;
  topic: string;
  subtopic: string;
  difficulty: string;
  answer_type: AnswerType;
  options: string[];
  question_text: string;
  image: string; // "" or a base64 data URI
}

export type CheckResult = "correct" | "incorrect" | "ambiguous";

// A reviewed question at the 5-question checkpoint — reveals the answer.
export interface CheckpointItem {
  questionId: number;
  attemptId: number;
  topic: string;
  questionText: string;
  givenAnswer: string;
  correctAnswer: string;
  workedSolution: string;
  image: string;
  result: CheckResult;
}

export interface TodaySummary {
  activeSeconds: number;
  attempted: number;
  correct: number;
  pct: number;
  earnedTodayCents: number;
  capCents: number;
  walletCents: number;
  streakDays: number;
  topicsToday: string[];
  dailyFocusTopic: string | null;
  hasQuestions: boolean;
}

export interface SessionStart {
  sessionId: number;
  earnedTodayCents: number;
  capCents: number;
  walletCents: number;
  dailyFocusTopic: string | null;
  streakDays: number;
  gotStreakBonus: boolean;
  streakBonusCents: number;
}

export interface TopicStat {
  topic: string;
  attempts: number;
  correct: number;
  accuracy: number;
}

export interface Badge {
  code: string;
  name: string;
  emoji: string;
  earned_at?: string;
}

export interface Profile {
  student: { name: string; avatar: string; grade: string };
  totals: { attempted: number; correct: number; accuracy: number };
  topics: TopicStat[];
  strengths: string[];
  weakPoints: { topic: string; accuracy: number; attempts: number }[];
  recentMistakes: {
    topic: string;
    question_text: string;
    given_answer: string;
    correct_answer: string;
    created_at: string;
  }[];
  badges: Badge[];
  streakDays: number;
}

export interface LedgerEntry {
  id: number;
  kind: string;
  amount_cents: number;
  reason: string;
  created_at: string;
}

export interface Reward {
  id: number;
  name: string;
  emoji: string;
  cost_cents: number;
  description: string;
  active: number;
}

export interface Redemption {
  id: number;
  name: string;
  cost_cents: number;
  status: string;
  created_at: string;
  decided_at: string | null;
}

export interface ExamRow {
  id: number;
  title: string;
  subject: string;
  grade: string;
  question_count: number;
  created_at: string;
}

/* ── shared UI helpers ─────────────────────────────────────── */

export const aud = (cents: number): string =>
  (cents / 100).toLocaleString("en-AU", { style: "currency", currency: "AUD" });

export function localDay(): string {
  const d = new Date();
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60_000);
  return local.toISOString().slice(0, 10);
}

export function fmtDuration(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}m ${s}s`;
}
