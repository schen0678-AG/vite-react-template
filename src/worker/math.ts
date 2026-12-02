// Maths Practice — all /api/math/* routes. Mounted from index.ts via
// registerMathRoutes(app). Auth is already handled by the global googleAuth()
// middleware; every handler scopes by userId = c.get("user").sub.
//
// TOKEN BUDGET: only /api/math/explain hits the Claude API (cheap haiku, tiny
// prompt, hard daily cap). Everything else is pure D1 / SQL — zero tokens.

import type { Hono } from "hono";
import Anthropic from "@anthropic-ai/sdk";
import type { AuthedVars } from "./auth";
import { gradeAnswer, type AnswerType } from "./mathGrade";

type App = Hono<{ Bindings: Env; Variables: AuthedVars }>;

const EXPLAIN_MODEL = "claude-haiku-4-5-20251001";
const MAX_IMAGE_CHARS = 700_000; // ~500KB base64 per cropped chart

interface MathStudent {
  id: number;
  user_id: string;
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

/* ── small helpers ─────────────────────────────────────────── */

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}
function prevDay(day: string): string {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function safeDay(day: unknown): string {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : utcToday();
}

async function getOrCreateStudent(db: D1Database, userId: string): Promise<MathStudent> {
  const existing = await db
    .prepare("SELECT * FROM math_students WHERE user_id = ? ORDER BY id LIMIT 1")
    .bind(userId)
    .first<MathStudent>();
  if (existing) return existing;
  const created = await db
    .prepare("INSERT INTO math_students (user_id) VALUES (?) RETURNING *")
    .bind(userId)
    .first<MathStudent>();
  return created as MathStudent;
}

async function walletBalance(db: D1Database, userId: string, studentId: number): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(amount_cents), 0) AS bal FROM math_wallet_ledger WHERE user_id = ? AND student_id = ?")
    .bind(userId, studentId)
    .first<{ bal: number }>();
  return row?.bal ?? 0;
}

async function awardLedger(
  db: D1Database,
  userId: string,
  studentId: number,
  kind: string,
  amountCents: number,
  reason: string,
  refType = "",
  refId: number | null = null,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO math_wallet_ledger (user_id, student_id, kind, amount_cents, reason, ref_type, ref_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(userId, studentId, kind, amountCents, reason, refType, refId)
    .run();
}

interface Badge { code: string; name: string; emoji: string; }
async function awardBadge(db: D1Database, userId: string, studentId: number, b: Badge): Promise<boolean> {
  const res = await db
    .prepare("INSERT OR IGNORE INTO math_badges (user_id, student_id, code, name, emoji) VALUES (?, ?, ?, ?, ?)")
    .bind(userId, studentId, b.code, b.name, b.emoji)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

interface TopicStat { topic: string; attempts: number; correct: number; accuracy: number; }
async function topicStats(db: D1Database, userId: string, studentId: number): Promise<TopicStat[]> {
  const { results } = await db
    .prepare(
      `SELECT q.topic AS topic,
              COUNT(*) AS attempts,
              SUM(CASE WHEN a.is_correct = 1 THEN 1 ELSE 0 END) AS correct
         FROM math_attempts a
         JOIN math_questions q ON q.id = a.question_id
        WHERE a.user_id = ? AND a.student_id = ? AND a.is_correct IS NOT NULL
        GROUP BY q.topic`,
    )
    .bind(userId, studentId)
    .all<{ topic: string; attempts: number; correct: number }>();
  return results.map((r) => ({
    topic: r.topic,
    attempts: r.attempts,
    correct: r.correct,
    accuracy: r.attempts > 0 ? r.correct / r.attempts : 0,
  }));
}

async function dailyFocusTopic(db: D1Database, userId: string, studentId: number): Promise<string | null> {
  const stats = await topicStats(db, userId, studentId);
  const seen = stats.filter((s) => s.attempts >= 2);
  if (seen.length > 0) {
    seen.sort((a, b) => a.accuracy - b.accuracy || a.attempts - b.attempts);
    return seen[0].topic;
  }
  // No history yet → pick the topic with the most questions in the bank.
  const row = await db
    .prepare(
      "SELECT topic, COUNT(*) AS n FROM math_questions WHERE user_id = ? GROUP BY topic ORDER BY n DESC LIMIT 1",
    )
    .bind(userId)
    .first<{ topic: string }>();
  return row?.topic ?? null;
}

async function computeStreak(db: D1Database, userId: string, studentId: number, today: string): Promise<number> {
  const { results } = await db
    .prepare(
      "SELECT DISTINCT day FROM math_sessions WHERE user_id = ? AND student_id = ? AND (active_seconds > 0 OR questions_attempted > 0)",
    )
    .bind(userId, studentId)
    .all<{ day: string }>();
  const set = new Set(results.map((r) => r.day));
  let cursor = today;
  if (!set.has(cursor)) cursor = prevDay(cursor); // let the streak stand until end of day
  let streak = 0;
  while (set.has(cursor)) {
    streak++;
    cursor = prevDay(cursor);
  }
  return streak;
}

// Award cumulative "solved" + streak badges. Returns newly-earned badges.
async function refreshMilestoneBadges(
  db: D1Database, userId: string, studentId: number, today: string,
): Promise<Badge[]> {
  const totals = await db
    .prepare("SELECT SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct FROM math_attempts WHERE user_id = ? AND student_id = ?")
    .bind(userId, studentId)
    .first<{ correct: number }>();
  const solved = totals?.correct ?? 0;
  const streak = await computeStreak(db, userId, studentId, today);

  const candidates: Badge[] = [];
  if (solved >= 1) candidates.push({ code: "first_solve", name: "First Solve", emoji: "🌟" });
  if (solved >= 25) candidates.push({ code: "solved_25", name: "25 Solved", emoji: "🥉" });
  if (solved >= 50) candidates.push({ code: "solved_50", name: "50 Solved", emoji: "🥈" });
  if (solved >= 100) candidates.push({ code: "solved_100", name: "100 Solved", emoji: "🥇" });
  if (streak >= 3) candidates.push({ code: "streak_3", name: "3-Day Streak", emoji: "🔥" });
  if (streak >= 7) candidates.push({ code: "streak_7", name: "7-Day Streak", emoji: "🚀" });

  const earned: Badge[] = [];
  for (const b of candidates) {
    if (await awardBadge(db, userId, studentId, b)) earned.push(b);
  }
  return earned;
}

/* ── routes ────────────────────────────────────────────────── */

export function registerMathRoutes(app: App): void {
  /* Student + settings ----------------------------------------------------- */

  app.get("/api/math/student", async (c) => {
    const userId = c.get("user").sub;
    const student = await getOrCreateStudent(c.env.DB, userId);
    return c.json(student);
  });

  app.patch("/api/math/student", async (c) => {
    const userId = c.get("user").sub;
    const student = await getOrCreateStudent(c.env.DB, userId);
    const body = await c.req.json<Partial<MathStudent>>();

    const stringFields = ["name", "avatar", "grade"] as const;
    const intFields = [
      "block_minutes", "dollars_per_block_cents", "daily_cap_cents",
      "perfect_set_bonus_cents", "streak_bonus_cents", "daily_explain_cap",
    ] as const;

    const sets: string[] = [];
    const vals: (string | number)[] = [];
    for (const f of stringFields) {
      if (typeof body[f] === "string") { sets.push(`${f} = ?`); vals.push(body[f] as string); }
    }
    for (const f of intFields) {
      if (typeof body[f] === "number" && Number.isFinite(body[f])) {
        sets.push(`${f} = ?`); vals.push(Math.max(0, Math.round(body[f] as number)));
      }
    }
    if (sets.length === 0) return c.json(student);

    vals.push(student.id, userId);
    const updated = await c.env.DB
      .prepare(`UPDATE math_students SET ${sets.join(", ")} WHERE id = ? AND user_id = ? RETURNING *`)
      .bind(...vals)
      .first<MathStudent>();
    return c.json(updated);
  });

  /* Exam bank -------------------------------------------------------------- */

  app.post("/api/math/exams/import", async (c) => {
    const userId = c.get("user").sub;
    interface PackQ {
      number?: number; topic?: string; subtopic?: string; difficulty?: string;
      answer_type?: string; options?: string[]; question_text?: string;
      correct_answer?: string; worked_solution?: string; hint?: string; image?: string;
    }
    interface Pack { title?: string; subject?: string; grade?: string; questions?: PackQ[]; }
    let pack: Pack;
    try {
      pack = await c.req.json<Pack>();
    } catch {
      return c.json({ error: "Body is not valid JSON." }, 400);
    }
    if (!pack || !Array.isArray(pack.questions) || pack.questions.length === 0) {
      return c.json({ error: "Exam pack must have a non-empty questions array." }, 400);
    }
    for (const q of pack.questions) {
      if (q.image && q.image.length > MAX_IMAGE_CHARS) {
        return c.json({ error: `A question image is too large (max ~500KB). Question ${q.number ?? "?"}.` }, 400);
      }
    }

    const exam = await c.env.DB
      .prepare("INSERT INTO math_exams (user_id, title, subject, grade) VALUES (?, ?, ?, ?) RETURNING id")
      .bind(userId, pack.title || "Untitled exam", pack.subject || "Maths", pack.grade || "Year 8")
      .first<{ id: number }>();
    const examId = exam!.id;

    const stmt = c.env.DB.prepare(
      `INSERT INTO math_questions
         (user_id, exam_id, number, topic, subtopic, difficulty, answer_type, options,
          question_text, correct_answer, worked_solution, hint, image)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const batch = pack.questions.map((q, i) =>
      stmt.bind(
        userId,
        examId,
        typeof q.number === "number" ? q.number : i + 1,
        (q.topic || "General").slice(0, 60),
        (q.subtopic || "").slice(0, 120),
        ["easy", "medium", "hard"].includes(q.difficulty || "") ? q.difficulty : "medium",
        ["numeric", "text", "mc"].includes(q.answer_type || "") ? q.answer_type : "text",
        JSON.stringify(Array.isArray(q.options) ? q.options : []),
        q.question_text || "",
        q.correct_answer || "",
        q.worked_solution || "",
        q.hint || "",
        q.image || "",
      ),
    );
    await c.env.DB.batch(batch);

    const student = await getOrCreateStudent(c.env.DB, userId);
    await awardBadge(c.env.DB, userId, student.id, { code: "first_exam", name: "First Exam Imported", emoji: "📚" });

    return c.json({ examId, count: pack.questions.length });
  });

  app.get("/api/math/exams", async (c) => {
    const userId = c.get("user").sub;
    const { results } = await c.env.DB
      .prepare(
        `SELECT e.id, e.title, e.subject, e.grade, e.created_at,
                COUNT(q.id) AS question_count
           FROM math_exams e
           LEFT JOIN math_questions q ON q.exam_id = e.id
          WHERE e.user_id = ?
          GROUP BY e.id
          ORDER BY e.created_at DESC`,
      )
      .bind(userId)
      .all();
    return c.json(results);
  });

  app.delete("/api/math/exams/:id", async (c) => {
    const userId = c.get("user").sub;
    const id = Number(c.req.param("id"));
    await c.env.DB.prepare("DELETE FROM math_questions WHERE exam_id = ? AND user_id = ?").bind(id, userId).run();
    const res = await c.env.DB.prepare("DELETE FROM math_exams WHERE id = ? AND user_id = ?").bind(id, userId).run();
    return c.json({ ok: true, changes: res.meta.changes ?? 0 });
  });

  /* Practice session + timer ---------------------------------------------- */

  app.post("/api/math/session/start", async (c) => {
    const userId = c.get("user").sub;
    const { day } = await c.req.json<{ day?: string }>().catch(() => ({ day: undefined }));
    const today = safeDay(day);
    const student = await getOrCreateStudent(c.env.DB, userId);

    let session = await c.env.DB
      .prepare("SELECT * FROM math_sessions WHERE user_id = ? AND student_id = ? AND day = ? ORDER BY id LIMIT 1")
      .bind(userId, student.id, today)
      .first<{ id: number; active_seconds: number; earned_cents: number }>();

    let gotStreakBonus = false;
    if (!session) {
      session = await c.env.DB
        .prepare("INSERT INTO math_sessions (user_id, student_id, day) VALUES (?, ?, ?) RETURNING *")
        .bind(userId, student.id, today)
        .first<{ id: number; active_seconds: number; earned_cents: number }>();
      // First practice of the day → daily show-up / streak bonus (once/day).
      if (student.streak_bonus_cents > 0) {
        await awardLedger(c.env.DB, userId, student.id, "streak", student.streak_bonus_cents, "Daily practice bonus", "day");
        gotStreakBonus = true;
      }
    }

    const focus = await dailyFocusTopic(c.env.DB, userId, student.id);
    const streakDays = await computeStreak(c.env.DB, userId, student.id, today);
    return c.json({
      sessionId: session!.id,
      earnedTodayCents: session!.earned_cents,
      capCents: student.daily_cap_cents,
      walletCents: await walletBalance(c.env.DB, userId, student.id),
      dailyFocusTopic: focus,
      streakDays,
      gotStreakBonus,
      streakBonusCents: gotStreakBonus ? student.streak_bonus_cents : 0,
    });
  });

  app.post("/api/math/session/heartbeat", async (c) => {
    const userId = c.get("user").sub;
    const { sessionId, deltaSeconds } = await c.req.json<{ sessionId: number; deltaSeconds: number }>();
    const student = await getOrCreateStudent(c.env.DB, userId);
    const session = await c.env.DB
      .prepare("SELECT * FROM math_sessions WHERE id = ? AND user_id = ?")
      .bind(sessionId, userId)
      .first<{ id: number; active_seconds: number; earned_cents: number }>();
    if (!session) return c.json({ error: "Session not found" }, 404);

    const delta = Math.max(0, Math.min(60, Math.round(deltaSeconds || 0))); // clamp runaway
    const newActive = session.active_seconds + delta;

    const blockSeconds = Math.max(1, student.block_minutes * 60);
    const blocks = Math.floor(newActive / blockSeconds);
    let gross = blocks * student.dollars_per_block_cents;
    if (gross > student.daily_cap_cents) gross = student.daily_cap_cents;
    const earnDelta = gross - session.earned_cents;
    if (earnDelta > 0) {
      await awardLedger(c.env.DB, userId, student.id, "earn", earnDelta, "Practice time reward", "session", session.id);
    }
    await c.env.DB
      .prepare("UPDATE math_sessions SET active_seconds = ?, earned_cents = ? WHERE id = ? AND user_id = ?")
      .bind(newActive, gross, session.id, userId)
      .run();

    return c.json({
      activeSeconds: newActive,
      earnedTodayCents: gross,
      capCents: student.daily_cap_cents,
      walletCents: await walletBalance(c.env.DB, userId, student.id),
      justEarnedCents: earnDelta > 0 ? earnDelta : 0,
    });
  });

  /* Serve the next batch (never reveals answers) -------------------------- */

  app.get("/api/math/next", async (c) => {
    const userId = c.get("user").sub;
    const count = Math.max(1, Math.min(10, Number(c.req.query("count")) || 5));
    const student = await getOrCreateStudent(c.env.DB, userId);

    const { results: questions } = await c.env.DB
      .prepare(
        `SELECT id, number, topic, subtopic, difficulty, answer_type, options, question_text, image
           FROM math_questions WHERE user_id = ?`,
      )
      .bind(userId)
      .all<{ id: number; topic: string; options: string; [k: string]: unknown }>();
    if (questions.length === 0) return c.json({ questions: [], dailyFocusTopic: null });

    // Latest result per question + topic accuracy, for weak-first weighting.
    const { results: attempts } = await c.env.DB
      .prepare(
        "SELECT question_id, is_correct FROM math_attempts WHERE user_id = ? AND student_id = ? ORDER BY id",
      )
      .bind(userId, student.id)
      .all<{ question_id: number; is_correct: number | null }>();
    const lastResult = new Map<number, number | null>();
    for (const a of attempts) lastResult.set(a.question_id, a.is_correct);

    const stats = await topicStats(c.env.DB, userId, student.id);
    const topicAcc = new Map(stats.map((s) => [s.topic, s.accuracy]));
    const focus = await dailyFocusTopic(c.env.DB, userId, student.id);

    const scored = questions.map((q) => {
      let score = 1;
      if (!lastResult.has(q.id)) score += 2;            // unseen → prioritise
      else if (lastResult.get(q.id) !== 1) score += 1.5; // last wrong / pending
      const acc = topicAcc.get(q.topic);
      if (acc !== undefined && acc < 0.6) score += 1;    // weak topic
      if (focus && q.topic === focus) score += 0.6;      // daily focus
      score += Math.random() * 0.5;                      // variety
      return { q, score };
    });
    scored.sort((a, b) => b.score - a.score);

    const picked = scored.slice(0, count).map(({ q }) => ({
      id: q.id,
      number: q.number,
      topic: q.topic,
      subtopic: q.subtopic,
      difficulty: q.difficulty,
      answer_type: q.answer_type,
      options: safeParseArray(q.options as string),
      question_text: q.question_text,
      image: q.image,
    }));
    return c.json({ questions: picked, dailyFocusTopic: focus });
  });

  /* Submit an answer (auto-graded, but UI hides result until checkpoint) --- */

  app.post("/api/math/answer", async (c) => {
    const userId = c.get("user").sub;
    const { sessionId, questionId, givenAnswer } = await c.req.json<{
      sessionId: number; questionId: number; givenAnswer: string;
    }>();
    const student = await getOrCreateStudent(c.env.DB, userId);
    const q = await c.env.DB
      .prepare("SELECT correct_answer, answer_type FROM math_questions WHERE id = ? AND user_id = ?")
      .bind(questionId, userId)
      .first<{ correct_answer: string; answer_type: AnswerType }>();
    if (!q) return c.json({ error: "Question not found" }, 404);

    const result = gradeAnswer(givenAnswer || "", q.correct_answer, q.answer_type);
    const isCorrect = result === "correct" ? 1 : result === "incorrect" ? 0 : null;

    const attempt = await c.env.DB
      .prepare(
        "INSERT INTO math_attempts (user_id, student_id, question_id, session_id, given_answer, is_correct, marked_by) VALUES (?, ?, ?, ?, ?, ?, 'auto') RETURNING id",
      )
      .bind(userId, student.id, questionId, sessionId, givenAnswer || "", isCorrect)
      .first<{ id: number }>();

    await c.env.DB
      .prepare(
        "UPDATE math_sessions SET questions_attempted = questions_attempted + 1, questions_correct = questions_correct + ? WHERE id = ? AND user_id = ?",
      )
      .bind(isCorrect === 1 ? 1 : 0, sessionId, userId)
      .run();

    // Return only the attempt id — NOT whether she got it right.
    return c.json({ attemptId: attempt!.id });
  });

  /* Checkpoint review (reveals answers + solutions for the batch) ---------- */

  app.post("/api/math/checkpoint", async (c) => {
    const userId = c.get("user").sub;
    const { sessionId, questionIds } = await c.req.json<{ sessionId: number; questionIds: number[] }>();
    const ids = Array.isArray(questionIds) ? questionIds : [];
    const out = [];
    for (const questionId of ids) {
      const row = await c.env.DB
        .prepare(
          `SELECT a.id AS attempt_id, a.given_answer, a.is_correct,
                  q.question_text, q.correct_answer, q.worked_solution, q.image, q.topic
             FROM math_attempts a
             JOIN math_questions q ON q.id = a.question_id
            WHERE a.user_id = ? AND a.session_id = ? AND a.question_id = ?
            ORDER BY a.id DESC LIMIT 1`,
        )
        .bind(userId, sessionId, questionId)
        .first<{
          attempt_id: number; given_answer: string; is_correct: number | null;
          question_text: string; correct_answer: string; worked_solution: string; image: string; topic: string;
        }>();
      if (!row) continue;
      out.push({
        questionId,
        attemptId: row.attempt_id,
        topic: row.topic,
        questionText: row.question_text,
        givenAnswer: row.given_answer,
        correctAnswer: row.correct_answer,
        workedSolution: row.worked_solution,
        image: row.image,
        result: row.is_correct === 1 ? "correct" : row.is_correct === 0 ? "incorrect" : "ambiguous",
      });
    }
    return c.json({ items: out });
  });

  /* Self-confirm an ambiguous answer -------------------------------------- */

  app.post("/api/math/mark", async (c) => {
    const userId = c.get("user").sub;
    const { attemptId, isCorrect } = await c.req.json<{ attemptId: number; isCorrect: boolean }>();
    const attempt = await c.env.DB
      .prepare("SELECT id, session_id, is_correct FROM math_attempts WHERE id = ? AND user_id = ?")
      .bind(attemptId, userId)
      .first<{ id: number; session_id: number; is_correct: number | null }>();
    if (!attempt) return c.json({ error: "Attempt not found" }, 404);
    if (attempt.is_correct !== null) return c.json({ ok: true, alreadyMarked: true });

    const val = isCorrect ? 1 : 0;
    await c.env.DB
      .prepare("UPDATE math_attempts SET is_correct = ?, marked_by = 'self' WHERE id = ? AND user_id = ?")
      .bind(val, attemptId, userId)
      .run();
    if (val === 1) {
      await c.env.DB
        .prepare("UPDATE math_sessions SET questions_correct = questions_correct + 1 WHERE id = ? AND user_id = ?")
        .bind(attempt.session_id, userId)
        .run();
    }
    return c.json({ ok: true });
  });

  /* Complete a 5-set: perfect bonus + milestone badges -------------------- */

  app.post("/api/math/set/complete", async (c) => {
    const userId = c.get("user").sub;
    const { sessionId, questionIds, day } = await c.req.json<{
      sessionId: number; questionIds: number[]; day?: string;
    }>();
    const today = safeDay(day);
    const student = await getOrCreateStudent(c.env.DB, userId);
    const ids = Array.isArray(questionIds) ? questionIds : [];

    // Load the latest attempt per question in this session.
    const rows: { attempt_id: number; is_correct: number | null }[] = [];
    for (const qid of ids) {
      const r = await c.env.DB
        .prepare("SELECT id AS attempt_id, is_correct FROM math_attempts WHERE user_id = ? AND session_id = ? AND question_id = ? ORDER BY id DESC LIMIT 1")
        .bind(userId, sessionId, qid)
        .first<{ attempt_id: number; is_correct: number | null }>();
      if (r) rows.push(r);
    }

    let perfect = false;
    let bonusCents = 0;
    if (rows.length === ids.length && ids.length > 0 && rows.every((r) => r.is_correct === 1)) {
      perfect = true;
      const refId = Math.max(...rows.map((r) => r.attempt_id)); // stable key for this set
      const exists = await c.env.DB
        .prepare("SELECT id FROM math_wallet_ledger WHERE user_id = ? AND student_id = ? AND ref_type = 'perfect_set' AND ref_id = ?")
        .bind(userId, student.id, refId)
        .first<{ id: number }>();
      if (!exists && student.perfect_set_bonus_cents > 0) {
        await awardLedger(c.env.DB, userId, student.id, "bonus", student.perfect_set_bonus_cents, "Perfect set (5/5)", "perfect_set", refId);
        bonusCents = student.perfect_set_bonus_cents;
      }
      await awardBadge(c.env.DB, userId, student.id, { code: "perfect_set", name: "Perfect Set", emoji: "💯" });
    }

    const newBadges = await refreshMilestoneBadges(c.env.DB, userId, student.id, today);
    return c.json({
      perfect,
      bonusCents,
      walletCents: await walletBalance(c.env.DB, userId, student.id),
      newBadges: (perfect ? [{ code: "perfect_set", name: "Perfect Set", emoji: "💯" }] : []).concat(newBadges),
    });
  });

  /* The ONLY metered endpoint — capped "explain more" ---------------------- */

  app.post("/api/math/explain", async (c) => {
    const userId = c.get("user").sub;
    const { questionId, question, day } = await c.req.json<{ questionId: number; question: string; day?: string }>();
    const today = safeDay(day);
    const student = await getOrCreateStudent(c.env.DB, userId);

    const used = await c.env.DB
      .prepare("SELECT COUNT(*) AS n FROM math_explain_log WHERE user_id = ? AND student_id = ? AND day = ?")
      .bind(userId, student.id, today)
      .first<{ n: number }>();
    const usedN = used?.n ?? 0;
    if (usedN >= student.daily_explain_cap) {
      return c.json({ error: "You've used all your extra-help questions for today. Try again tomorrow!", capReached: true }, 429);
    }

    const q = await c.env.DB
      .prepare("SELECT question_text, correct_answer, worked_solution FROM math_questions WHERE id = ? AND user_id = ?")
      .bind(questionId, userId)
      .first<{ question_text: string; correct_answer: string; worked_solution: string }>();
    if (!q) return c.json({ error: "Question not found" }, 404);

    const studentQuestion = (question || "").toString().slice(0, 500);

    const system =
      "You are a warm, patient, experienced Year 8 maths teacher helping one student one-on-one. " +
      "You are given a maths question, its correct answer, the worked solution she was already shown, " +
      "and the specific thing she is confused about. Explain ONLY that point, in simple, encouraging " +
      "language, using one small concrete example if it helps. Do not introduce new questions or " +
      "unrelated topics. Keep it short — a few sentences. Address her kindly.";
    const userMsg =
      `Question:\n${q.question_text}\n\n` +
      `Correct answer: ${q.correct_answer}\n\n` +
      `The worked solution she already saw:\n${q.worked_solution}\n\n` +
      `What she is confused about:\n${studentQuestion}`;

    try {
      const client = new Anthropic({ apiKey: c.env.ANTHROPIC_API_KEY });
      const msg = await client.messages.create({
        model: EXPLAIN_MODEL,
        max_tokens: 400,
        system,
        messages: [{ role: "user", content: userMsg }],
      });
      const answer = msg.content[0]?.type === "text" ? msg.content[0].text : "";

      await c.env.DB
        .prepare("INSERT INTO math_explain_log (user_id, student_id, question_id, day) VALUES (?, ?, ?, ?)")
        .bind(userId, student.id, questionId, today)
        .run();

      return c.json({ answer, remaining: Math.max(0, student.daily_explain_cap - usedN - 1) });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not get help right now.";
      return c.json({ error: message }, 500);
    }
  });

  /* Wallet + rewards ------------------------------------------------------- */

  app.get("/api/math/wallet", async (c) => {
    const userId = c.get("user").sub;
    const student = await getOrCreateStudent(c.env.DB, userId);
    const { results: ledger } = await c.env.DB
      .prepare("SELECT id, kind, amount_cents, reason, created_at FROM math_wallet_ledger WHERE user_id = ? AND student_id = ? ORDER BY id DESC LIMIT 50")
      .bind(userId, student.id)
      .all();
    return c.json({ balanceCents: await walletBalance(c.env.DB, userId, student.id), ledger });
  });

  app.get("/api/math/rewards", async (c) => {
    const userId = c.get("user").sub;
    const { results } = await c.env.DB
      .prepare("SELECT id, name, emoji, cost_cents, description, active FROM math_rewards WHERE user_id = ? ORDER BY cost_cents ASC")
      .bind(userId)
      .all();
    return c.json(results);
  });

  app.post("/api/math/rewards", async (c) => {
    const userId = c.get("user").sub;
    const student = await getOrCreateStudent(c.env.DB, userId);
    const { name, emoji, cost_cents, description } = await c.req.json<{
      name: string; emoji?: string; cost_cents: number; description?: string;
    }>();
    if (!name || typeof cost_cents !== "number") return c.json({ error: "name and cost_cents required" }, 400);
    const row = await c.env.DB
      .prepare("INSERT INTO math_rewards (user_id, student_id, name, emoji, cost_cents, description) VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
      .bind(userId, student.id, name.slice(0, 80), (emoji || "🎁").slice(0, 8), Math.max(0, Math.round(cost_cents)), (description || "").slice(0, 300))
      .first();
    return c.json(row);
  });

  app.delete("/api/math/rewards/:id", async (c) => {
    const userId = c.get("user").sub;
    const id = Number(c.req.param("id"));
    const res = await c.env.DB.prepare("DELETE FROM math_rewards WHERE id = ? AND user_id = ?").bind(id, userId).run();
    return c.json({ ok: true, changes: res.meta.changes ?? 0 });
  });

  app.post("/api/math/redeem", async (c) => {
    const userId = c.get("user").sub;
    const { rewardId } = await c.req.json<{ rewardId: number }>();
    const student = await getOrCreateStudent(c.env.DB, userId);
    const reward = await c.env.DB
      .prepare("SELECT id, name, cost_cents FROM math_rewards WHERE id = ? AND user_id = ? AND active = 1")
      .bind(rewardId, userId)
      .first<{ id: number; name: string; cost_cents: number }>();
    if (!reward) return c.json({ error: "Reward not found" }, 404);

    const balance = await walletBalance(c.env.DB, userId, student.id);
    if (balance < reward.cost_cents) {
      return c.json({ error: "Not enough saved yet — keep practising!", shortfallCents: reward.cost_cents - balance }, 400);
    }
    const row = await c.env.DB
      .prepare("INSERT INTO math_redemptions (user_id, student_id, reward_id, name, cost_cents, status) VALUES (?, ?, ?, ?, ?, 'requested') RETURNING *")
      .bind(userId, student.id, reward.id, reward.name, reward.cost_cents)
      .first();
    return c.json(row);
  });

  app.get("/api/math/redemptions", async (c) => {
    const userId = c.get("user").sub;
    const { results } = await c.env.DB
      .prepare("SELECT id, name, cost_cents, status, created_at, decided_at FROM math_redemptions WHERE user_id = ? ORDER BY id DESC LIMIT 50")
      .bind(userId)
      .all();
    return c.json(results);
  });

  app.post("/api/math/redemptions/:id/decide", async (c) => {
    const userId = c.get("user").sub;
    const id = Number(c.req.param("id"));
    const { approve } = await c.req.json<{ approve: boolean }>();
    const student = await getOrCreateStudent(c.env.DB, userId);
    const red = await c.env.DB
      .prepare("SELECT id, name, cost_cents, status FROM math_redemptions WHERE id = ? AND user_id = ?")
      .bind(id, userId)
      .first<{ id: number; name: string; cost_cents: number; status: string }>();
    if (!red) return c.json({ error: "Redemption not found" }, 404);
    if (red.status !== "requested") return c.json({ error: "Already decided" }, 400);

    if (approve) {
      const balance = await walletBalance(c.env.DB, userId, student.id);
      if (balance < red.cost_cents) return c.json({ error: "Balance too low to approve now." }, 400);
      await awardLedger(c.env.DB, userId, student.id, "redeem", -red.cost_cents, `Redeemed: ${red.name}`, "redemption", red.id);
      await c.env.DB.prepare("UPDATE math_redemptions SET status = 'approved', decided_at = datetime('now') WHERE id = ? AND user_id = ?").bind(id, userId).run();
    } else {
      await c.env.DB.prepare("UPDATE math_redemptions SET status = 'denied', decided_at = datetime('now') WHERE id = ? AND user_id = ?").bind(id, userId).run();
    }
    return c.json({ ok: true, walletCents: await walletBalance(c.env.DB, userId, student.id) });
  });

  /* Profile + daily summary (pure SQL, zero tokens) ----------------------- */

  app.get("/api/math/profile", async (c) => {
    const userId = c.get("user").sub;
    const student = await getOrCreateStudent(c.env.DB, userId);
    const stats = (await topicStats(c.env.DB, userId, student.id)).sort((a, b) => b.attempts - a.attempts);

    const strengths = stats.filter((s) => s.attempts >= 3 && s.accuracy >= 0.8).map((s) => s.topic);
    const weakPoints = stats
      .filter((s) => s.attempts >= 2 && s.accuracy < 0.6)
      .sort((a, b) => a.accuracy - b.accuracy)
      .map((s) => ({ topic: s.topic, accuracy: s.accuracy, attempts: s.attempts }));

    const { results: mistakes } = await c.env.DB
      .prepare(
        `SELECT q.topic, q.question_text, a.given_answer, q.correct_answer, a.created_at
           FROM math_attempts a JOIN math_questions q ON q.id = a.question_id
          WHERE a.user_id = ? AND a.student_id = ? AND a.is_correct = 0
          ORDER BY a.id DESC LIMIT 8`,
      )
      .bind(userId, student.id)
      .all();

    const totals = await c.env.DB
      .prepare("SELECT COUNT(*) AS attempted, SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct FROM math_attempts WHERE user_id = ? AND student_id = ? AND is_correct IS NOT NULL")
      .bind(userId, student.id)
      .first<{ attempted: number; correct: number }>();

    const { results: badges } = await c.env.DB
      .prepare("SELECT code, name, emoji, earned_at FROM math_badges WHERE user_id = ? AND student_id = ? ORDER BY earned_at DESC")
      .bind(userId, student.id)
      .all();

    const streakDays = await computeStreak(c.env.DB, userId, student.id, utcToday());

    return c.json({
      student: { name: student.name, avatar: student.avatar, grade: student.grade },
      totals: {
        attempted: totals?.attempted ?? 0,
        correct: totals?.correct ?? 0,
        accuracy: totals && totals.attempted ? (totals.correct ?? 0) / totals.attempted : 0,
      },
      topics: stats,
      strengths,
      weakPoints,
      recentMistakes: mistakes,
      badges,
      streakDays,
    });
  });

  app.get("/api/math/summary/today", async (c) => {
    const userId = c.get("user").sub;
    const today = safeDay(c.req.query("day"));
    const student = await getOrCreateStudent(c.env.DB, userId);

    const session = await c.env.DB
      .prepare("SELECT active_seconds, questions_attempted, questions_correct, earned_cents FROM math_sessions WHERE user_id = ? AND student_id = ? AND day = ? ORDER BY id LIMIT 1")
      .bind(userId, student.id, today)
      .first<{ active_seconds: number; questions_attempted: number; questions_correct: number; earned_cents: number }>();

    const { results: topicsToday } = await c.env.DB
      .prepare(
        `SELECT DISTINCT q.topic FROM math_attempts a
           JOIN math_questions q ON q.id = a.question_id
           JOIN math_sessions s ON s.id = a.session_id
          WHERE a.user_id = ? AND a.student_id = ? AND s.day = ?`,
      )
      .bind(userId, student.id, today)
      .all<{ topic: string }>();

    const attempted = session?.questions_attempted ?? 0;
    const correct = session?.questions_correct ?? 0;
    return c.json({
      activeSeconds: session?.active_seconds ?? 0,
      attempted,
      correct,
      pct: attempted ? correct / attempted : 0,
      earnedTodayCents: session?.earned_cents ?? 0,
      capCents: student.daily_cap_cents,
      walletCents: await walletBalance(c.env.DB, userId, student.id),
      streakDays: await computeStreak(c.env.DB, userId, student.id, today),
      topicsToday: topicsToday.map((t) => t.topic),
      dailyFocusTopic: await dailyFocusTopic(c.env.DB, userId, student.id),
      hasQuestions:
        ((await c.env.DB.prepare("SELECT COUNT(*) AS n FROM math_questions WHERE user_id = ?").bind(userId).first<{ n: number }>())?.n ?? 0) > 0,
    });
  });
}

function safeParseArray(s: string): string[] {
  try {
    const p = JSON.parse(s);
    return Array.isArray(p) ? p.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
