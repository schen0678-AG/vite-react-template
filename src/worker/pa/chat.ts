// Website chat assistant (phase 3) — the only agent users see, and the only
// paid API use. Claude (API key in the ANTHROPIC_API_KEY secret) works through
// the same tools as MCP (tools.ts). The tool loop runs here; the client sends the
// visible conversation as plain text each turn (no chat history is stored).
//
// Confirmation (overview §6): deletes, merges and moving many nodes are never
// run inside the loop. They are returned to the page as a `confirm` event and
// run only when Steven presses Confirm (POST /chat/confirm).

import Anthropic from "@anthropic-ai/sdk";
import type { Hono } from "hono";
import { z } from "zod";
import manual from "./instructions.md?raw";
import { PA_TOOLS, TOOLS_BY_NAME, ToolError, executeTool } from "./tools";
import { WriteError } from "./writes";
import type { PaEnv } from "./web";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const RESTRUCTURE_MODEL = "claude-opus-5-5";
/** Non-admin monthly cap, in micro-USD (US$5). */
export const MONTHLY_CAP_MICRO_USD = 5_000_000;
const MAX_ITERATIONS = 10;
const MAX_MOVES_WITHOUT_CONFIRM = 2;
const MAX_MESSAGES = 40;
const MAX_MESSAGE_CHARS = 20_000;

// $ per million tokens == micro-USD per token. Cache writes 1.25× input.
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  [DEFAULT_MODEL]: { input: 2, output: 10, cacheRead: 0.2 },
  [RESTRUCTURE_MODEL]: { input: 4, output: 20, cacheRead: 0.2 },
};

const RESTRUCTURE_RE = /\b(merge|split|move|moving|reorgani[sz]e|restructure|combine|regroup)\b|合并|拆分|移动|移到|重组|整理结构/i;

const WEBSITE_PREAMBLE = `You are the Agentlytics chat assistant on Steven's website. The operating manual below is your rulebook; follow it exactly.

Website specifics:
- You already have the manual — do not call get_instructions. Call get_context only when you need the overall state.
- Reply briefly in the language Steven writes in (Simplified Chinese if he writes Chinese); everything you store is in English.
- Refer to items by code (REQ-004) so the page can link them. Never show raw YAML; describe fields in words.
- Deletes, merges and moving more than ${MAX_MOVES_WITHOUT_CONFIRM} items are confirmed by Steven on the page: call the tool (all moves of one restructure in a single turn), and the page will show him a Confirm button. When a tool result says it awaits confirmation, explain in one or two sentences what will happen and stop — do not call it again.
- Everything else (create / update / a single move) you write directly, then say what you did.

`;

export const SYSTEM_PROMPT = WEBSITE_PREAMBLE + manual;

/* ── Tool definitions for Claude ───────────────────────────── */

const CHAT_TOOLS = PA_TOOLS.filter((t) => t.name !== "get_instructions");

function toolDefinitions(): Anthropic.Tool[] {
  const defs = CHAT_TOOLS.map((t): Anthropic.Tool => {
    const schema = z.toJSONSchema(z.object(t.shape ?? {})) as Record<string, unknown>;
    delete schema.$schema;
    return {
      name: t.name,
      description: t.description,
      input_schema: schema as Anthropic.Tool.InputSchema,
    };
  });
  // One cache breakpoint after the tools (tools render before system).
  defs[defs.length - 1] = { ...defs[defs.length - 1], cache_control: { type: "ephemeral" } };
  return defs;
}

let cachedTools: Anthropic.Tool[] | null = null;
const tools = () => (cachedTools ??= toolDefinitions());

/* ── Types ─────────────────────────────────────────────────── */

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface PendingCall {
  name: string;
  input: Record<string, unknown>;
}

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; ok: boolean; summary: string }
  | { type: "confirm"; calls: PendingCall[] }
  | { type: "error"; error: string }
  | { type: "done" };

/** The slice of the Anthropic client the loop uses (a fake one in tests). */
export interface ChatClient {
  messages: {
    stream(params: Anthropic.MessageStreamParams): {
      on(event: "text", cb: (delta: string) => void): unknown;
      finalMessage(): Promise<Anthropic.Message>;
    };
  };
}

/* ── Usage cap ─────────────────────────────────────────────── */

const month = () => new Date().toISOString().slice(0, 7);

export async function monthlyCost(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT cost_micro_usd FROM chat_usage WHERE user_id = ? AND month = ?")
    .bind(userId, month())
    .first<{ cost_micro_usd: number }>();
  return row?.cost_micro_usd ?? 0;
}

/** Non-admins stop at the monthly cap; admin is unlimited. */
export async function overCap(db: D1Database, userId: string, role: string): Promise<boolean> {
  return role !== "admin" && (await monthlyCost(db, userId)) >= MONTHLY_CAP_MICRO_USD;
}

export function costOf(model: string, usage: Anthropic.Usage): number {
  const p = PRICES[model] ?? PRICES[RESTRUCTURE_MODEL];
  return Math.ceil(
    usage.input_tokens * p.input +
      (usage.cache_creation_input_tokens ?? 0) * p.input * 1.25 +
      (usage.cache_read_input_tokens ?? 0) * p.cacheRead +
      usage.output_tokens * p.output,
  );
}

async function recordUsage(db: D1Database, userId: string, model: string, usage: Anthropic.Usage) {
  const input = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  await db
    .prepare(
      `INSERT INTO chat_usage (user_id, month, input_tokens, output_tokens, cost_micro_usd) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, month) DO UPDATE SET
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd`,
    )
    .bind(userId, month(), input, usage.output_tokens, costOf(model, usage))
    .run();
}

/* ── The loop ──────────────────────────────────────────────── */

export function pickModel(turns: ChatTurn[]): string {
  const last = turns[turns.length - 1]?.content ?? "";
  return RESTRUCTURE_RE.test(last) ? RESTRUCTURE_MODEL : DEFAULT_MODEL;
}

/** One-line description of a tool result for the activity chips. */
function summarise(name: string, value: unknown): string {
  const v = value as Record<string, Record<string, unknown> | undefined> | null;
  const node = v?.node ?? v?.action ?? v?.draft ?? v?.contact;
  if (node && typeof node === "object") {
    const label = [node.code, node.title ?? node.subject ?? node.name].filter(Boolean).join(" ");
    if (label) return label;
  }
  return name.replace(/_/g, " ");
}

function gatedCalls(blocks: Anthropic.ToolUseBlock[]): Set<string> {
  const gated = new Set<string>();
  const moves = blocks.filter((b) => b.name === "move_node");
  for (const b of blocks) {
    if (TOOLS_BY_NAME.get(b.name)?.confirm) gated.add(b.id);
  }
  if (moves.length > MAX_MOVES_WITHOUT_CONFIRM) moves.forEach((b) => gated.add(b.id));
  return gated;
}

export async function runChat(opts: {
  db: D1Database;
  userId: string;
  turns: ChatTurn[];
  client: ChatClient;
  writingStyle?: string;
  emit: (event: ChatEvent) => void | Promise<void>;
}): Promise<void> {
  const { db, userId, client, emit } = opts;
  const model = pickModel(opts.turns);
  const messages: Anthropic.MessageParam[] = opts.turns.map((t) => ({ role: t.role, content: t.content }));
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    {
      type: "text",
      text:
        `Today is ${new Date().toISOString().slice(0, 10)}.` +
        (opts.writingStyle ? `\nSteven's writing style for drafts: ${opts.writingStyle}` : ""),
    },
  ];
  const pending: PendingCall[] = [];

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const stream = client.messages.stream({
      model,
      max_tokens: 16000,
      output_config: { effort: "medium" },
      system,
      tools: tools(),
      messages,
    });
    stream.on("text", (delta) => void emit({ type: "text", text: delta }));
    const message = await stream.finalMessage();
    await recordUsage(db, userId, model, message.usage);

    if (message.stop_reason === "refusal") {
      await emit({ type: "error", error: "The assistant declined this request." });
      break;
    }
    const toolUses = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (message.stop_reason !== "tool_use" || !toolUses.length) break;

    messages.push({ role: "assistant", content: message.content });
    const gated = gatedCalls(toolUses);
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of toolUses) {
      if (gated.has(block.id)) {
        pending.push({ name: block.name, input: block.input as Record<string, unknown> });
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: "Not run yet: awaits Steven's confirmation on the page. Explain what will happen; do not call it again.",
        });
        continue;
      }
      try {
        const value = await executeTool(db, userId, block.name, block.input);
        await emit({ type: "tool", name: block.name, ok: true, summary: summarise(block.name, value) });
        results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(value) });
      } catch (err) {
        if (!(err instanceof WriteError) && !(err instanceof ToolError)) throw err;
        const body = err instanceof WriteError && err.errors ? { error: err.message, errors: err.errors } : { error: err.message };
        await emit({ type: "tool", name: block.name, ok: false, summary: err.message });
        results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(body), is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }

  if (pending.length) await emit({ type: "confirm", calls: pending });
  await emit({ type: "done" });
}

/** Runs calls Steven confirmed. Only confirm-gated tools and moves are accepted. */
export async function runConfirmed(db: D1Database, userId: string, calls: PendingCall[]) {
  const results: { name: string; ok: boolean; summary: string }[] = [];
  for (const call of calls) {
    const tool = TOOLS_BY_NAME.get(call.name);
    if (!tool || !(tool.confirm || tool.name === "move_node")) {
      results.push({ name: call.name, ok: false, summary: "Not a confirmable tool" });
      continue;
    }
    try {
      const value = await executeTool(db, userId, call.name, call.input);
      results.push({ name: call.name, ok: true, summary: summarise(call.name, value) });
    } catch (err) {
      if (!(err instanceof WriteError) && !(err instanceof ToolError)) throw err;
      results.push({ name: call.name, ok: false, summary: err.message });
    }
  }
  return { results };
}

/* ── Routes ────────────────────────────────────────────────── */

function parseTurns(raw: unknown): ChatTurn[] | string {
  if (!Array.isArray(raw) || !raw.length) return "messages must be a non-empty list";
  if (raw.length > MAX_MESSAGES) return `at most ${MAX_MESSAGES} messages — start a new chat`;
  const turns: ChatTurn[] = [];
  for (const m of raw) {
    const role = (m as ChatTurn)?.role;
    const content = (m as ChatTurn)?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string" || !content.trim()) {
      return "each message needs role user/assistant and text content";
    }
    if (content.length > MAX_MESSAGE_CHARS) return `a message is longer than ${MAX_MESSAGE_CHARS} characters`;
    turns.push({ role, content });
  }
  if (turns[0].role !== "user" || turns[turns.length - 1].role !== "user") {
    return "the conversation must start and end with a user message";
  }
  return turns;
}

let clientFactory = (env: Env): ChatClient => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

/** Tests swap in a scripted client. */
export function setChatClientFactory(factory: (env: Env) => ChatClient) {
  clientFactory = factory;
}

export function registerChatRoutes(web: Hono<PaEnv>) {
  web.get("/chat/usage", async (c) => {
    const cost = await monthlyCost(c.env.PA_DB, c.get("actorId"));
    return c.json({ month: month(), cost_usd: cost / 1e6, cap_usd: c.get("role") === "admin" ? null : MONTHLY_CAP_MICRO_USD / 1e6 });
  });

  web.post("/chat", async (c) => {
    const db = c.env.PA_DB;
    const userId = c.get("userId");
    const body = (await c.req.json().catch(() => ({}))) as { messages?: unknown };
    const turns = parseTurns(body.messages);
    if (typeof turns === "string") {
      return c.json({ error: "Validation failed", errors: [{ field: "messages", reason: turns }] }, 400);
    }
    if (await overCap(db, userId, c.get("role"))) {
      return c.json({ error: "Monthly chat limit reached. It resets on the 1st." }, 429);
    }
    if (!c.env.ANTHROPIC_API_KEY) return c.json({ error: "Chat is not configured (ANTHROPIC_API_KEY)" }, 503);

    const settings = await db
      .prepare("SELECT writing_style FROM settings WHERE user_id = ?")
      .bind(userId)
      .first<{ writing_style: string }>();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const emit = (event: ChatEvent) => writer.write(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));

    const run = (async () => {
      try {
        await runChat({ db, userId, turns, client: clientFactory(c.env), writingStyle: settings?.writing_style, emit });
      } catch (err) {
        console.error("chat failed", err);
        const message =
          err instanceof Anthropic.RateLimitError
            ? "The assistant is busy — try again in a moment."
            : err instanceof Anthropic.APIError
              ? `Assistant error (${err.status ?? "network"}).`
              : "Something went wrong.";
        await emit({ type: "error", error: message }).catch(() => {});
        await emit({ type: "done" }).catch(() => {});
      } finally {
        await writer.close().catch(() => {});
      }
    })();
    c.executionCtx.waitUntil(run);

    return new Response(readable, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
    });
  });

  web.post("/chat/confirm", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { calls?: unknown };
    if (!Array.isArray(body.calls) || !body.calls.length || body.calls.length > 50) {
      return c.json({ error: "Validation failed", errors: [{ field: "calls", reason: "1–50 calls" }] }, 400);
    }
    const calls = body.calls.map((call) => ({
      name: String((call as PendingCall)?.name ?? ""),
      input: ((call as PendingCall)?.input ?? {}) as Record<string, unknown>,
    }));
    return c.json(await runConfirmed(c.env.PA_DB, c.get("userId"), calls));
  });
}
