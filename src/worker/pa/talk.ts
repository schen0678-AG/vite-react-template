// Talking to an agent with @mention (REQ-006 phase 3, FEA-059).
//
// There is one Talk: the chat panel on the website (POST /api/pa/chat). When
// Steven's latest message @mentions an agent ("@Solar Expert …"), that agent
// answers the turn instead of the PA assistant. The agent is built only from
// its seven template fields plus its knowledge base (agent_memory), may search
// the web, and distils what it learns into its knowledge base as points with
// source links. Answering, research and knowledge-base updates are built-in;
// any other work needs an approved skill (FEA-058 gate) — without one it does
// nothing and files a proposal. Without an @mention it posts nothing; facts
// Steven states in its topics are noted silently by the PA assistant
// (note_for_agent in chat.ts), inside the call that already runs.

import Anthropic from "@anthropic-ai/sdk";
import { parse, parseDocument } from "yaml";
import { z } from "zod";
import { parseAgentDefinition, type AgentDefinition } from "./agents";
import type { ChatClient, ChatEvent, ChatTurn } from "./chat";
import { checkSensitive } from "./sensitive";
import { SHEET_AGENT, SHEET_INPUT_SCHEMA, SHEET_SKILL, SHEET_TOOL_DESCRIPTION, applySheetUpdate, sheetShape, type SheetUpdate } from "./sheets";
import { GUIDE_SKILL, GUIDE_TOOL_DESCRIPTION, guideInputs, guideShape, saveGuide, type GuideInput } from "./guides";
import { SkillError, assertSkillApproved, listSkills, proposeSkill, sydneyDate } from "./skills";
import { ToolError } from "./tools";
import { validateData, type FieldError } from "./validate";
import { WriteError } from "./writes";

/** Most points one agent keeps; the oldest are dropped first. */
export const MAX_MEMORY_POINTS = 300;
/** Most points one remember / note call may add. */
export const MAX_POINTS_PER_CALL = 10;
const MAX_ITERATIONS = 8;
const MAX_SEARCHES = 5;
/** Web search price: US$10 per 1,000 searches = 10,000 micro-USD each. */
export const WEB_SEARCH_MICRO_USD = 10_000;

/* ── Agents in the Talk ────────────────────────────────────── */

export interface MemoryPoint {
  point: string;
  from?: string;
  link?: string;
}

export interface TalkAgent {
  id: number;
  name: string;
  description: string;
  enabled: boolean;
  definition: AgentDefinition;
  points: MemoryPoint[];
}

/** What the Talk shows above an agent's reply: its description, else its name. */
export const labelOf = (a: Pick<TalkAgent, "name" | "description">) => a.description.trim() || a.name;

function pointsOf(pointsYaml: string | null | undefined): MemoryPoint[] {
  if (!pointsYaml) return [];
  try {
    const data = parse(pointsYaml) as { points?: unknown } | null;
    return Array.isArray(data?.points) ? (data.points as MemoryPoint[]) : [];
  } catch {
    return [];
  }
}

/** The user's agents that have a valid seven-field definition (enabled or not). */
export async function loadTalkAgents(db: D1Database, userId: string): Promise<TalkAgent[]> {
  const rows = (
    await db
      .prepare(
        `SELECT a.id, a.name, a.description, a.enabled, a.definition_yaml, m.points_yaml
         FROM agents a LEFT JOIN agent_memory m ON m.agent_id = a.id
         WHERE a.user_id = ? ORDER BY a.name`,
      )
      .bind(userId)
      .all<{ id: number; name: string; description: string; enabled: number; definition_yaml: string | null; points_yaml: string | null }>()
  ).results;
  const out: TalkAgent[] = [];
  for (const r of rows) {
    const def = parseAgentDefinition(r.definition_yaml);
    if (!def.ok) continue;
    out.push({
      id: r.id,
      name: r.name,
      description: r.description ?? "",
      enabled: Boolean(r.enabled),
      definition: def.data,
      points: pointsOf(r.points_yaml),
    });
  }
  return out;
}

/**
 * The agent @mentioned in `text`, if any. "@Solar Expert" matches solar-expert
 * (hyphens read as spaces) and "@Solar Domain Expert" its description; case is
 * ignored, the longest match wins and the match must end at a word boundary.
 * An "@" inside a word (an email address) is not a mention.
 */
export function findMention(text: string, agents: TalkAgent[]): TalkAgent | null {
  const labels = agents
    .flatMap((a) => [a.name, a.name.replace(/-/g, " "), a.description].filter((l) => l.trim()).map((l) => ({ a, l: l.trim().toLowerCase() })))
    .sort((x, y) => y.l.length - x.l.length);
  const lower = text.toLowerCase();
  for (let i = lower.indexOf("@"); i >= 0; i = lower.indexOf("@", i + 1)) {
    if (i > 0 && /[\p{L}\p{N}._%+-]/u.test(lower[i - 1])) continue;
    const rest = lower.slice(i + 1);
    for (const { a, l } of labels) {
      if (rest.startsWith(l) && !/[\p{L}\p{N}-]/u.test(rest[l.length] ?? "")) return a;
    }
  }
  return null;
}

/* ── Knowledge base ────────────────────────────────────────── */

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Appends distilled points to an agent's knowledge base: each is validated
 * (schemas/context.schema.json via agent-memory) and checked for personal
 * data; exact duplicates are skipped; the base keeps the newest
 * MAX_MEMORY_POINTS. The write only lands if nobody changed the base since it
 * was read (one retry).
 */
export async function appendMemory(
  db: D1Database,
  userId: string,
  agentId: number,
  points: MemoryPoint[],
): Promise<{ added: number; total: number; dropped: number }> {
  if (!points.length) throw new WriteError("Validation failed: points must not be empty", [{ field: "points", reason: "must not be empty" }]);
  if (points.length > MAX_POINTS_PER_CALL) {
    throw new WriteError(`Validation failed: at most ${MAX_POINTS_PER_CALL} points per call`, [{ field: "points", reason: `at most ${MAX_POINTS_PER_CALL}` }]);
  }
  const clean = points.map((p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== ""))) as MemoryPoint[];
  const valid = validateData("agent_memory", { points: clean });
  const errors: FieldError[] = valid.ok ? [] : valid.errors;
  checkSensitive("points", clean.map((p) => ({ point: p.point, from: p.from })), errors);
  if (errors.length) throw new WriteError(`Validation failed: ${errors.map((e) => `${e.field}: ${e.reason}`).join("; ")}`, errors);

  await db.prepare("INSERT OR IGNORE INTO agent_memory (agent_id, user_id) SELECT id, user_id FROM agents WHERE user_id = ? AND id = ?").bind(userId, agentId).run();
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await db
      .prepare("SELECT points_yaml FROM agent_memory WHERE user_id = ? AND agent_id = ?")
      .bind(userId, agentId)
      .first<{ points_yaml: string }>();
    if (!row) throw new ToolError("Not found: agent knowledge base");
    const current = pointsOf(row.points_yaml);
    const seen = new Set(current.map((p) => norm(p.point)));
    const fresh = clean.filter((p) => {
      const k = norm(p.point);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const all = [...current, ...fresh];
    const dropped = Math.max(0, all.length - MAX_MEMORY_POINTS);
    const kept = all.slice(dropped);
    if (!fresh.length) return { added: 0, total: current.length, dropped: 0 };
    const yaml = parseDocument("").createNode({ points: kept }).toString();
    const res = await db
      .prepare("UPDATE agent_memory SET points_yaml = ?, updated_at = datetime('now') WHERE user_id = ? AND agent_id = ? AND points_yaml = ?")
      .bind(yaml, userId, agentId, row.points_yaml)
      .run();
    if (res.meta.changes) return { added: fresh.length, total: kept.length, dropped };
  }
  throw new ToolError("The knowledge base changed meanwhile — try again");
}

const RESEARCH_FROM = /\b(web|research|search|online|article|site|report)\b/i;

/** The agent's own remember call: research points must carry their source link. */
export function checkResearchLinks(points: MemoryPoint[]): FieldError[] {
  return points.flatMap((p, i) =>
    RESEARCH_FROM.test(p.from ?? "") && !p.link?.trim() ? [{ field: `points[${i}].link`, reason: "a research point needs its source link" }] : [],
  );
}

/* ── The agent turn ────────────────────────────────────────── */

const pointShape = z.object({
  point: z.string().min(1).describe("One distilled fact, one or two sentences, in English"),
  from: z.string().min(1).describe('"web research" for something you found, or "Steven in the Talk" for something he told you'),
  link: z.string().optional().describe("The source URL; required for web research"),
});

type SkillRunner = (db: D1Database, userId: string, args: Record<string, unknown>, from: string, today: string, requestText: string) => Promise<unknown>;

/** Approved skills that run inside the Talk (FEA-060 onwards). */
const SKILL_RUNNERS: Record<string, SkillRunner> = {
  [SHEET_SKILL]: async (db, userId, args, from, today) => {
    if (!args.sheet) throw new ToolError("customer-sheet needs `sheet` (customer and items)");
    const res = await applySheetUpdate(db, userId, args.sheet as SheetUpdate, from, today);
    return { sheet_id: res.id, customer: res.customer, created: res.created, changed: res.changed, open_questions: res.open_questions };
  },
  // FEA-061: the guide may carry a price or contract figure only when Steven gave it in this message.
  [GUIDE_SKILL]: async (db, userId, args, _from, today, requestText) => {
    if (!args.guide) throw new ToolError("presale-guide needs `guide` (call get_guide_inputs first)");
    const res = await saveGuide(db, userId, args.guide as GuideInput, requestText, today);
    return { guide_id: res.id, customer: res.customer, format: res.format, url: res.url, replaced: res.replaced };
  },
};

interface AgentTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  run(args: Record<string, unknown>): Promise<unknown>;
}

function agentTools(
  db: D1Database,
  userId: string,
  agent: TalkAgent,
  today: string,
  onMemory: (r: { added: number; total: number }) => void,
  requestText = "",
): AgentTool[] {
  return [
    {
      name: "remember",
      description:
        "Add distilled points to your own knowledge base so later answers build on them. One fact per point, in English, " +
        "no personal or account data. Research points must carry the source link.",
      shape: { points: z.array(pointShape).min(1).max(MAX_POINTS_PER_CALL) },
      async run(args) {
        const points = (args.points as MemoryPoint[]).map((p) => ({
          ...p,
          from: /steven/i.test(p.from ?? "") && !/\d{4}-\d{2}-\d{2}/.test(p.from ?? "") ? `Steven in the Talk, ${today}` : p.from,
        }));
        const errors = checkResearchLinks(points);
        if (errors.length) throw new WriteError(`Validation failed: ${errors.map((e) => `${e.field}: ${e.reason}`).join("; ")}`, errors);
        const res = await appendMemory(db, userId, agent.id, points);
        onMemory(res);
        return res;
      },
    },
    {
      name: "list_my_skills",
      description: "Your approved skills, the proposals waiting for Steven and the names he rejected.",
      shape: {},
      run: () => listSkills(db, userId, { id: agent.id }),
    },
    {
      name: "run_skill",
      description:
        "Run one of your approved skills (an output format such as a customer sheet or a guide). Refused unless the skill is " +
        "on your approved list; then do nothing else and file a proposal with propose_skill. For customer-sheet pass `sheet`: " +
        SHEET_TOOL_DESCRIPTION +
        " For presale-guide pass `guide`: " +
        GUIDE_TOOL_DESCRIPTION,
      shape: {
        skill: z.string().min(1),
        request: z.string().min(1).describe("What Steven asked for"),
        sheet: sheetShape.optional().describe("customer-sheet only: the customer and the items to record"),
        guide: guideShape.optional().describe("presale-guide only: the guide for one customer"),
      },
      async run(args) {
        const skill = String(args.skill);
        await assertSkillApproved(db, userId, agent.name, skill);
        const runner = SKILL_RUNNERS[skill];
        if (!runner) throw new SkillError(`${skill} is approved but has no runner in the Talk yet`, 409);
        return runner(db, userId, args, `Steven in the Talk, ${today}`, today, requestText);
      },
    },
    // Offered only once presale-guide is approved (still gated inside).
    ...(!agent.definition.approved_skills.some((s) => s.name === GUIDE_SKILL) ? [] : [{
      name: "get_guide_inputs",
      description:
        "presale-guide only: the customer's sheet (confirmed and unknown items), its open questions and your knowledge " +
        "base, to read before writing a pre-sale guide. Refused unless presale-guide is approved.",
      shape: { customer: z.string().min(1).describe("The customer's business name") },
      run: (args: Record<string, unknown>) => guideInputs(db, userId, String(args.customer)),
    }]),
    {
      name: "propose_skill",
      description:
        "File a skill proposal for Steven when he asks for work outside your approved skills. Nothing runs until he approves it.",
      shape: {
        name: z.string().describe("kebab-case skill name"),
        what_it_does: z.string(),
        inputs: z.array(z.string()).min(1),
        outputs: z.array(z.string()).min(1),
        boundaries: z.array(z.string()).min(1),
        example: z.string(),
        kind: z.enum(["new", "change"]).optional(),
        missing_note: z.string().optional().describe("The request that showed the gap"),
      },
      run: (args) => proposeSkill(db, userId, agent.name, args as never),
    },
  ];
}

function toolDefs(tools: AgentTool[], webSearch: boolean): Anthropic.ToolUnion[] {
  const defs: Anthropic.ToolUnion[] = tools.map((t) => {
    const schema = z.toJSONSchema(z.object(t.shape)) as Record<string, unknown>;
    delete schema.$schema;
    return { name: t.name, description: t.description, input_schema: schema as Anthropic.Tool.InputSchema };
  });
  if (webSearch) defs.push({ type: "web_search_20260209", name: "web_search", max_uses: MAX_SEARCHES });
  return defs;
}

const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");

/** The agent's system prompt: its seven fields as rules, plus its knowledge base. */
export function agentSystemPrompt(agent: TalkAgent, today: string, webSearch: boolean): string {
  const d = agent.definition;
  const skills = d.approved_skills.length ? list(d.approved_skills.map((s) => `${s.name} (approved ${s.approved_on})`)) : "- none yet";
  const kb = agent.points.length
    ? agent.points.map((p) => `- ${p.point}${p.from ? ` (${p.from})` : ""}${p.link ? ` <${p.link}>` : ""}`).join("\n")
    : "- empty so far";
  return `You are ${labelOf(agent)} (agent "${agent.name}") in Steven's Agentlytics Talk. Steven @mentioned you, so you answer this turn.

Role: ${d.role}

Your topics:
${list(d.triggers)}

What your memory holds:
${list(d.memory)}

Boundaries (never cross them):
${list(d.boundaries)}

Approved skills (the only output formats you may produce):
${skills}

How you work in the Talk:
- Answer Steven's question directly and briefly, in the language he writes in. Built-in: answering, research${webSearch ? " with web_search" : ""} and updating your knowledge base need no skill.
- ${webSearch ? "For research, search the web, prefer official and government sources, and end the answer with a \"Sources:\" list of the URLs you used." : "Live web search is OFF. Say so plainly at the start of a research answer, answer from your knowledge base and general knowledge, mark what may be out of date, and do not invent sources."}
- After answering, call remember once with the distilled facts worth keeping (in English): research facts with from "web research" and their source link; facts Steven told you with from "Steven in the Talk". Do not store personal or account data, prices Steven gave in confidence, or guesses.
- When Steven tells you facts about a named customer and customer-sheet is approved, record them with run_skill (skill "customer-sheet", with \`sheet\`); facts known go in as confirmed, what is still missing as unknown with a question for the customer. Never send the sheet.
- When Steven asks for a pre-sale guide and presale-guide is approved: call get_guide_inputs for the customer, then run_skill (skill "presale-guide", with \`guide\`, format "word" only if he asked for Word). Match the customer's situation to an industry scenario and a solution; explain benefits in the customer's terms (savings, backup, peak demand, sustainability); give every benefit its basis and list every assumption. Never put a price, rate, payback, saving percentage or contract term in the guide unless Steven gave that exact figure in this message. Reply in one or two lines with the page link the tool returns (Word is downloaded from that page). Never send the guide.
- An output format that needs a skill (a customer sheet, a guide, a document): call run_skill. If it is refused, do nothing else for that part, call propose_skill with a missing_note, and say in one line that the skill is waiting for Steven's approval.
- Never send anything, never contact anyone, never write to Steven's projects, actions or drafts.

Today is ${today}.

Your knowledge base (${agent.points.length} points):
${kb}`;
}

/** URLs the reply cites (web search citations), in order, unique. */
function citedSources(content: Anthropic.ContentBlock[]): { url: string; title: string }[] {
  const out = new Map<string, string>();
  for (const b of content) {
    if (b.type !== "text" || !b.citations) continue;
    for (const c of b.citations) {
      if (c.type === "web_search_result_location" && !out.has(c.url)) out.set(c.url, c.title ?? c.url);
    }
  }
  return [...out].map(([url, title]) => ({ url, title }));
}

function webSearchRejected(err: unknown): boolean {
  return err instanceof Anthropic.APIError && (err.status === 400 || err.status === 403) && /web.?search/i.test(err.message);
}

export interface AgentTurnOptions {
  db: D1Database;
  userId: string;
  agent: TalkAgent;
  turns: ChatTurn[];
  client: ChatClient;
  model: string;
  webSearch: boolean;
  emit: (event: ChatEvent) => void | Promise<void>;
  recordUsage: (model: string, usage: Anthropic.Usage) => Promise<void>;
  today?: string;
}

/** One agent turn in the Talk. Emits speaker, text, tool and memory events, then done. */
export async function runAgentTurn(opts: AgentTurnOptions): Promise<void> {
  const { db, userId, agent, client, model, emit } = opts;
  const today = opts.today ?? sydneyDate();
  const speaker = { name: agent.name, label: labelOf(agent) };
  await emit({ type: "speaker", agent: speaker });

  if (!agent.enabled) {
    await emit({ type: "text", text: `${speaker.label} is switched off. Turn it on in Settings → Agents to talk to it.` });
    await emit({ type: "done" });
    return;
  }

  let webSearch = opts.webSearch;
  const lastUser = [...opts.turns].reverse().find((t) => t.role === "user");
  const requestText = typeof lastUser?.content === "string" ? lastUser.content : "";
  const tools = agentTools(db, userId, agent, today, (r) => void emit({ type: "memory", agent: speaker, added: r.added, total: r.total }), requestText);
  const messages: Anthropic.MessageParam[] = opts.turns.map((t) => ({ role: t.role, content: t.content }));
  const sources: { url: string; title: string }[] = [];
  let written = "";

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    let message: Anthropic.Message;
    try {
      const stream = client.messages.stream({
        model,
        max_tokens: 16000,
        output_config: { effort: "medium" },
        system: [{ type: "text", text: agentSystemPrompt(agent, today, webSearch) }],
        tools: toolDefs(tools, webSearch),
        messages,
      });
      stream.on("text", (delta) => {
        written += delta;
        void emit({ type: "text", text: delta });
      });
      message = await stream.finalMessage();
    } catch (err) {
      if (webSearch && webSearchRejected(err)) {
        webSearch = false; // not enabled for this organisation: answer without it, and say so
        i--;
        continue;
      }
      throw err;
    }
    await opts.recordUsage(model, message.usage);
    for (const s of citedSources(message.content)) if (!sources.some((x) => x.url === s.url)) sources.push(s);

    if (message.stop_reason === "refusal") {
      await emit({ type: "error", error: "The agent declined this request." });
      break;
    }
    if (message.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: message.content });
      continue;
    }
    const toolUses = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (message.stop_reason !== "tool_use" || !toolUses.length) break;

    messages.push({ role: "assistant", content: message.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of toolUses) {
      const tool = tools.find((t) => t.name === block.name);
      try {
        if (!tool) throw new ToolError(`Unknown tool: ${block.name}`);
        const value = await tool.run(block.input as Record<string, unknown>);
        await emit({ type: "tool", name: block.name, ok: true, summary: toolSummary(block.name, value) });
        results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(value) });
      } catch (err) {
        if (!(err instanceof WriteError) && !(err instanceof ToolError)) throw err;
        await emit({ type: "tool", name: block.name, ok: false, summary: err.message });
        results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify({ error: err.message }), is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }

  // Sources the reply cited but did not spell out.
  const missing = sources.filter((s) => !written.includes(s.url));
  if (missing.length) {
    await emit({ type: "text", text: `\n\nSources:\n${missing.map((s) => `- ${s.title} ${s.url}`).join("\n")}` });
  }
  await emit({ type: "done" });
}

function toolSummary(name: string, value: unknown): string {
  const v = value as Record<string, unknown> | null;
  if (name === "remember" && v) return `knowledge base +${v.added} (${v.total} points)`;
  if (name === "propose_skill" && v) return `proposed ${v.skill} for Steven's approval`;
  if (name === "run_skill" && v?.guide_id) return `pre-sale guide: ${v.customer}`;
  if (name === "run_skill" && v?.customer) return `customer sheet: ${v.customer}`;
  if (name === "get_guide_inputs" && v?.customer) return `read sheet: ${v.customer}`;
  return name.replace(/_/g, " ");
}

/* ── Silent note (no @mention) ─────────────────────────────── */

/** The block the PA assistant gets listing agents it may note facts for. */
export function agentTopicsPrompt(agents: TalkAgent[]): string {
  const on = agents.filter((a) => a.enabled);
  if (!on.length) return "";
  return (
    "Agents in the Talk (they speak only when @mentioned):\n" +
    on.map((a) => `- ${a.name} (${labelOf(a)}): ${a.definition.triggers.join("; ")}`).join("\n") +
    "\nWhen Steven's message (with no @mention) states facts or decisions in an agent's topics, also call note_for_agent " +
    "once with those facts distilled into short English points (no questions, no personal or account data). Do not " +
    "mention the note in your reply. Never call it for messages outside every agent's topics." +
    (sheetApproved(on)
      ? "\nCustomer sheets: when Steven's message (a chat note or a pasted call summary, no @mention) gives facts about a " +
        "named customer's site, industry, energy use or bill, roof or space, operating hours, goals, concerns, decision " +
        "makers (roles only) or stage, also call update_customer_sheet once for that customer. Do not mention the sheet " +
        "in your reply."
      : "") +
    (on.some((a) => a.name === SHEET_AGENT)
      ? "\nPre-sale guides: you never write one yourself. When Steven asks for a pre-sale guide without an @mention, reply " +
        'in one line that the Solar Domain Expert drafts it and give him the message to send, e.g. "@Solar Expert prepare ' +
        'the pre-sale guide for <customer> as a web page" (or "as Word").'
      : "")
  );
}

/** True when solar-expert is on and its customer-sheet skill is approved. */
export function sheetApproved(agents: TalkAgent[]): boolean {
  return agents.some((a) => a.enabled && a.name === SHEET_AGENT && a.definition.approved_skills.some((s) => s.name === SHEET_SKILL));
}

/** update_customer_sheet (chat only): the routed note fills the customer's sheet silently. */
export async function updateCustomerSheetFromChat(db: D1Database, userId: string, args: unknown, today = sydneyDate()) {
  const res = await applySheetUpdate(db, userId, args as SheetUpdate, `Steven in the Talk, ${today}`, today);
  return { sheet_id: res.id, customer: res.customer, created: res.created, changed: res.changed };
}

export const UPDATE_CUSTOMER_SHEET_TOOL: Anthropic.Tool = {
  name: "update_customer_sheet",
  description: SHEET_TOOL_DESCRIPTION + " Silent: the agent posts nothing in the Talk.",
  input_schema: SHEET_INPUT_SCHEMA as unknown as Anthropic.Tool.InputSchema,
};

/** note_for_agent: the PA assistant adds Steven's stated facts to an agent's knowledge base. */
export async function noteForAgent(db: D1Database, userId: string, args: unknown, today = sydneyDate()) {
  const a = args as { agent?: unknown; points?: unknown };
  if (typeof a?.agent !== "string" || !Array.isArray(a.points)) throw new ToolError("agent (name) and points are required");
  const agent = (await loadTalkAgents(db, userId)).find((x) => x.name === a.agent);
  if (!agent) throw new ToolError(`Not found: agent ${a.agent}`);
  if (!agent.enabled) throw new ToolError(`${agent.name} is switched off`);
  const points = (a.points as { point?: unknown; link?: unknown }[]).map((p) => ({
    point: String(p?.point ?? ""),
    from: `Steven in the Talk, ${today}`,
    ...(typeof p?.link === "string" && p.link.trim() ? { link: p.link.trim() } : {}),
  }));
  const res = await appendMemory(db, userId, agent.id, points);
  return { agent: { name: agent.name, title: labelOf(agent) }, ...res };
}

export const NOTE_FOR_AGENT_TOOL: Anthropic.Tool = {
  name: "note_for_agent",
  description:
    "Silently add facts Steven stated to an agent's knowledge base (only for messages in that agent's topics, with no @mention). " +
    "The agent posts nothing in the Talk.",
  input_schema: {
    type: "object",
    properties: {
      agent: { type: "string", description: "Agent name, e.g. solar-expert" },
      points: {
        type: "array",
        minItems: 1,
        maxItems: MAX_POINTS_PER_CALL,
        items: {
          type: "object",
          properties: {
            point: { type: "string", description: "One distilled fact in English" },
            link: { type: "string", description: "A link Steven gave, if any" },
          },
          required: ["point"],
        },
      },
    },
    required: ["agent", "points"],
  },
};
