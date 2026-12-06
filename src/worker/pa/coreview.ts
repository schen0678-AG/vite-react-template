// Co-review duty of the Solar Domain Expert (REQ-006 phase 5, FEA-061).
//
// When another agent (an /agent-mcp token such as pa-inbox) creates or changes
// a solar action or requirement, it is checked against the decisions Steven
// stated to the Solar Domain Expert (its knowledge base points whose `from`
// starts with "Steven"). A conflict is left as a review flag with the reason;
// the item itself is never changed. Steven's own writes (chat, /mcp, website)
// are not reviewed: they are his decisions.
//
// The review runs after the agent's write has succeeded (ctx.waitUntil), so it
// never slows down or breaks that write. Cost: a keyword prefilter skips
// everything that is not about solar, then one small Claude call per item,
// recorded in chat_usage like every other model call. Co-review is a duty of
// the agent template, not a skill, so it is not gated on the approved list.

import type Anthropic from "@anthropic-ai/sdk";
import { parse } from "yaml";
import { parseAgentDefinition } from "./agents";
import type { ChatClient } from "./chat";
import { checkSensitive } from "./sensitive";
import { SHEET_AGENT } from "./sheets";
import { WriteError } from "./writes";

export type ReviewTargetType = "action" | "node";
// Open flags are read with the item itself (queries.ts getNode / listActions).
export interface ReviewTarget {
  type: ReviewTargetType;
  id: number;
}

/** What the agent pool writes that co-review looks at. */
export interface AgentWrite {
  caller: string;
  target: ReviewTarget;
}

const SOLAR =
  /\b(?:solar|pv|photovoltaics?|batter(?:y|ies)|bess|c&i|c and i|commercial and industrial|inverters?|kwp?|kwh|mwh?|rooftop|feed-in|vpp|up ?power|energy storage|peak demand)\b|\d\s?(?:kw|kwh|kwp|mw|mwh)\b/i;

/** True when the text is about solar, batteries, C&I or a known solar customer. */
export function isSolarRelated(text: string, customers: string[] = []): boolean {
  if (SOLAR.test(text)) return true;
  const lower = text.toLowerCase();
  return customers.some((c) => c.trim().length >= 3 && lower.includes(c.trim().toLowerCase()));
}

interface Decision {
  point: string;
  from: string;
}

/** Steven's stated decisions: knowledge base points he gave (not web research). */
export function decisionsOf(pointsYaml: string | null | undefined): Decision[] {
  if (!pointsYaml) return [];
  try {
    const data = parse(pointsYaml) as { points?: { point?: unknown; from?: unknown }[] } | null;
    return (Array.isArray(data?.points) ? data.points : [])
      .filter((p) => typeof p?.point === "string" && typeof p?.from === "string" && /^steven\b/i.test(p.from))
      .map((p) => ({ point: String(p.point), from: String(p.from) }));
  } catch {
    return [];
  }
}

const REVIEW_TOOL: Anthropic.Tool = {
  name: "report_review",
  description: "Report whether the item conflicts with one of Steven's earlier decisions.",
  input_schema: {
    type: "object",
    properties: {
      conflict: { type: "boolean" },
      reason: { type: "string", description: "One or two sentences: what in the item goes against the decision" },
      decision_point: { type: "string", description: "The earlier decision it conflicts with, quoted exactly from the list" },
    },
    required: ["conflict"],
  },
};

export function reviewPrompt(decisions: Decision[]): string {
  return `You are the Solar Domain Expert co-reviewing an item another agent just wrote into Steven's Agentlytics.
Steven's earlier solar decisions:
${decisions.map((d, i) => `${i + 1}. ${d.point} (${d.from})`).join("\n")}

Decide whether the item clearly goes against one of these decisions. Only a real conflict counts: a different topic,
missing detail or a mere risk is not a conflict. Call report_review once. When there is a conflict, quote the decision
exactly as decision_point and give the reason in one or two plain English sentences (no personal or account data).`;
}

interface TargetRow {
  code: string;
  title: string;
  summary: string;
  detail_yaml: string;
  type?: string;
}

async function loadTarget(db: D1Database, userId: string, t: ReviewTarget): Promise<TargetRow | null> {
  if (t.type === "action") {
    return db
      .prepare("SELECT code, title, summary, detail_yaml FROM actions WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, t.id)
      .first<TargetRow>();
  }
  return db
    .prepare("SELECT code, title, summary, detail_yaml, type FROM nodes WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
    .bind(userId, t.id)
    .first<TargetRow>();
}

export interface CoReviewOptions {
  db: D1Database;
  userId: string;
  write: AgentWrite;
  client: ChatClient;
  model: string;
  recordUsage: (model: string, usage: Anthropic.Usage) => Promise<void>;
}

export type CoReviewResult = { reviewed: false; why: string } | { reviewed: true; flagged: boolean; flag_id?: number };

/** Reviews one agent-written item; leaves a flag when it conflicts with an earlier decision. */
export async function coReview(opts: CoReviewOptions): Promise<CoReviewResult> {
  const { db, userId, write } = opts;
  if (write.caller === SHEET_AGENT) return { reviewed: false, why: "own write" };
  const agent = await db
    .prepare(
      `SELECT a.id, a.enabled, a.definition_yaml, m.points_yaml FROM agents a LEFT JOIN agent_memory m ON m.agent_id = a.id
       WHERE a.user_id = ? AND a.name = ?`,
    )
    .bind(userId, SHEET_AGENT)
    .first<{ id: number; enabled: number; definition_yaml: string | null; points_yaml: string | null }>();
  if (!agent || !agent.enabled || !parseAgentDefinition(agent.definition_yaml).ok) return { reviewed: false, why: "no solar expert" };
  const decisions = decisionsOf(agent.points_yaml);
  if (!decisions.length) return { reviewed: false, why: "no decisions" };

  const row = await loadTarget(db, userId, write.target);
  if (!row) return { reviewed: false, why: "not found" };
  if (write.target.type === "node" && row.type !== "requirement") return { reviewed: false, why: "not a requirement" };
  const customers = (
    await db.prepare("SELECT customer FROM customer_sheets WHERE user_id = ? AND deleted_at IS NULL").bind(userId).all<{ customer: string }>()
  ).results.map((r) => r.customer);
  const text = `${row.title}\n${row.summary}\n${row.detail_yaml}`;
  if (!isSolarRelated(text, customers)) return { reviewed: false, why: "not solar" };

  const stream = opts.client.messages.stream({
    model: opts.model,
    max_tokens: 1000,
    system: [{ type: "text", text: reviewPrompt(decisions) }],
    tools: [REVIEW_TOOL],
    tool_choice: { type: "tool", name: REVIEW_TOOL.name },
    messages: [
      {
        role: "user",
        content: `Item ${row.code}, written by agent ${write.caller}:\nTitle: ${row.title}\nSummary: ${row.summary || "(none)"}\nDetail:\n${row.detail_yaml || "(none)"}`,
      },
    ],
  });
  const message = await stream.finalMessage();
  await opts.recordUsage(opts.model, message.usage);
  const use = message.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === REVIEW_TOOL.name);
  const verdict = (use?.input ?? {}) as { conflict?: unknown; reason?: unknown; decision_point?: unknown };
  if (verdict.conflict !== true) return { reviewed: true, flagged: false };
  const reason = String(verdict.reason ?? "").trim().slice(0, 600);
  const quoted = String(verdict.decision_point ?? "").trim();
  const decision = decisions.find((d) => d.point === quoted) ?? decisions.find((d) => quoted && d.point.toLowerCase().includes(quoted.toLowerCase()));
  if (!reason || !decision) return { reviewed: true, flagged: false };
  if (checkSensitive("reason", reason).length) return { reviewed: true, flagged: false };

  const open = await db
    .prepare("SELECT id FROM review_flags WHERE user_id = ? AND target_type = ? AND target_id = ? AND decision_point = ? AND status = 'open'")
    .bind(userId, write.target.type, write.target.id, decision.point)
    .first<{ id: number }>();
  if (open) return { reviewed: true, flagged: true, flag_id: open.id };
  const inserted = await db
    .prepare(
      `INSERT INTO review_flags (user_id, agent_id, target_type, target_id, reason, decision_point, raised_by)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(userId, agent.id, write.target.type, write.target.id, reason, decision.point, write.caller)
    .first<{ id: number }>();
  return { reviewed: true, flagged: true, flag_id: inserted!.id };
}

/* ── Reads and Steven's dismiss ─────────────────────────────── */

/** Every flag with the code and title of its item, newest first. */
export async function listFlags(db: D1Database, userId: string, status: "open" | "dismissed" | "all" = "open") {
  const rows = (
    await db
      .prepare(
        `SELECT f.id, f.target_type, f.target_id, f.reason, f.decision_point, f.raised_by, f.status, f.created_at, f.decided_at,
                COALESCE(a.code, n.code) AS code, COALESCE(a.title, n.title) AS title
         FROM review_flags f
         LEFT JOIN actions a ON f.target_type = 'action' AND a.id = f.target_id AND a.user_id = f.user_id
         LEFT JOIN nodes n ON f.target_type = 'node' AND n.id = f.target_id AND n.user_id = f.user_id
         WHERE f.user_id = ? AND (? = 'all' OR f.status = ?)
         ORDER BY f.id DESC`,
      )
      .bind(userId, status, status)
      .all()
  ).results;
  return { flags: rows };
}

/** Steven only (website route): the flag is closed; the item is untouched. */
export async function dismissFlag(db: D1Database, userId: string, id: number) {
  const res = await db
    .prepare("UPDATE review_flags SET status = 'dismissed', decided_at = datetime('now') WHERE user_id = ? AND id = ? AND status = 'open'")
    .bind(userId, id)
    .run();
  if (!res.meta.changes) throw new WriteError(`Not found: open flag ${id}`);
  return { dismissed: id };
}
