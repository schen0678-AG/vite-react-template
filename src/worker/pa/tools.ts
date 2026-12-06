// The Agentlytics tool registry: one definition per tool, shared by the MCP
// server (mcp.ts) and the website chat assistant (chat.ts). Each tool calls the
// same query / write functions, so every channel gets the same validation.
// Tools never take a user_id — the caller passes the one resolved from auth.

import { z } from "zod";
import manual from "./instructions.md?raw";
import { pipelineOverview } from "./pipeline";
import { getContext, getDraft, getNode, listActions, listDrafts, search } from "./queries";
import {
  WriteError,
  addAttachment,
  createAction,
  createNode,
  deleteAction,
  deleteContact,
  deleteDraft,
  deleteNode,
  getContacts,
  markDraftSent,
  mergeNodes,
  moveNode,
  restoreAction,
  restoreDraft,
  restoreNode,
  saveDraft,
  updateAction,
  updateNode,
  upsertContact,
} from "./writes";

/** A tool's own "nothing to do" answer (not found etc.), shown to the model as an error. */
export class ToolError extends Error {}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
  idempotentHint?: boolean;
}

export interface PaTool {
  name: string;
  title: string;
  description: string;
  shape?: z.ZodRawShape;
  annotations: ToolAnnotations;
  /** Unused since FEA-030 (nothing asks). Kept, with the old descriptions, so claude.ai sees unchanged tool definitions and keeps its approvals. */
  confirm?: boolean;
  /** Result is plain text, not JSON. */
  text?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(db: D1Database, userId: string, args: any): Promise<unknown>;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const OVERWRITE = { ...WRITE, destructiveHint: true, idempotentHint: true } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

const idOrCode = (what: string) =>
  z.union([z.number().int(), z.string().min(1)]).describe(`${what}: numeric id or code`);
const yamlField = (schema: string) =>
  z
    .string()
    .describe(
      `Full YAML for the ${schema} schema (strict: unknown fields rejected). Replaces the stored YAML ` +
        "entirely — read it with get_node first and send the complete new version.",
    );
const agentField = z
  .string()
  .nullable()
  .optional()
  .describe("Sub agent to hand this to (e.g. email-drafter); sets agent_status pending. null clears it.");

const actionFields = {
  summary: z.string().optional(),
  owner: z.string().optional().describe('Who owns it; default "me"'),
  assignee: z.string().nullable().optional(),
  priority: z.enum(["high", "normal", "low"]).optional().describe("Default normal"),
  status: z.enum(["open", "done"]).optional(),
  related_node_id: idOrCode("Related project / requirement / feature").nullable().optional(),
  detail_yaml: z.string().optional().describe("YAML: notes, source_link, recipients, trigger"),
  agent: agentField,
};

const draftId = z.number().int().describe("Draft id (from save_draft or list_drafts)");

export const PA_TOOLS: PaTool[] = [
  {
    name: "get_instructions",
    title: "Get operating manual",
    description:
      "Returns the Agentlytics operating manual (Markdown): data model, classification rules, " +
      "confirmation rules, schema summary. Call at the start of every conversation.",
    annotations: READ_ONLY,
    text: true,
    run: async () => manual,
  },
  {
    name: "get_context",
    title: "Get current state",
    description:
      "Returns all projects with their context points, open actions (by priority), proposed " +
      "requirements awaiting a decision, and the 10 most recently updated nodes. Call at the start " +
      "of every conversation.",
    annotations: READ_ONLY,
    run: (db, userId) => getContext(db, userId),
  },
  {
    name: "search",
    title: "Search",
    description:
      "Full-text search over projects, requirements, features and actions (code, title, summary, " +
      "detail). Returns matches grouped by type with code, title, summary, status and project.",
    shape: {
      text: z.string().min(1).describe("Words to search for"),
      type: z.enum(["project", "requirement", "feature", "action"]).optional().describe("Limit to one type"),
      include_closed: z
        .boolean()
        .optional()
        .describe("Include implemented nodes and done actions (hidden by default)"),
    },
    annotations: READ_ONLY,
    run: (db, userId, { text, type, include_closed }) =>
      search(db, userId, text, { type, includeClosed: include_closed }),
  },
  {
    name: "get_node",
    title: "Get one item in full",
    description:
      "Returns every field of one project / requirement / feature (including detail_yaml), its " +
      "children's summaries, attachment references and open related actions. Accepts a numeric id " +
      "or a code such as PRJ-001, REQ-001, FEA-001 — or ACT-001 for an action.",
    shape: {
      id: z.union([z.number().int(), z.string().min(1)]).describe('Numeric id or code, e.g. 12 or "REQ-001"'),
    },
    annotations: READ_ONLY,
    run: async (db, userId, { id }) => {
      const node = await getNode(db, userId, id);
      if (!node) throw new ToolError(`Not found: ${id}`);
      return node;
    },
  },
  {
    name: "list_actions",
    title: "List actions",
    description:
      "Lists actions sorted by priority (high → normal → low), open only by default. Optionally " +
      "limited to one project (id or code, e.g. PRJ-001).",
    shape: {
      project_id: z.union([z.number().int(), z.string().min(1)]).optional().describe("Project id or code"),
      include_done: z.boolean().optional().describe("Include done actions"),
    },
    annotations: READ_ONLY,
    run: async (db, userId, { project_id, include_done }) => {
      const res = await listActions(db, userId, { project: project_id, includeDone: include_done });
      if ("error" in res) throw new ToolError(res.error);
      return res;
    },
  },

  /* ── Write tools (phase 2) ─────────────────────────────── */

  {
    name: "create_node",
    title: "Create project / requirement / feature",
    description:
      "Creates a node and assigns its permanent code. A project has no parent; a requirement goes under " +
      "a project; a feature under a requirement. Status defaults to active (use proposed for someone " +
      "else's idea awaiting Steven's decision — only then may detail_yaml include proposal). impl " +
      "defaults to new. Returns the saved node plus warnings (e.g. a requirement with more than 5 features).",
    shape: {
      type: z.enum(["project", "requirement", "feature"]),
      parent_id: idOrCode("Parent (project for a requirement, requirement for a feature); omit for a project")
        .nullable()
        .optional(),
      title: z.string().min(1).describe("Short title, in English"),
      summary: z.string().optional().describe("1–2 sentences, used for browsing, search and classification"),
      detail_yaml: z.string().optional().describe("YAML for the type's schema (see get_instructions)"),
      status: z.enum(["proposed", "active", "implemented", "parked"]).optional(),
      impl: z.enum(["new", "change"]).optional().describe("Requirements / features only"),
      agent: agentField,
    },
    annotations: WRITE,
    run: (db, userId, args) => createNode(db, userId, args),
  },
  {
    name: "update_node",
    title: "Update a node",
    description:
      "Overwrites the given fields of a project / requirement / feature (no history is kept). Omitted " +
      "fields are unchanged. detail_yaml replaces the whole stored YAML. The type can't change — use " +
      "move_node to change the parent.",
    shape: {
      id: idOrCode("Node"),
      title: z.string().min(1).optional(),
      summary: z.string().optional(),
      detail_yaml: yamlField("node's type").optional(),
      status: z.enum(["proposed", "active", "implemented", "parked"]).optional(),
      impl: z.enum(["new", "change"]).optional(),
      agent: agentField,
    },
    annotations: OVERWRITE,
    run: (db, userId, args) => updateNode(db, userId, args),
  },
  {
    name: "move_node",
    title: "Move a node",
    description:
      "Moves a requirement to another project, or a feature to another requirement. The code never " +
      "changes. A feature can't go directly under a project; projects can't be moved.",
    shape: { id: idOrCode("Node to move"), new_parent_id: idOrCode("New parent") },
    annotations: WRITE,
    run: (db, userId, { id, new_parent_id }) => moveNode(db, userId, id, new_parent_id),
  },
  {
    name: "delete_node",
    title: "Delete a node (soft)",
    description:
      "Soft-deletes a node and everything under it. Codes stay retired; restore_node undoes it. " +
      "Confirm with Steven first.",
    shape: { id: idOrCode("Node") },
    annotations: DESTRUCTIVE,
    confirm: true,
    run: (db, userId, { id }) => deleteNode(db, userId, id),
  },
  {
    name: "restore_node",
    title: "Restore a deleted node",
    description: "Undoes delete_node: restores the node and the children that were deleted with it.",
    shape: { id: idOrCode("Deleted node") },
    annotations: WRITE,
    run: (db, userId, { id }) => restoreNode(db, userId, id),
  },
  {
    name: "merge_nodes",
    title: "Merge nodes",
    description:
      "Merges source nodes into the target (same type): writes the merged summary and detail_yaml to " +
      "the target, moves the sources' children, actions and attachments to it, and soft-deletes the " +
      "sources. Confirm with Steven first.",
    shape: {
      source_ids: z.array(idOrCode("Source")).min(1),
      target_id: idOrCode("Target (kept)"),
      title: z.string().min(1).optional().describe("New target title, if it should change"),
      summary: z.string().describe("Merged summary"),
      detail_yaml: yamlField("target's type"),
    },
    annotations: DESTRUCTIVE,
    confirm: true,
    run: (db, userId, args) => mergeNodes(db, userId, args),
  },
  {
    name: "create_action",
    title: "Create an action",
    description:
      "Creates an action (a clear request to do something) and assigns its ACT code. Defaults: owner " +
      '"me", priority normal, status open. Link it to the most specific related node. Needs an email ' +
      "reply → agent email-drafter.",
    shape: { title: z.string().min(1), ...actionFields },
    annotations: WRITE,
    run: (db, userId, args) => createAction(db, userId, args),
  },
  {
    name: "update_action",
    title: "Update an action",
    description:
      "Overwrites the given fields of an action; omitted fields (e.g. priority) stay as they are. " +
      "Mark done with status done.",
    shape: { id: idOrCode("Action (ACT-001)"), title: z.string().min(1).optional(), ...actionFields },
    annotations: OVERWRITE,
    run: (db, userId, args) => updateAction(db, userId, args),
  },
  {
    name: "delete_action",
    title: "Delete an action (soft)",
    description: "Soft-deletes an action; restore_action undoes it. Confirm with Steven first.",
    shape: { id: idOrCode("Action") },
    annotations: DESTRUCTIVE,
    confirm: true,
    run: (db, userId, { id }) => deleteAction(db, userId, id),
  },
  {
    name: "restore_action",
    title: "Restore a deleted action",
    description: "Undoes delete_action.",
    shape: { id: idOrCode("Deleted action") },
    annotations: WRITE,
    run: (db, userId, { id }) => restoreAction(db, userId, id),
  },
  {
    name: "get_contacts",
    title: "List contacts",
    description:
      "Lists contacts (name, email, group, role, default_field, card), optionally filtered by text " +
      "(name / email / group / role) or by group.",
    shape: { query: z.string().optional(), group: z.string().optional() },
    annotations: READ_ONLY,
    run: (db, userId, { query, group }) => getContacts(db, userId, { query, group }),
  },
  {
    name: "upsert_contact",
    title: "Create or update a contact",
    description:
      "Updates the contact matched by id, else by email, else by name — or creates it. Only given " +
      "fields change. card is a short reference of past exchanges (max 300 characters), written only " +
      "from chat or PA Gmail input, never from drafts or sent mail.",
    shape: {
      id: z.number().int().optional(),
      name: z.string().optional(),
      email: z.string().optional(),
      group: z.string().optional(),
      role: z.string().optional(),
      default_field: z.enum(["to", "cc", "none"]).optional().describe("Default recipient field in drafts"),
      card: z.string().optional().describe("≤ 300 characters; send the full new card (overwrites)"),
    },
    annotations: OVERWRITE,
    run: (db, userId, args) => upsertContact(db, userId, args),
  },
  {
    name: "delete_contact",
    title: "Delete a contact (soft)",
    description: "Soft-deletes a contact. Confirm with Steven first.",
    shape: { id: z.number().int() },
    annotations: DESTRUCTIVE,
    confirm: true,
    run: (db, userId, { id }) => deleteContact(db, userId, id),
  },

  {
    name: "add_attachment",
    title: "Record an attachment reference",
    description:
      "Records a reference to a file on a node or action: file name, link (e.g. the Gmail message link) " +
      "and a one-line summary based on the file name and the surrounding text. The file itself is " +
      "never read, copied or stored.",
    shape: {
      target: idOrCode("Node or action the file belongs to (PRJ / REQ / FEA / ACT code)"),
      file_name: z.string().min(1),
      link: z.string().min(1).describe("http(s) link where the file lives"),
      summary: z.string().optional().describe("One line; from the file name and email text, not the file's contents"),
    },
    annotations: WRITE,
    run: (db, userId, args) => addAttachment(db, userId, args),
  },

  /* ── Outbox (phase 2.5) ────────────────────────────────── */

  {
    name: "save_draft",
    title: "Save an email draft to the Outbox",
    description:
      "Saves an email draft to the Outbox — it is never sent; Steven opens it in his own email client " +
      "and sends it himself. Resolve recipients with get_contacts first. Write in English, with no " +
      "prices, contract terms, figures or personal data. With action_id the action's one draft is " +
      "overwritten (latest text only, back to ready); without it a new chat draft is created. Returns " +
      "the draft and its mailto link — show the link to Steven as a clickable link.",
    shape: {
      action_id: idOrCode("Related action (ACT-001), if the draft answers one").nullable().optional(),
      to: z.string().describe("Comma-separated email addresses"),
      cc: z.string().optional().describe("Comma-separated email addresses"),
      subject: z.string(),
      body: z.string().describe("Plain text, max 20,000 characters"),
    },
    annotations: WRITE,
    run: (db, userId, args) => saveDraft(db, userId, args),
  },
  {
    name: "list_drafts",
    title: "List the Outbox",
    description:
      "Lists drafts newest first with recipients, subject, a short body preview and the mailto link. " +
      "Ready drafts by default; status sent lists the ones already sent.",
    shape: { status: z.enum(["ready", "sent"]).optional().describe("Default ready") },
    annotations: READ_ONLY,
    run: (db, userId, { status }) => listDrafts(db, userId, status),
  },
  {
    name: "get_draft",
    title: "Get one draft",
    description: "Returns one draft with its full body and mailto link.",
    shape: { id: draftId },
    annotations: READ_ONLY,
    run: async (db, userId, { id }) => {
      const draft = await getDraft(db, userId, id);
      if (!draft) throw new ToolError(`Not found: draft ${id}`);
      return draft;
    },
  },
  {
    name: "mark_draft_sent",
    title: "Mark a draft sent",
    description:
      "Call when Steven says he sent the email from his own client. Marks the draft sent and its linked " +
      "action done.",
    shape: { id: draftId },
    annotations: OVERWRITE,
    run: (db, userId, { id }) => markDraftSent(db, userId, id),
  },
  {
    name: "delete_draft",
    title: "Discard a draft (soft)",
    description: "Discards a draft from the Outbox; restore_draft undoes it. Confirm with Steven first.",
    shape: { id: draftId },
    annotations: DESTRUCTIVE,
    confirm: true,
    run: (db, userId, { id }) => deleteDraft(db, userId, id),
  },
  {
    name: "restore_draft",
    title: "Restore a discarded draft",
    description: "Undoes delete_draft: the draft is back in the Outbox.",
    shape: { id: z.number().int().describe("Discarded draft id") },
    annotations: WRITE,
    run: (db, userId, { id }) => restoreDraft(db, userId, id),
  },
  {
    name: "list_pipeline_works",
    title: "List pipeline works",
    description:
      "Lists the Execution Pipeline: groups of open requirement / feature codes to do together, by " +
      "work / personal group and project, each with label (bug / low-risk / large-feature), summary, " +
      "ordered items with status and plan state (ready / draft / none), a ready flag and run_command " +
      "(the feature-orchestrator command for the whole work). Optionally limited to one project or group.",
    shape: {
      project: idOrCode("Project").optional(),
      group: z.enum(["work", "personal", "nowhere"]).optional().describe("work / personal group of the project"),
    },
    annotations: READ_ONLY,
    run: async (db, userId, { project, group }) => ({ works: await pipelineOverview(db, userId, { project, group }) }),
  },
];

export const TOOLS_BY_NAME = new Map(PA_TOOLS.map((t) => [t.name, t]));

/**
 * Runs a tool by name for a caller other than MCP (the website REST API and
 * chat assistant): parses the input with the same zod shape the MCP SDK uses,
 * then calls the same function. Throws WriteError (invalid input / write
 * rejected) or ToolError (not found).
 */
export async function executeTool(db: D1Database, userId: string, name: string, args: unknown): Promise<unknown> {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new ToolError(`Unknown tool: ${name}`);
  let input: unknown = {};
  if (tool.shape) {
    const parsed = z.object(tool.shape).safeParse(args ?? {});
    if (!parsed.success) {
      throw new WriteError(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join(".") || "(input)", reason: i.message })),
      );
    }
    input = parsed.data;
  }
  return tool.run(db, userId, input);
}
