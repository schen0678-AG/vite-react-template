// Pre-sale benefit and solution guide (REQ-006 phase 5, FEA-061): Skill 2 of
// the Solar Domain Expert. Before a customer meeting Steven asks
// "@Solar Expert prepare the pre-sale guide for <customer>"; the agent reads
// the customer's sheet, the industry scenario and its knowledge base
// (get_guide_inputs), then writes one guide through run_skill. The guide is
// shown as a web page and downloaded as Word in Steven's browser; nothing here
// sends it anywhere.
//
// Boundaries enforced on every write: the presale-guide skill must be approved
// (FEA-058 gate); every benefit names its basis and anything resting on an
// unknown is an assumption; prices, rates, payback, saving percentages and
// contract terms are refused unless Steven gave that figure in his request
// (checkGuideFigures); personal and account data is refused (checkSensitive).

import { parse, parseDocument } from "yaml";
import { z } from "zod";
import { checkSensitive } from "./sensitive";
import { SECTIONS, SHEET_AGENT, customerKey, getSheet, type Sheet } from "./sheets";
import { assertSkillApproved, sydneyDate } from "./skills";
import { ToolError } from "./tools";
import { validateData, type FieldError } from "./validate";
import { WriteError } from "./writes";

export const GUIDE_SKILL = "presale-guide";
export const GUIDE_AREAS = ["savings", "backup", "peak-demand", "sustainability", "other"] as const;
export const GUIDE_BASES = ["sheet", "memory", "steven", "assumption"] as const;
export type GuideArea = (typeof GUIDE_AREAS)[number];
export type GuideBasis = (typeof GUIDE_BASES)[number];

export interface GuideBenefit {
  area: GuideArea;
  point: string;
  basis: GuideBasis;
}

export interface Guide {
  customer: string;
  format: "web" | "word";
  situation: string;
  scenario: string;
  solution: string;
  benefits: GuideBenefit[];
  assumptions: string[];
  questions_to_confirm: string[];
  sources: string[];
  date: string;
}

export type GuideInput = Partial<Omit<Guide, "date">> & { customer: string };

/* ── Figures guard ─────────────────────────────────────────── */

type FigureKind = "price" | "rate" | "payback" | "percentage" | "contract term";

// Rates, payback and contract terms are commitments: only Steven can supply
// them. Money amounts and percentages may also repeat a confirmed fact from
// the customer's own sheet (e.g. "a bill of about $9k a month").
const FIGURES: { kind: FigureKind; re: RegExp }[] = [
  { kind: "rate", re: /\d+(?:\.\d+)?\s?(?:c|cents?|¢)\s?(?:\/|per)\s?k?wh\b/gi },
  { kind: "rate", re: /\$\s?\d+(?:\.\d+)?\s?(?:\/|per)\s?(?:kwh|kw|mwh|kva)\b/gi },
  { kind: "payback", re: /\b(?:payback|pay back|pays for itself|roi|irr|return on investment)\b[^.;\n\d]{0,40}\d+(?:\.\d+)?\s?(?:%|years?|yrs?|months?)?/gi },
  { kind: "payback", re: /\b\d+(?:\.\d+)?[\s-]?(?:years?|yrs?)\s?(?:payback|pay back|roi)\b/gi },
  { kind: "contract term", re: /\b\d+[\s-]?(?:years?|yrs?)\s?(?:warranty|contract|term|ppa|lease|agreement)\b/gi },
  { kind: "contract term", re: /\b(?:warranty|contract|ppa|lease|agreement)\b[^.;\n\d]{0,30}\d+[\s-]?(?:years?|yrs?)\b/gi },
  { kind: "price", re: /(?:A\$|US\$|AU\$|\$|\baud\s?)\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|million|thousand)?\b/gi },
  { kind: "price", re: /\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|aud)\b/gi },
  { kind: "percentage", re: /\b\d+(?:\.\d+)?\s?(?:%|per\s?cent)/gi },
];

const squash = (s: string) => s.toLowerCase().replace(/[\s-]+/g, "");

/** The committed-looking figures in a text: price, rate, payback, percentage, contract term. */
export function findFigures(text: string): { kind: FigureKind; text: string }[] {
  const out: { kind: FigureKind; text: string }[] = [];
  const taken: [number, number][] = [];
  for (const { kind, re } of FIGURES) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (taken.some(([a, b]) => start < b && end > a)) continue; // already caught by a stricter kind
      taken.push([start, end]);
      out.push({ kind, text: m[0].trim() });
    }
  }
  return out;
}

/** Each figure must be one Steven gave (in his request), or a money/percentage fact from the sheet. */
export function checkGuideFigures(guide: Pick<Guide, "situation" | "scenario" | "solution" | "benefits" | "assumptions" | "questions_to_confirm">, requestText: string, sheetFacts = ""): FieldError[] {
  const fromSteven = squash(requestText);
  const fromSheet = squash(sheetFacts);
  const errors: FieldError[] = [];
  const check = (field: string, text: string | undefined, basis?: GuideBasis) => {
    if (!text) return;
    for (const f of findFigures(text)) {
      const fig = squash(f.text);
      const steven = fromSteven.includes(fig) && (basis === undefined || basis === "steven");
      const sheet = (f.kind === "price" || f.kind === "percentage") && fromSheet.includes(fig) && (basis === undefined || basis === "sheet");
      if (steven || sheet) continue;
      errors.push({
        field,
        reason:
          `contains a ${f.kind} ("${f.text}") that Steven did not supply — no prices, contract terms or committed figures; ` +
          `describe the benefit without the number, or put it under questions_to_confirm` +
          (fromSteven.includes(fig) ? ` (a figure Steven gave needs basis "steven")` : ""),
      });
    }
  };
  check("situation", guide.situation);
  check("scenario", guide.scenario);
  check("solution", guide.solution);
  guide.benefits.forEach((b, i) => check(`benefits[${i}].point`, b.point, b.basis));
  guide.assumptions.forEach((a, i) => check(`assumptions[${i}]`, a));
  return errors;
}

/* ── Checks ────────────────────────────────────────────────── */

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

export function checkGuide(guide: Guide, requestText: string, sheetFacts = ""): FieldError[] {
  const valid = validateData("presale_guide", guide);
  if (!valid.ok) return valid.errors;
  const errors: FieldError[] = [];
  checkSensitive("guide", guide, errors);
  const texts: [string, string][] = [
    ["situation", guide.situation],
    ["scenario", guide.scenario],
    ["solution", guide.solution],
    ...guide.benefits.map((b, i): [string, string] => [`benefits[${i}].point`, b.point]),
  ];
  for (const [field, t] of texts) if (EMAIL.test(t)) errors.push({ field, reason: "looks like an email address — keep contact details in Contacts" });
  if (guide.benefits.some((b) => b.basis === "assumption") && !guide.assumptions.length) {
    errors.push({ field: "assumptions", reason: "a benefit rests on an assumption — list each assumption here" });
  }
  errors.push(...checkGuideFigures(guide, requestText, sheetFacts));
  return errors;
}

function throwIfErrors(errors: FieldError[]) {
  if (errors.length) throw new WriteError(`Validation failed: ${errors.map((e) => `${e.field}: ${e.reason}`).join("; ")}`, errors);
}

/* ── Storage ───────────────────────────────────────────────── */

interface GuideRow {
  id: number;
  agent_id: number;
  customer_sheet_id: number;
  customer: string;
  format: "web" | "word";
  guide_yaml: string;
  created_at: string;
  updated_at: string;
}

const toYaml = (g: Guide) => parseDocument("").createNode(g).toString();

function view(row: GuideRow) {
  return {
    id: row.id,
    customer_sheet_id: row.customer_sheet_id,
    customer: row.customer,
    format: row.format,
    updated_at: row.updated_at,
    url: `/assistant/customers/${row.customer_sheet_id}/guide`,
    guide: parse(row.guide_yaml) as Guide,
  };
}

async function solarAgent(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT id FROM agents WHERE user_id = ? AND name = ?").bind(userId, SHEET_AGENT).first<{ id: number }>();
  if (!row) throw new ToolError(`Not found: agent ${SHEET_AGENT}`);
  return row.id;
}

async function sheetFor(db: D1Database, userId: string, agentId: number, customer: string) {
  const key = customerKey(customer ?? "");
  if (!key) throw new WriteError("Validation failed: customer is required", [{ field: "customer", reason: "required: the business name" }]);
  const row = await db
    .prepare("SELECT id FROM customer_sheets WHERE user_id = ? AND agent_id = ? AND customer_key = ? AND deleted_at IS NULL")
    .bind(userId, agentId, key)
    .first<{ id: number }>();
  if (!row) {
    throw new WriteError(`No customer sheet for ${customer.trim()} — record what is known about the customer first (customer-sheet)`, [
      { field: "customer", reason: "no customer sheet with this name" },
    ]);
  }
  return getSheet(db, userId, row.id);
}

function confirmedFacts(sheet: Sheet): string {
  return SECTIONS.flatMap((s) => sheet.sections[s].filter((i) => i.status === "confirmed").map((i) => i.point ?? "")).join("\n");
}

async function knowledgeBase(db: D1Database, userId: string, agentId: number) {
  const row = await db.prepare("SELECT points_yaml FROM agent_memory WHERE user_id = ? AND agent_id = ?").bind(userId, agentId).first<{ points_yaml: string }>();
  const data = row ? ((parse(row.points_yaml) ?? {}) as { points?: { point: string; from?: string; link?: string }[] }) : {};
  return Array.isArray(data.points) ? data.points : [];
}

/**
 * What the agent reads before writing a guide: the customer's sheet (confirmed
 * and unknown items), its questionnaire and the solar knowledge base.
 * Part of the skill, so gated like the write.
 */
export async function guideInputs(db: D1Database, userId: string, customer: string) {
  await assertSkillApproved(db, userId, SHEET_AGENT, GUIDE_SKILL);
  const agentId = await solarAgent(db, userId);
  const sheet = await sheetFor(db, userId, agentId, customer);
  return {
    customer: sheet.customer,
    sheet: sheet.sheet,
    questionnaire: sheet.questionnaire.map((q) => q.question),
    knowledge_base: await knowledgeBase(db, userId, agentId),
  };
}

const dedupe = (list: string[]) => {
  const seen = new Set<string>();
  return list
    .map((s) => String(s ?? "").trim())
    .filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
};

/**
 * The skill itself: saves the guide for one customer (one current guide per
 * sheet; a new one replaces it). `requestText` is Steven's message for this
 * turn — the only place a price, rate or contract figure may come from.
 */
export async function saveGuide(db: D1Database, userId: string, input: GuideInput, requestText: string, today = sydneyDate()) {
  await assertSkillApproved(db, userId, SHEET_AGENT, GUIDE_SKILL);
  if (!input || typeof input !== "object") throw new WriteError("Validation failed: guide is required", [{ field: "guide", reason: "required" }]);
  const agentId = await solarAgent(db, userId);
  const sheet = await sheetFor(db, userId, agentId, String(input.customer ?? ""));
  const guide: Guide = {
    customer: sheet.customer,
    format: input.format === "word" ? "word" : "web",
    situation: String(input.situation ?? "").trim(),
    scenario: String(input.scenario ?? "").trim(),
    solution: String(input.solution ?? "").trim(),
    benefits: (Array.isArray(input.benefits) ? input.benefits : []).map((b) => ({ area: b?.area, point: String(b?.point ?? "").trim(), basis: b?.basis })),
    assumptions: dedupe(Array.isArray(input.assumptions) ? input.assumptions : []),
    // Steven's questions plus what the sheet still does not know.
    questions_to_confirm: dedupe([...(Array.isArray(input.questions_to_confirm) ? input.questions_to_confirm : []), ...sheet.questionnaire.map((q) => q.question)]).slice(0, 30),
    sources: dedupe(Array.isArray(input.sources) ? input.sources : []),
    date: today,
  };
  throwIfErrors(checkGuide(guide, requestText ?? "", confirmedFacts(sheet.sheet)));

  const yaml = toYaml(guide);
  const existing = await db
    .prepare("SELECT id FROM presale_guides WHERE user_id = ? AND customer_sheet_id = ? AND deleted_at IS NULL")
    .bind(userId, sheet.id)
    .first<{ id: number }>();
  let id: number;
  if (existing) {
    await db
      .prepare("UPDATE presale_guides SET customer = ?, format = ?, guide_yaml = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(guide.customer, guide.format, yaml, existing.id)
      .run();
    id = existing.id;
  } else {
    const inserted = await db
      .prepare("INSERT INTO presale_guides (user_id, agent_id, customer_sheet_id, customer, format, guide_yaml) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(userId, agentId, sheet.id, guide.customer, guide.format, yaml)
      .first<{ id: number }>();
    id = inserted!.id;
  }
  return { ...(await getGuide(db, userId, id)), replaced: Boolean(existing) };
}

async function loadRow(db: D1Database, userId: string, where: string, value: number) {
  const row = await db
    .prepare(`SELECT * FROM presale_guides WHERE user_id = ? AND ${where} = ? AND deleted_at IS NULL`)
    .bind(userId, value)
    .first<GuideRow>();
  if (!row) throw new WriteError(`Not found: pre-sale guide ${value}`);
  return row;
}

export async function getGuide(db: D1Database, userId: string, id: number) {
  return view(await loadRow(db, userId, "id", id));
}

/** The current guide of one customer sheet (the Customers page link). */
export async function getGuideForSheet(db: D1Database, userId: string, sheetId: number) {
  return view(await loadRow(db, userId, "customer_sheet_id", sheetId));
}

export async function listGuides(db: D1Database, userId: string) {
  const rows = (
    await db
      .prepare("SELECT * FROM presale_guides WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC")
      .bind(userId)
      .all<GuideRow>()
  ).results;
  return {
    guides: rows.map((r) => ({
      id: r.id,
      customer_sheet_id: r.customer_sheet_id,
      customer: r.customer,
      format: r.format,
      updated_at: r.updated_at,
      url: `/assistant/customers/${r.customer_sheet_id}/guide`,
    })),
  };
}

export async function deleteGuide(db: D1Database, userId: string, id: number) {
  const row = await loadRow(db, userId, "id", id);
  await db.prepare("UPDATE presale_guides SET deleted_at = datetime('now') WHERE id = ?").bind(row.id).run();
  return { deleted: row.id };
}

/* ── Tool input (the @mention run_skill) ───────────────────── */

export const GUIDE_TOOL_DESCRIPTION =
  "Pre-sale benefit and solution guide (approved skill presale-guide of solar-expert): call get_guide_inputs first, then " +
  "pass `guide`. Match the customer's situation (from its sheet) to an industry scenario and a solution, and explain the " +
  "benefits in the customer's own terms: savings, backup, peak-demand, sustainability. Every benefit names its basis: " +
  "sheet (a confirmed sheet item), memory (your knowledge base), steven (a figure Steven gave in this message) or " +
  "assumption (anything resting on an unknown; list it under assumptions too). No prices, rates, payback, saving " +
  "percentages or contract terms unless Steven gave that exact figure in this message. format: web (default) or word, as " +
  "Steven asked. Never sends anything.";

export const guideShape = z.object({
  customer: z.string().min(1).describe("The customer's business name (must have a customer sheet)"),
  format: z.enum(["web", "word"]).optional().describe("web page (default) or Word, as Steven asked"),
  situation: z.string().min(1).describe("The customer's situation, from the sheet"),
  scenario: z.string().min(1).describe("The industry scenario the customer fits"),
  solution: z.string().min(1).describe("The proposed solution, without any price"),
  benefits: z
    .array(
      z.object({
        area: z.enum(GUIDE_AREAS),
        point: z.string().min(1).describe("The benefit in the customer's terms"),
        basis: z.enum(GUIDE_BASES),
      }),
    )
    .min(1)
    .max(20),
  assumptions: z.array(z.string()).optional().describe("Every assumption the guide rests on"),
  questions_to_confirm: z.array(z.string()).optional().describe("What to confirm with the customer in the meeting"),
  sources: z.array(z.string()).optional().describe("Knowledge base points or links used"),
});
