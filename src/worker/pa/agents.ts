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
import { TIDY_QUIET_MINUTES, contentHash, refreshContentHash, type Hashable } from "./tidy";
import { WriteError, createNode, moveNode, updateNode } from "./writes";
import { handleMcp } from "./mcp";
import { validate, type FieldError } from "./validate";
import { listSkills, proposeSkill, sydneyDate } from "./skills";
import { SHEET_TOOL_DESCRIPTION, applySheetUpdate, sheetShape } from "./sheets";
import {
  PIPELINE_DUE,
  PIPELINE_QUIET_MINUTES,
  projectLastChange,
  prunePipeline,
  projectPipelineContext,
  recordPipelineRun,
  replaceProjectPipeline,
} from "./pipeline";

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

/**
 * req-tidier rewrites only through tidy_node / split_requirement, which keep
 * the content hashes right (a plain update_node would re-queue its own output),
 * so it gets the read tools only.
 */
export const TIDIER = "req-tidier";
const TIDIER_PA_TOOLS = new Set(["get_instructions", "get_context", "search", "get_node"]);

/**
 * pipeline-agent (FEA-063) regroups one project's open work into pipeline
 * works. Its tasks are due projects (PIPELINE_DUE), not handed-off records; it
 * writes only pipeline tables, so it gets the same read tools as req-tidier
 * and no node, action, draft or contact write tool.
 */
export const PIPELINE_AGENT = "pipeline-agent";
const PIPELINE_SKILL_TOOLS = new Set(["get_my_skills", "propose_skill"]);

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

// A requirement is due for req-tidier when it or one of its live features was
// edited since its last tidy (content_hash IS NOT tidied_hash), nothing in the
// group changed for TIDY_QUIET_MINUTES (Steven may still be typing), it isn't
// implemented and its project isn't parked. Rows from before 0006 have both
// hashes NULL and count as tidied.
const TIDY_DUE = `
  SELECT 'node' AS kind, r.id, r.code, r.type, r.title, r.summary FROM nodes r
  JOIN nodes p ON p.id = r.parent_id AND p.user_id = r.user_id
  WHERE r.user_id = ?1 AND r.type = 'requirement' AND r.deleted_at IS NULL AND r.status != 'implemented'
    AND p.deleted_at IS NULL AND p.status != 'parked'
    AND (r.content_hash IS NOT r.tidied_hash OR EXISTS (
          SELECT 1 FROM nodes f WHERE f.user_id = r.user_id AND f.parent_id = r.id AND f.deleted_at IS NULL
            AND f.status != 'implemented' AND f.content_hash IS NOT f.tidied_hash))
    AND max(r.updated_at, COALESCE((SELECT max(f.updated_at) FROM nodes f
          WHERE f.user_id = r.user_id AND f.parent_id = r.id AND f.deleted_at IS NULL), r.updated_at))
        <= datetime('now', '-${TIDY_QUIET_MINUTES} minutes')
  ORDER BY r.updated_at, r.id`;

async function myTasks(db: D1Database, caller: AgentCaller) {
  if (caller.name === TIDIER) {
    return (await db.prepare(TIDY_DUE).bind(caller.userId).all()).results;
  }
  if (caller.name === PIPELINE_AGENT) {
    await prunePipeline(db, caller.userId); // FEA-064: closed items leave before any regroup
    return (await db.prepare(PIPELINE_DUE).bind(caller.userId).all()).results;
  }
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
  if (caller.name === TIDIER) return findTidyNode(db, caller, id);
  if (caller.name === PIPELINE_AGENT) return findPipelineProject(db, caller, id);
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

/** req-tidier's tasks are found by content, not by agent: any live requirement or feature of its owner. */
async function findTidyNode(db: D1Database, caller: AgentCaller, id: string | number) {
  const ref = parseRef(id)!;
  const row = await db
    .prepare(
      `SELECT 'nodes' AS t, id, code, type, parent_id FROM nodes
       WHERE user_id = ? AND ${ref.by === "id" ? "id" : "code"} = ? AND deleted_at IS NULL
         AND type IN ('requirement', 'feature')`,
    )
    .bind(caller.userId, ref.by === "id" ? ref.id : ref.code)
    .first<{ t: "nodes"; id: number; code: string; type: string; parent_id: number }>();
  if (!row) throw new ToolError(`Not a requirement or feature: ${id}`);
  return row;
}

/** pipeline-agent's tasks are projects: any live project of its owner. */
async function findPipelineProject(db: D1Database, caller: AgentCaller, id: string | number) {
  const ref = parseRef(id)!;
  const row = await db
    .prepare(
      `SELECT 'nodes' AS t, id, code FROM nodes
       WHERE user_id = ? AND ${ref.by === "id" ? "id" : "code"} = ? AND deleted_at IS NULL AND type = 'project'`,
    )
    .bind(caller.userId, ref.by === "id" ? ref.id : ref.code)
    .first<{ t: "nodes"; id: number; code: string }>();
  if (!row) throw new ToolError(`Not a project: ${id}`);
  return row;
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
  if (caller.name === PIPELINE_AGENT) return projectPipelineContext(db, caller.userId, task.id);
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
    const detail = yamlOf(detail_yaml);
    ancestors.push({ ...rest, context: detail.context ?? [], ...(n.type === "project" ? { repo: detail.repo ?? null } : {}) });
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

  // A requirement's features in full (siblings for req-tidier, plan content for plan-writer).
  let features: Row[] | undefined;
  if (record.type === "requirement") {
    features = (
      await db
        .prepare(
          `SELECT id, code, title, summary, status, impl, detail_yaml, updated_at FROM nodes
           WHERE user_id = ? AND parent_id = ? AND type = 'feature' AND deleted_at IS NULL
           ORDER BY sort_order, id`,
        )
        .bind(caller.userId, record.id)
        .all<Row>()
    ).results;
  }
  // The hash tidy_node expects: the content as read now.
  if (caller.name === TIDIER) {
    record.hash = await contentHash(record as unknown as Hashable);
    for (const f of features ?? []) f.hash = await contentHash({ ...(f as unknown as Hashable), type: "feature" });
  }

  return {
    record,
    ...(features ? { features } : {}),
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
        if (caller.name === TIDIER) return completeTidy(db, caller, task as Awaited<ReturnType<typeof findTidyNode>>, result, status);
        if (caller.name === PIPELINE_AGENT) return completePipeline(db, caller, task, result, status);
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

/* ── Skill approval (FEA-058) ──────────────────────────────── */

const textList = z.array(z.string().min(1)).min(1);

/** Read and propose only: approving, rejecting and removing are Steven's, on the website. */
export function skillTools(caller: AgentCaller): PaTool[] {
  return [
    {
      name: "get_my_skills",
      title: "Get my approved skills",
      description:
        "This agent's approved skills (name + approval date), its proposals waiting for Steven and the skill " +
        "names he rejected. Only an approved skill may be used; a waiting proposal does not count.",
      shape: { agent: z.string().min(1).describe("This agent's name (must match the token)") },
      annotations: READ_ONLY,
      run: async (db, _userId, { agent }) => {
        ownName(caller, agent);
        const all = await listSkills(db, caller.userId, { name: caller.name });
        return {
          agent: all.agent,
          approved: all.approved.map(({ name, approved_on }) => ({ name, approved_on })),
          waiting: all.proposals.map((p) => ({ name: p.name, kind: p.kind })),
          rejected: all.rejected.map((r) => r.name),
        };
      },
    },
    {
      name: "propose_skill",
      title: "Propose a skill to Steven",
      description:
        "Files a skill proposal for Steven to approve or reject; it cannot run until he approves it. Rule: if you " +
        "are asked to do work that none of your approved skills covers, do nothing else — call this with " +
        "missing_note (one line: what you were asked), then end the task with complete_task(failed, " +
        "\"Missing skill: <name>, proposal filed\"). To change an approved skill, propose it again with kind \"change\". " +
        "A skill Steven rejected can't be proposed again unless he allows it.",
      shape: {
        agent: z.string().min(1).describe("This agent's name (must match the token)"),
        name: z.string().min(1).describe("Skill name: lowercase letters, digits and dashes, e.g. customer-sheet"),
        what_it_does: z.string().min(1),
        inputs: textList,
        outputs: textList,
        boundaries: textList.describe("What the skill never does"),
        example: z.string().min(1).describe("One example of a request and what the skill would produce"),
        kind: z.enum(["new", "change"]).optional().describe("new (default) or change to an approved skill"),
        missing_note: z.string().optional().describe("The request that showed the skill is missing"),
      },
      annotations: WRITE,
      run: async (db, _userId, { agent, ...input }) => {
        ownName(caller, agent);
        return proposeSkill(db, caller.userId, caller.name, input);
      },
    },
    {
      name: "update_customer_sheet",
      title: "Update a customer communication sheet",
      description:
        SHEET_TOOL_DESCRIPTION +
        " Use it for a forwarded email or call summary that mentions a customer; source says which. If it is refused " +
        "(skill not approved), carry on with the rest of the email.",
      shape: {
        ...sheetShape.shape,
        source: z.enum(["email", "call summary"]).describe("What the facts came from"),
      },
      annotations: WRITE,
      run: async (db, _userId, { source, ...update }) => {
        const today = sydneyDate();
        const res = await applySheetUpdate(db, caller.userId, update, `${source}, ${today}`, today);
        return { sheet_id: res.id, customer: res.customer, created: res.created, changed: res.changed };
      },
    },
  ];
}

/* ── req-tidier ─────────────────────────────────────────────── */

const isQuiet = `updated_at <= datetime('now', '-${TIDY_QUIET_MINUTES} minutes')`;

/**
 * Ends a tidy run. done: nodes left untouched that are still quiet are marked
 * tidied (so a skipped node can't re-queue every minute), while anything Steven
 * edited during the run stays due. failed: the whole group is marked tidied so
 * there is no automatic retry until the next edit, and the reason shows on the
 * requirement as "req-tidier failed: …".
 */
async function completeTidy(
  db: D1Database,
  caller: AgentCaller,
  task: { id: number; type: string; parent_id: number },
  result: string,
  status: "done" | "failed",
) {
  // A feature's task belongs to its requirement.
  const reqId = task.type === "feature" ? task.parent_id : task.id;
  const group = (
    await db
      .prepare(
        `SELECT id FROM nodes WHERE user_id = ?1 AND deleted_at IS NULL
           AND (id = ?2 OR (parent_id = ?2 AND type = 'feature'))${status === "done" ? ` AND ${isQuiet}` : ""}`,
      )
      .bind(caller.userId, reqId)
      .all<{ id: number }>()
  ).results;
  for (const n of group) await refreshContentHash(db, caller.userId, n.id, { markTidied: true });
  if (status === "failed") {
    await db
      .prepare("UPDATE nodes SET agent = ?, agent_status = 'failed', last_error = ? WHERE user_id = ? AND id = ?")
      .bind(TIDIER, oneLine(result) || "failed", caller.userId, reqId)
      .run();
  } else {
    await db
      .prepare("UPDATE nodes SET agent = NULL, agent_status = NULL, last_error = NULL WHERE user_id = ? AND id = ? AND agent = ?")
      .bind(caller.userId, reqId, TIDIER)
      .run();
  }
  const code = await db.prepare("SELECT code FROM nodes WHERE id = ?").bind(reqId).first<{ code: string }>();
  return { code: code!.code, agent_status: status };
}

/** req-tidier's write tools: every rewrite marks the node tidied, so its own output never re-queues. */
export function tidierTools(caller: AgentCaller): PaTool[] {
  return [
    {
      name: "tidy_node",
      title: "Save a tidied requirement or feature",
      description:
        "Overwrites a requirement's or feature's title, summary and/or detail_yaml (full YAML) with the tidied " +
        "version and marks it tidied. expected_hash is the node's `hash` from get_task_context: if Steven changed " +
        "the node since, nothing is written. With no fields it only marks the node tidied (nothing to change). " +
        "Status, impl and agent can't be changed.",
      shape: {
        id: z.union([z.number().int(), z.string().min(1)]).describe("Requirement or feature code (REQ-001, FEA-001)"),
        expected_hash: z.string().min(1).describe("The node's hash from get_task_context"),
        title: z.string().optional(),
        summary: z.string().optional(),
        detail_yaml: z.string().optional().describe("The full YAML (replaces the stored one)"),
      },
      annotations: WRITE,
      run: async (db, userId, { id, expected_hash, title, summary, detail_yaml }) => {
        const node = await findTidyNode(db, caller, id);
        const current = await db
          .prepare("SELECT type, title, summary, detail_yaml FROM nodes WHERE user_id = ? AND id = ?")
          .bind(userId, node.id)
          .first<{ type: string; title: string; summary: string; detail_yaml: string }>();
        if ((await contentHash(current!)) !== expected_hash) {
          throw new ToolError(`${node.code} changed since you read it — skipped; it will be tidied on a later run`);
        }
        const changed = title !== undefined || summary !== undefined || detail_yaml !== undefined;
        if (changed) await updateNode(db, userId, { id: node.id, title, summary, detail_yaml });
        await refreshContentHash(db, userId, node.id, { markTidied: true });
        return { code: node.code, changed };
      },
    },
    {
      name: "split_requirement",
      title: "Split features off into a new requirement",
      description:
        "Creates a new requirement next to this one (same project, same status and impl) and moves the listed " +
        "features into it. Each feature must belong to this requirement and at least one must stay. The new " +
        "requirement is marked tidied; tidy the moved features with tidy_node as usual.",
      shape: {
        id: z.union([z.number().int(), z.string().min(1)]).describe("The requirement to split (REQ-001)"),
        title: z.string().min(1).describe("Title of the new requirement"),
        summary: z.string().describe("1–2 sentences"),
        detail_yaml: z.string().optional().describe("YAML for the new requirement (description, test_scenarios, …)"),
        feature_ids: z.array(z.union([z.number().int(), z.string().min(1)])).min(1).describe("Features to move (FEA-001)"),
      },
      annotations: WRITE,
      run: async (db, userId, { id, title, summary, detail_yaml, feature_ids }) => {
        const req = await findTidyNode(db, caller, id);
        if (req.type !== "requirement") throw new ToolError(`${req.code} is not a requirement`);
        const meta = await db
          .prepare("SELECT status, impl FROM nodes WHERE user_id = ? AND id = ?")
          .bind(userId, req.id)
          .first<{ status: string; impl: string }>();
        const features: Awaited<ReturnType<typeof findTidyNode>>[] = [];
        for (const f of feature_ids) {
          const node = await findTidyNode(db, caller, f);
          if (node.type !== "feature" || node.parent_id !== req.id) {
            throw new ToolError(`${node.code} is not a feature of ${req.code}`);
          }
          if (!features.some((x) => x.id === node.id)) features.push(node);
        }
        const total = await db
          .prepare("SELECT COUNT(*) AS n FROM nodes WHERE user_id = ? AND parent_id = ? AND type = 'feature' AND deleted_at IS NULL")
          .bind(userId, req.id)
          .first<{ n: number }>();
        if (features.length >= total!.n) throw new ToolError(`At least one feature must stay in ${req.code}`);

        const { node: created } = await createNode(db, userId, {
          type: "requirement",
          parent_id: req.parent_id,
          title,
          summary,
          detail_yaml,
          status: meta!.status,
          impl: meta!.impl,
        });
        const newId = (created as Row).id as number;
        for (const f of features) await moveNode(db, userId, f.id, newId);
        await refreshContentHash(db, userId, newId, { markTidied: true });
        return { created: (created as Row).code, moved: features.map((f) => f.code) };
      },
    },
  ];
}

/* ── pipeline-agent (FEA-063) ──────────────────────────────── */

/**
 * Ends a regroup run (pipeline_runs only, never the nodes). done: the project
 * counts as grouped up to its current last change if that change is quiet; an
 * edit made during the run keeps it due. failed: grouped up to the current
 * change with the reason, so there is no retry until the next edit.
 */
async function completePipeline(
  db: D1Database,
  caller: AgentCaller,
  task: { id: number; code: string },
  result: string,
  status: "done" | "failed",
) {
  const last = await projectLastChange(db, caller.userId, task.id);
  if (last) {
    const quiet = await db
      .prepare(`SELECT ? <= datetime('now', '-${PIPELINE_QUIET_MINUTES} minutes') AS quiet`)
      .bind(last)
      .first<{ quiet: number }>();
    if (status === "failed") {
      await recordPipelineRun(db, caller.userId, task.id, last, "failed", oneLine(result) || "failed");
    } else if (quiet?.quiet) {
      await recordPipelineRun(db, caller.userId, task.id, last, "done");
    }
  }
  return { code: task.code, agent_status: status };
}

export function pipelineTools(caller: AgentCaller): PaTool[] {
  return [
    {
      name: "set_project_pipeline",
      title: "Save a project's pipeline works",
      description:
        "Replaces the whole Execution Pipeline grouping of one project: works in order, each with a title, a " +
        "one-line summary, a label (bug, low-risk or large-feature) and its ordered requirement / feature codes. " +
        "Every code must be an open item of this project and appear once. An empty list clears the project. " +
        "expected_change is last_change from get_task_context: if anything changed since, nothing is written " +
        "and the project is regrouped on a later run. Never changes requirements or features.",
      shape: {
        project: z.union([z.number().int(), z.string().min(1)]).describe("Project code (PRJ-001)"),
        expected_change: z.string().min(1).describe("last_change from get_task_context"),
        works: z
          .array(
            z.object({
              title: z.string().min(1),
              summary: z.string().describe("One line"),
              label: z.enum(["bug", "low-risk", "large-feature"]),
              codes: z.array(z.string().min(1)).min(1).describe("Ordered codes (FEA-001, REQ-001)"),
            }),
          )
          .describe("Pipeline works in the order to do them"),
      },
      annotations: WRITE,
      run: async (db, userId, { project, expected_change, works }) => {
        const p = await findPipelineProject(db, caller, project);
        const last = await projectLastChange(db, userId, p.id);
        if (last !== expected_change) {
          throw new ToolError(`${p.code} changed since you read it — nothing written; it will be regrouped on a later run`);
        }
        const saved = await replaceProjectPipeline(db, userId, p.id, works);
        await recordPipelineRun(db, userId, p.id, expected_change, "done");
        return { project: p.code, works: saved.map((w) => ({ title: w.title, label: w.label, codes: w.items.map((i) => i.code) })) };
      },
    },
  ];
}

/** Every tool an agent token sees: its agent tools + the allowed PA tools. */
/** Called after an agent's successful write to an action or requirement (FEA-061 co-review). */
export type AgentWriteHook = (write: { caller: string; target: { type: "action" | "node"; id: number } }) => void;

const REVIEWED_FIELDS = ["title", "summary", "detail_yaml"];

/**
 * Wraps the PA write tools so the co-review hook sees each action or
 * requirement another agent creates or rewrites. The write itself is
 * unchanged; the hook only schedules the review.
 */
function withWriteHook(tools: PaTool[], caller: AgentCaller, onWrite?: AgentWriteHook): PaTool[] {
  if (!onWrite) return tools;
  return tools.map((t) => {
    if (!["create_action", "update_action", "create_node", "update_node"].includes(t.name)) return t;
    return {
      ...t,
      run: async (db, userId, args) => {
        const result = (await t.run(db, userId, args)) as { action?: { id: number }; node?: { id: number; type: string } };
        const changed = t.name.startsWith("create_") || REVIEWED_FIELDS.some((f) => (args as Record<string, unknown>)?.[f] !== undefined);
        if (changed) {
          if (result?.action?.id) onWrite({ caller: caller.name, target: { type: "action", id: result.action.id } });
          else if (result?.node?.id && result.node.type === "requirement") onWrite({ caller: caller.name, target: { type: "node", id: result.node.id } });
        }
        return result;
      },
    };
  });
}

export function toolsForAgent(caller: AgentCaller, onWrite?: AgentWriteHook): PaTool[] {
  if (caller.name === TIDIER) {
    return [
      ...agentTools(caller),
      ...skillTools(caller),
      ...tidierTools(caller),
      ...PA_TOOLS.filter((t) => TIDIER_PA_TOOLS.has(t.name)),
    ];
  }
  if (caller.name === PIPELINE_AGENT) {
    return [
      ...agentTools(caller),
      ...skillTools(caller).filter((t) => PIPELINE_SKILL_TOOLS.has(t.name)),
      ...pipelineTools(caller),
      ...PA_TOOLS.filter((t) => TIDIER_PA_TOOLS.has(t.name)),
    ];
  }
  return [...agentTools(caller), ...skillTools(caller), ...withWriteHook(PA_TOOLS.filter((t) => AGENT_PA_TOOLS.has(t.name)), caller, onWrite)];
}

/* ── /agent-mcp ────────────────────────────────────────────── */

export const AGENT_MCP_PATH = "/agent-mcp";

const unauthorized = () =>
  Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }, { status: 401 });

export async function handleAgentMcp(
  req: Request,
  env: Env,
  onWrite?: (userId: string, write: Parameters<AgentWriteHook>[0]) => void,
): Promise<Response> {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const caller = token ? await resolveAgentToken(env.PA_DB, token) : null;
  if (!caller) return unauthorized();
  await touch(env.PA_DB, caller.agentId);
  const hook: AgentWriteHook | undefined = onWrite ? (w) => onWrite(caller.userId, w) : undefined;
  return handleMcp(req, env.PA_DB, caller.userId, toolsForAgent(caller, hook));
}

// Re-exported so callers can tell tool errors apart.
export { ToolError, WriteError };

/* ── Agent template (FEA-057) ──────────────────────────────── */

// Every agent is defined by exactly seven fields (schemas/agent.schema.json);
// nothing outside them is allowed. name, target, enabled and the token are
// platform identity, not part of the definition. Each agent also owns one
// agent_memory row, its domain memory, created together with the agent.

export const AGENT_FIELDS = ["role", "triggers", "memory", "inputs", "outputs", "boundaries", "approved_skills"] as const;

export interface ApprovedSkill {
  name: string;
  approved_on: string;
}

export interface AgentDefinition {
  role: string;
  triggers: string[];
  memory: string[];
  inputs: string[];
  outputs: string[];
  boundaries: string[];
  approved_skills: ApprovedSkill[];
}

export type DefinitionResult = { ok: true; data: AgentDefinition } | { ok: false; errors: FieldError[] };

/** Validates a definition (YAML text). A top-level key outside the seven is named as such. */
export function parseAgentDefinition(yamlText: unknown): DefinitionResult {
  if (typeof yamlText !== "string" || !yamlText.trim()) {
    return { ok: false, errors: [{ field: "definition_yaml", reason: "required: the seven template fields" }] };
  }
  const res = validate("agent", yamlText);
  if (res.ok) return { ok: true, data: res.data as unknown as AgentDefinition };
  return {
    ok: false,
    errors: res.errors.map((e) =>
      e.reason === "unknown field" && !/[.[]/.test(e.field)
        ? { field: e.field, reason: "not one of the seven template fields" }
        : e,
    ),
  };
}

/** Approved skills compared by content (order matters: it is the locked list). */
export function sameSkills(a: ApprovedSkill[], b: ApprovedSkill[]): boolean {
  const norm = (s: ApprovedSkill[]) => JSON.stringify(s.map((x) => [x.name, x.approved_on]));
  return norm(a) === norm(b);
}

/** Creates the agent's empty domain memory (no-op if it exists). */
export function createAgentMemory(db: D1Database, userId: string, name: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO agent_memory (agent_id, user_id)
       SELECT id, user_id FROM agents WHERE user_id = ? AND name = ?`,
    )
    .bind(userId, name);
}

/** The agent's domain memory points (empty when it has none yet). */
export function memoryPoints(pointsYaml: string | null | undefined): unknown[] {
  const points = yamlOf(pointsYaml).points;
  return Array.isArray(points) ? points : [];
}
