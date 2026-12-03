// Agent platform (phase 4): the sub agents that run in the laptop container.
// Each agent row (name, target, description) belongs to one user and carries
// its own bearer token, scoped to that user's data; only the token's SHA-256
// hash is stored. Agents talk to /agent-mcp, which serves the agent tools
// below plus the non-destructive PA tools — no deletes, merges, restores or
// "mark sent", so content an agent reads (an email) can't remove anything.

import { parse } from "yaml";
import { z } from "zod";
import { getNode, parseRef } from "./queries";
import { PA_TOOLS, ToolError, type PaTool } from "./tools";
import { WriteError } from "./writes";
import { handleMcp } from "./mcp";

export const AGENT_TOKEN_PREFIX = "agt_";
export const AGENT_NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;
const MAX_ERROR = 300;

/** The PA tools an agent token may call (everything else is Steven's, through chat). */
export const AGENT_PA_TOOLS = new Set([
  "get_instructions",
  "get_context",
  "search",
  "get_node",
  "list_actions",
  "create_node",
  "update_node",
  "create_action",
  "update_action",
  "get_contacts",
  "upsert_contact",
  "add_attachment",
  "save_draft",
  "list_drafts",
  "get_draft",
]);

export interface AgentCaller {
  agentId: number;
  name: string;
  userId: string;
  enabled: boolean;
}

/* ── Tokens ────────────────────────────────────────────────── */

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Issues a new token for the agent (the old one stops working). Returns the plaintext — shown once. */
export async function issueToken(db: D1Database, userId: string, agentId: number): Promise<string | null> {
  const token = AGENT_TOKEN_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const row = await db
    .prepare("UPDATE agents SET token_hash = ? WHERE user_id = ? AND id = ? RETURNING id")
    .bind(await hashToken(token), userId, agentId)
    .first();
  return row ? token : null;
}

export async function revokeToken(db: D1Database, userId: string, agentId: number): Promise<boolean> {
  const row = await db
    .prepare("UPDATE agents SET token_hash = NULL WHERE user_id = ? AND id = ? RETURNING id")
    .bind(userId, agentId)
    .first();
  return Boolean(row);
}

/** Resolves a bearer token to its agent; null unless the agent and its owner both exist. */
export async function resolveAgentToken(db: D1Database, token: string): Promise<AgentCaller | null> {
  if (!token.startsWith(AGENT_TOKEN_PREFIX)) return null;
  const row = await db
    .prepare(
      `SELECT a.id, a.name, a.user_id, a.enabled FROM agents a JOIN users u ON u.id = a.user_id
       WHERE a.token_hash = ?`,
    )
    .bind(await hashToken(token))
    .first<{ id: number; name: string; user_id: string; enabled: number }>();
  return row ? { agentId: row.id, name: row.name, userId: row.user_id, enabled: Boolean(row.enabled) } : null;
}

async function touch(db: D1Database, agentId: number) {
  await db.prepare("UPDATE agents SET last_seen = datetime('now') WHERE id = ?").bind(agentId).run();
}

const oneLine = (text: string) => text.trim().split(/\r?\n/)[0].slice(0, MAX_ERROR);

/* ── Task queries ──────────────────────────────────────────── */

type Row = Record<string, unknown>;

async function myTasks(db: D1Database, caller: AgentCaller) {
  const [nodes, actions] = await db.batch([
    db
      .prepare(
        `SELECT 'node' AS kind, id, code, type, title, summary FROM nodes
         WHERE user_id = ? AND agent = ? AND agent_status = 'pending' AND deleted_at IS NULL
         ORDER BY updated_at, id`,
      )
      .bind(caller.userId, caller.name),
    db
      .prepare(
        `SELECT 'action' AS kind, id, code, 'action' AS type, title, summary FROM actions
         WHERE user_id = ? AND agent = ? AND agent_status = 'pending' AND deleted_at IS NULL
         ORDER BY updated_at, id`,
      )
      .bind(caller.userId, caller.name),
  ]);
  return [...nodes.results, ...actions.results];
}

/** A task is a node or action handed to this agent (any agent_status). */
async function findTask(db: D1Database, caller: AgentCaller, id: string | number) {
  const ref = parseRef(id);
  if (!ref) throw new ToolError(`Not found: ${id}`);
  const table = ref.by === "code" && ref.code.startsWith("ACT-") ? "actions" : "nodes";
  const rows =
    ref.by === "id"
      ? // A bare id may be either kind; it must match exactly one task of this agent.
        (
          await db
            .prepare(
              `SELECT 'nodes' AS t, id, code FROM nodes WHERE user_id = ? AND id = ? AND agent = ? AND deleted_at IS NULL
               UNION ALL
               SELECT 'actions' AS t, id, code FROM actions WHERE user_id = ? AND id = ? AND agent = ? AND deleted_at IS NULL`,
            )
            .bind(caller.userId, ref.id, caller.name, caller.userId, ref.id, caller.name)
            .all<{ t: string; id: number; code: string }>()
        ).results
      : (
          await db
            .prepare(
              `SELECT '${table}' AS t, id, code FROM ${table}
               WHERE user_id = ? AND code = ? AND agent = ? AND deleted_at IS NULL`,
            )
            .bind(caller.userId, ref.code, caller.name)
            .all<{ t: string; id: number; code: string }>()
        ).results;
  if (rows.length !== 1) {
    throw new ToolError(rows.length ? `Ambiguous id ${id} — pass the code` : `Not a task of ${caller.name}: ${id}`);
  }
  return rows[0] as { t: "nodes" | "actions"; id: number; code: string };
}

function yamlOf(text: unknown): Record<string, unknown> {
  if (typeof text !== "string" || !text.trim()) return {};
  try {
    const data = parse(text);
    return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Names / emails a record points at: action recipients, proposal.proposed_by, context[].from. */
function peopleIn(detail: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(detail.recipients)) out.push(...detail.recipients.filter((r): r is string => typeof r === "string"));
  const proposal = detail.proposal as { proposed_by?: unknown } | undefined;
  if (typeof proposal?.proposed_by === "string") out.push(proposal.proposed_by);
  if (Array.isArray(detail.context)) {
    for (const c of detail.context) if (typeof (c as Row)?.from === "string") out.push((c as Row).from as string);
  }
  return [...new Set(out.map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

async function taskContext(db: D1Database, caller: AgentCaller, id: string | number) {
  const task = await findTask(db, caller, id);
  const record = (await getNode(db, caller.userId, task.code)) as Row | null;
  if (!record) throw new ToolError(`Not found: ${id}`);

  // Ancestors, nearest first: a node's parents, or an action's related node and its parents.
  const ancestors: Row[] = [];
  let nextId = (task.t === "nodes" ? record.parent_id : record.related_node_id) as number | null;
  while (nextId) {
    const n = await db
      .prepare(
        `SELECT id, code, type, title, summary, status, detail_yaml, parent_id FROM nodes
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
      )
      .bind(caller.userId, nextId)
      .first<Row>();
    if (!n) break;
    const { detail_yaml, parent_id, ...rest } = n;
    ancestors.push({ ...rest, context: yamlOf(detail_yaml).context ?? [] });
    nextId = parent_id as number | null;
  }

  const people = peopleIn(yamlOf(record.detail_yaml));
  const contacts = people.length
    ? (
        await db
          .prepare(
            `SELECT id, name, email, "group", role, default_field, card FROM contacts
             WHERE user_id = ? AND deleted_at IS NULL AND (lower(name) IN (${people.map(() => "?").join(",")})
                                                       OR lower(email) IN (${people.map(() => "?").join(",")}))`,
          )
          .bind(caller.userId, ...people, ...people)
          .all()
      ).results
    : [];
  const style = await db
    .prepare("SELECT writing_style FROM settings WHERE user_id = ?")
    .bind(caller.userId)
    .first<{ writing_style: string }>();

  return {
    record,
    ancestors,
    attachments: record.attachments ?? [],
    contacts,
    writing_style: style?.writing_style ?? "",
  };
}

/* ── Agent tools ───────────────────────────────────────────── */

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

function ownName(caller: AgentCaller, agent: string) {
  if (agent !== caller.name) throw new ToolError(`This token belongs to ${caller.name}, not ${agent}`);
}

/** The agent-only tools, bound to the calling agent. */
export function agentTools(caller: AgentCaller): PaTool[] {
  return [
    {
      name: "get_my_tasks",
      title: "Get my pending tasks",
      description:
        "Records (nodes or actions) handed to this agent with agent_status pending, oldest first. " +
        "When the agent is switched off in Settings, enabled is false and no tasks are returned.",
      shape: { agent: z.string().min(1).describe("This agent's name (must match the token)") },
      annotations: READ_ONLY,
      run: async (db, _userId, { agent }) => {
        ownName(caller, agent);
        return { agent: caller.name, enabled: caller.enabled, tasks: caller.enabled ? await myTasks(db, caller) : [] };
      },
    },
    {
      name: "get_task_context",
      title: "Get everything a task needs",
      description:
        "For one task (code or id): the full record, its ancestors (nearest first) with their summaries " +
        "and context points, attachment references, related contacts and Steven's writing style.",
      shape: { id: z.union([z.number().int(), z.string().min(1)]).describe("Task code (REQ-001, ACT-001) or id") },
      annotations: READ_ONLY,
      run: (db, _userId, { id }) => taskContext(db, caller, id),
    },
    {
      name: "complete_task",
      title: "Finish a task",
      description:
        "Sets the task's agent_status to done or failed. On failed, result is a one-line reason shown on " +
        "the record in the website; there is no automatic retry. Write the task's actual output with the " +
        "normal write tools first.",
      shape: {
        id: z.union([z.number().int(), z.string().min(1)]).describe("Task code or id"),
        result: z.string().describe("One line: what was done, or why it failed"),
        status: z.enum(["done", "failed"]),
      },
      annotations: WRITE,
      run: async (db, _userId, { id, result, status }) => {
        const task = await findTask(db, caller, id);
        await db
          .prepare(
            `UPDATE ${task.t} SET agent_status = ?, last_error = ?, updated_at = datetime('now')
             WHERE user_id = ? AND id = ?`,
          )
          .bind(status, status === "failed" ? oneLine(result) || "failed" : null, caller.userId, task.id)
          .run();
        return { code: task.code, agent_status: status };
      },
    },
    {
      name: "report_run",
      title: "Report a scheduler run",
      description:
        "Heartbeat from the container scheduler. Pass error (one line) when a run failed without a record " +
        "to attach it to (e.g. an email pa-inbox couldn't process); omit it to clear the last error.",
      shape: {
        agent: z.string().min(1).describe("This agent's name (must match the token)"),
        error: z.string().optional(),
      },
      annotations: WRITE,
      run: async (db, _userId, { agent, error }) => {
        ownName(caller, agent);
        const lastError = error?.trim() ? oneLine(error) : null;
        if (lastError) {
          await db.prepare("UPDATE agents SET last_error = ? WHERE id = ?").bind(lastError, caller.agentId).run();
        } else if (error !== undefined) {
          await db.prepare("UPDATE agents SET last_error = NULL WHERE id = ?").bind(caller.agentId).run();
        }
        return { agent: caller.name, enabled: caller.enabled };
      },
    },
  ];
}

/** Every tool an agent token sees: its agent tools + the allowed PA tools. */
export function toolsForAgent(caller: AgentCaller): PaTool[] {
  return [...agentTools(caller), ...PA_TOOLS.filter((t) => AGENT_PA_TOOLS.has(t.name))];
}

/* ── /agent-mcp ────────────────────────────────────────────── */

export const AGENT_MCP_PATH = "/agent-mcp";

const unauthorized = () =>
  Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }, { status: 401 });

export async function handleAgentMcp(req: Request, env: Env): Promise<Response> {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const caller = token ? await resolveAgentToken(env.PA_DB, token) : null;
  if (!caller) return unauthorized();
  await touch(env.PA_DB, caller.agentId);
  return handleMcp(req, env.PA_DB, caller.userId, toolsForAgent(caller));
}

// Re-exported so callers can tell tool errors apart.
export { ToolError, WriteError };
