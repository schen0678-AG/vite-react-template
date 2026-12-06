// Customer communication sheet (REQ-006 phase 4, FEA-060): Skill 1 of the
// Solar Domain Expert. One sheet per customer, filled from chat notes, emails
// and call summaries; every item is confirmed or still unknown, and the unknown
// items plus the extra open questions form the customer questionnaire.
//
// Agent paths (the PA assistant's routed note, the @mention turn, the
// /agent-mcp tool for pa-inbox) all go through applySheetUpdate, which refuses
// unless the customer-sheet skill is on solar-expert's approved list (FEA-058).
// Steven's own website edits (editSheet) are not gated. Nothing here sends
// anything: the questionnaire is shown to Steven, who sends it himself.

import { parseDocument, parse } from "yaml";
import { z } from "zod";
import { checkSensitive } from "./sensitive";
import { assertSkillApproved, sydneyDate } from "./skills";
import { ToolError } from "./tools";
import { validateData, type FieldError } from "./validate";
import { WriteError } from "./writes";

export const SHEET_SKILL = "customer-sheet";
export const SHEET_AGENT = "solar-expert";
/** Most items one update may carry. */
export const MAX_ITEMS_PER_UPDATE = 15;
/** Marks an item Steven changed on the website; agents never downgrade it. */
export const STEVEN_EDIT = "Steven (edited)";

export const SECTIONS = [
  "site_industry",
  "energy_use_bill",
  "roof_space",
  "operating_hours",
  "goals",
  "concerns",
  "decision_makers",
  "stage",
] as const;
export type Section = (typeof SECTIONS)[number];

export const SECTION_LABELS: Record<Section, string> = {
  site_industry: "Site and industry",
  energy_use_bill: "Energy use and bill",
  roof_space: "Roof and space",
  operating_hours: "Operating hours",
  goals: "Goals",
  concerns: "Concerns",
  decision_makers: "Decision makers",
  stage: "Stage",
};

export interface SheetItem {
  topic: string;
  point?: string;
  status: "confirmed" | "unknown";
  question?: string;
  from: string;
  date: string;
}

export interface Sheet {
  customer: string;
  sections: Record<Section, SheetItem[]>;
  open_questions: string[];
}

export interface SheetItemInput {
  section: Section;
  topic: string;
  point?: string;
  status: "confirmed" | "unknown";
  question?: string;
}

export interface SheetUpdate {
  customer: string;
  items?: SheetItemInput[];
  open_questions?: string[];
}

export interface QuestionnaireEntry {
  section: Section | "other";
  label: string;
  question: string;
}

/* ── Pure helpers ──────────────────────────────────────────── */

const SUFFIX = /\b(pty\.?\s*ltd\.?|pty\.?|ltd\.?|limited|inc\.?|llc|co\.?)$/i;

/** "Acme Cold Storage Pty Ltd" and "acme  cold storage" share one key. */
export function customerKey(name: string): string {
  let k = name.trim().replace(/\s+/g, " ").replace(/[.,]+$/, "");
  for (let i = 0; i < 2; i++) k = k.replace(SUFFIX, "").trim().replace(/[,]+$/, "").trim();
  return k.toLowerCase();
}

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

export function emptySheet(customer: string): Sheet {
  return {
    customer: customer.trim(),
    sections: Object.fromEntries(SECTIONS.map((s) => [s, []])) as unknown as Sheet["sections"],
    open_questions: [],
  };
}

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/** Schema + personal data checks. Decision makers are roles, never contact details. */
export function checkSheet(sheet: Sheet): FieldError[] {
  const valid = validateData("customer_sheet", sheet);
  const errors: FieldError[] = valid.ok ? [] : [...valid.errors];
  checkSensitive("sheet", sheet, errors);
  const scan = (field: string, v: unknown) => {
    if (typeof v === "string" && EMAIL.test(v)) {
      errors.push({ field, reason: "looks like an email address — store the person's role, keep contact details in Contacts" });
    }
  };
  scan("customer", sheet.customer);
  for (const s of SECTIONS) {
    (sheet.sections?.[s] ?? []).forEach((it, i) => {
      scan(`sections.${s}[${i}].point`, it.point);
      scan(`sections.${s}[${i}].question`, it.question);
    });
  }
  (sheet.open_questions ?? []).forEach((q, i) => scan(`open_questions[${i}]`, q));
  for (const s of SECTIONS) {
    (sheet.sections?.[s] ?? []).forEach((it, i) => {
      if (it.status === "confirmed" && !it.point?.trim()) errors.push({ field: `sections.${s}[${i}].point`, reason: "a confirmed item needs its point" });
    });
  }
  return errors;
}

function throwIfErrors(errors: FieldError[]) {
  if (errors.length) throw new WriteError(`Validation failed: ${errors.map((e) => `${e.field}: ${e.reason}`).join("; ")}`, errors);
}

const clean = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")) as T;

/**
 * Merges an update into a sheet. An item is matched by section + topic: a
 * newer input replaces it (its from and date move on), an unknown item becomes
 * confirmed when the fact arrives, and a confirmed item is never downgraded to
 * unknown by an agent. Open questions are appended once each.
 */
export function mergeSheet(sheet: Sheet, update: SheetUpdate, from: string, date: string): { sheet: Sheet; changed: number } {
  const next: Sheet = structuredClone(sheet);
  let changed = 0;
  for (const input of update.items ?? []) {
    if (!SECTIONS.includes(input.section)) {
      throw new WriteError(`Validation failed: unknown section ${input.section}`, [{ field: "items.section", reason: `one of ${SECTIONS.join(", ")}` }]);
    }
    const list = next.sections[input.section];
    const item: SheetItem = clean({
      topic: input.topic.trim(),
      point: input.point?.trim(),
      status: input.status,
      question: input.status === "unknown" ? input.question?.trim() || `Could you tell us about your ${input.topic.trim()}?` : undefined,
      from,
      date,
    });
    const i = list.findIndex((x) => norm(x.topic) === norm(item.topic));
    if (i < 0) {
      list.push(item);
      changed++;
    } else if (!(item.status === "unknown" && list[i].status === "confirmed")) {
      const same = list[i].status === item.status && (list[i].point ?? "") === (item.point ?? "") && (list[i].question ?? "") === (item.question ?? "");
      if (!same) {
        list[i] = item;
        changed++;
      }
    }
  }
  const seen = new Set(next.open_questions.map(norm));
  for (const q of update.open_questions ?? []) {
    const t = q.trim();
    if (!t || seen.has(norm(t))) continue;
    seen.add(norm(t));
    next.open_questions.push(t);
    changed++;
  }
  return { sheet: next, changed };
}

/** The customer questionnaire: every unknown item's question, then the extra open questions. */
export function questionnaire(sheet: Sheet): QuestionnaireEntry[] {
  const out: QuestionnaireEntry[] = [];
  for (const s of SECTIONS) {
    for (const it of sheet.sections[s] ?? []) {
      if (it.status === "unknown") out.push({ section: s, label: SECTION_LABELS[s], question: it.question ?? `Could you tell us about your ${it.topic}?` });
    }
  }
  for (const q of sheet.open_questions ?? []) out.push({ section: "other", label: "Other questions", question: q });
  return out;
}

/** Plain-text questionnaire Steven copies or puts in an Outbox draft. */
export function questionnaireText(sheet: Sheet): string {
  const entries = questionnaire(sheet);
  if (!entries.length) return "";
  const lines: string[] = [];
  let label = "";
  let n = 0;
  for (const e of entries) {
    if (e.label !== label) {
      if (lines.length) lines.push("");
      lines.push(e.label);
      label = e.label;
    }
    lines.push(`${++n}. ${e.question}`);
  }
  return lines.join("\n");
}

/* ── Storage ───────────────────────────────────────────────── */

interface SheetRow {
  id: number;
  agent_id: number;
  customer: string;
  customer_key: string;
  sheet_yaml: string;
  created_at: string;
  updated_at: string;
}

function sheetOf(row: SheetRow): Sheet {
  const data = (parse(row.sheet_yaml) ?? {}) as Partial<Sheet>;
  const base = emptySheet(data.customer ?? row.customer);
  for (const s of SECTIONS) base.sections[s] = data.sections?.[s] ?? [];
  base.open_questions = data.open_questions ?? [];
  return base;
}

const toYaml = (sheet: Sheet) => parseDocument("").createNode(sheet).toString();

function counts(sheet: Sheet) {
  let confirmed = 0;
  let unknown = 0;
  for (const s of SECTIONS) for (const it of sheet.sections[s]) it.status === "confirmed" ? confirmed++ : unknown++;
  return { confirmed, unknown, open_questions: unknown + sheet.open_questions.length };
}

async function agentId(db: D1Database, userId: string, name: string): Promise<number> {
  const row = await db.prepare("SELECT id FROM agents WHERE user_id = ? AND name = ?").bind(userId, name).first<{ id: number }>();
  if (!row) throw new ToolError(`Not found: agent ${name}`);
  return row.id;
}

/** Sheet summaries, newest first. */
export async function listSheets(db: D1Database, userId: string) {
  const rows = (
    await db
      .prepare(
        `SELECT s.*, (SELECT g.id FROM presale_guides g WHERE g.customer_sheet_id = s.id AND g.user_id = s.user_id AND g.deleted_at IS NULL) AS guide_id
         FROM customer_sheets s WHERE s.user_id = ? AND s.deleted_at IS NULL ORDER BY s.updated_at DESC, s.id DESC`,
      )
      .bind(userId)
      .all<SheetRow & { guide_id: number | null }>()
  ).results;
  return {
    sheets: rows.map((r) => ({ id: r.id, customer: r.customer, updated_at: r.updated_at, guide_id: r.guide_id, ...counts(sheetOf(r)) })),
  };
}

async function loadRow(db: D1Database, userId: string, id: number): Promise<SheetRow> {
  const row = await db
    .prepare("SELECT * FROM customer_sheets WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
    .bind(userId, id)
    .first<SheetRow>();
  if (!row) throw new WriteError(`Not found: customer sheet ${id}`);
  return row;
}

function view(row: SheetRow) {
  const sheet = sheetOf(row);
  return {
    id: row.id,
    customer: row.customer,
    updated_at: row.updated_at,
    sheet,
    ...counts(sheet),
    questionnaire: questionnaire(sheet),
    questionnaire_text: questionnaireText(sheet),
  };
}

/** One sheet with its questionnaire (what Steven sees when he opens it). */
export async function getSheet(db: D1Database, userId: string, id: number) {
  return view(await loadRow(db, userId, id));
}

/**
 * The skill itself: fills or updates one customer's sheet from a new input.
 * Refused ("Missing skill") unless customer-sheet is approved for solar-expert.
 * Creates the sheet on the first input about a customer.
 */
export async function applySheetUpdate(
  db: D1Database,
  userId: string,
  update: SheetUpdate,
  from: string,
  today = sydneyDate(),
) {
  await assertSkillApproved(db, userId, SHEET_AGENT, SHEET_SKILL);
  const customer = typeof update?.customer === "string" ? update.customer.trim().replace(/\s+/g, " ") : "";
  const key = customerKey(customer);
  if (!key) throw new WriteError("Validation failed: customer is required", [{ field: "customer", reason: "required: the business name" }]);
  const items = update.items ?? [];
  if (!items.length && !(update.open_questions ?? []).length) {
    throw new WriteError("Validation failed: nothing to record", [{ field: "items", reason: "give at least one item or open question" }]);
  }
  if (items.length > MAX_ITEMS_PER_UPDATE) {
    throw new WriteError(`Validation failed: at most ${MAX_ITEMS_PER_UPDATE} items per update`, [{ field: "items", reason: `at most ${MAX_ITEMS_PER_UPDATE}` }]);
  }
  const agent = await agentId(db, userId, SHEET_AGENT);

  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await db
      .prepare("SELECT * FROM customer_sheets WHERE user_id = ? AND agent_id = ? AND customer_key = ? AND deleted_at IS NULL")
      .bind(userId, agent, key)
      .first<SheetRow>();
    const current = row ? sheetOf(row) : emptySheet(customer);
    const { sheet, changed } = mergeSheet(current, { ...update, customer }, from, today);
    throwIfErrors(checkSheet(sheet));
    if (row && !changed) return { ...view(row), created: false, changed: 0 };
    const yaml = toYaml(sheet);
    if (!row) {
      const inserted = await db
        .prepare(
          `INSERT INTO customer_sheets (user_id, agent_id, customer, customer_key, sheet_yaml) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING RETURNING id`,
        )
        .bind(userId, agent, customer, key, yaml)
        .first<{ id: number }>();
      if (inserted) return { ...view(await loadRow(db, userId, inserted.id)), created: true, changed };
      continue; // created meanwhile: merge into it
    }
    const res = await db
      .prepare("UPDATE customer_sheets SET sheet_yaml = ?, updated_at = datetime('now') WHERE id = ? AND sheet_yaml = ?")
      .bind(yaml, row.id, row.sheet_yaml)
      .run();
    if (res.meta.changes) return { ...view(await loadRow(db, userId, row.id)), created: false, changed };
  }
  throw new ToolError("The customer sheet changed meanwhile — try again");
}

/**
 * Steven's edit on the website: the whole sheet is replaced (validated). Items
 * he changed or added are marked "Steven (edited)" with today's date.
 */
export async function editSheet(db: D1Database, userId: string, id: number, input: unknown, today = sydneyDate()) {
  const row = await loadRow(db, userId, id);
  const before = sheetOf(row);
  const raw = (input && typeof input === "object" ? (input as { sheet?: unknown }).sheet ?? input : {}) as Partial<Sheet>;
  const sheet = emptySheet(typeof raw.customer === "string" && raw.customer.trim() ? raw.customer : before.customer);
  for (const s of SECTIONS) {
    const list = Array.isArray(raw.sections?.[s]) ? (raw.sections![s] as SheetItem[]) : [];
    sheet.sections[s] = list.map((it) => {
      const old = before.sections[s].find((x) => norm(x.topic) === norm(String(it?.topic ?? "")));
      const same =
        old && old.status === it?.status && (old.point ?? "") === (it?.point ?? "") && (old.question ?? "") === (it?.question ?? "");
      return same ? old : clean({ topic: it?.topic, point: it?.point, status: it?.status, question: it?.question, from: STEVEN_EDIT, date: today });
    });
  }
  sheet.open_questions = Array.isArray(raw.open_questions) ? raw.open_questions.map((q) => String(q).trim()).filter(Boolean) : [];
  throwIfErrors(checkSheet(sheet));
  const key = customerKey(sheet.customer);
  try {
    await db
      .prepare("UPDATE customer_sheets SET customer = ?, customer_key = ?, sheet_yaml = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(sheet.customer, key, toYaml(sheet), row.id)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) throw new WriteError(`Validation failed: another sheet is already named ${sheet.customer}`, [{ field: "customer", reason: "already used by another sheet" }]);
    throw err;
  }
  return view(await loadRow(db, userId, row.id));
}

export async function deleteSheet(db: D1Database, userId: string, id: number) {
  const row = await loadRow(db, userId, id);
  await db.prepare("UPDATE customer_sheets SET deleted_at = datetime('now') WHERE id = ?").bind(row.id).run();
  return { deleted: row.id };
}

/* ── Tool input (shared by the chat, the @mention turn and /agent-mcp) ── */

export const SHEET_TOOL_DESCRIPTION =
  "Customer communication sheet (approved skill customer-sheet of solar-expert): record what a message says about one " +
  "customer (a business) in that customer's sheet. Sections: site_industry, energy_use_bill, roof_space, operating_hours, " +
  "goals, concerns, decision_makers, stage. Each item: a short topic (e.g. monthly bill, roof area), status confirmed with " +
  "the distilled point, or status unknown with a customer-facing question for what is still missing. Decision makers are " +
  "roles (e.g. CFO approves), never names or contact details. Distilled English points only, no personal or account " +
  "data. Never sends anything. Refused unless Steven approved the skill.";

export const SHEET_INPUT_SCHEMA = {
  type: "object",
  properties: {
    customer: { type: "string", description: "The customer's business name" },
    items: {
      type: "array",
      maxItems: MAX_ITEMS_PER_UPDATE,
      items: {
        type: "object",
        properties: {
          section: { type: "string", enum: [...SECTIONS] },
          topic: { type: "string", description: "Short label, e.g. monthly bill" },
          point: { type: "string", description: "The distilled fact (confirmed items)" },
          status: { type: "string", enum: ["confirmed", "unknown"] },
          question: { type: "string", description: "Customer-facing question (unknown items)" },
        },
        required: ["section", "topic", "status"],
      },
    },
    open_questions: { type: "array", items: { type: "string" }, description: "Other questions for the customer" },
  },
  required: ["customer"],
} as const;

/** The same input as a zod shape (the @mention run_skill and /agent-mcp). */
export const sheetShape = z.object({
  customer: z.string().min(1).describe("The customer's business name"),
  items: z
    .array(
      z.object({
        section: z.enum(SECTIONS),
        topic: z.string().min(1).describe("Short label, e.g. monthly bill"),
        point: z.string().optional().describe("The distilled fact (confirmed items)"),
        status: z.enum(["confirmed", "unknown"]),
        question: z.string().optional().describe("Customer-facing question (unknown items)"),
      }),
    )
    .max(MAX_ITEMS_PER_UPDATE)
    .optional(),
  open_questions: z.array(z.string()).optional().describe("Other questions for the customer"),
});
