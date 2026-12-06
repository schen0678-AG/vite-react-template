// Write-side operations for the Agentlytics PA (phase-2.md §3–4, Outbox in
// phase-2.5.md). Every
// statement is scoped by the user_id resolved from the token; another user's
// row looks exactly like a missing one ("Not found"). No history: updates
// overwrite. Deletes are soft. Validation (schema, enums, sensitive data) runs
// before a code is taken, so a rejected write never burns a code.

import { nextCode } from "./codes";
import { getDraft, getNode, parseRef, type Ref } from "./queries";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { prunePipeline } from "./pipeline";
import { checkSensitive } from "./sensitive";
import { conflictingPairs, tagsFromYaml } from "./tags";
import { refreshContentHash } from "./tidy";
import { validate, type FieldError, type SchemaType } from "./validate";

type NodeType = "project" | "requirement" | "feature";
type IdOrCode = string | number;

export class WriteError extends Error {
  constructor(
    message: string,
    readonly errors?: FieldError[],
  ) {
    super(message);
  }
}

const NODE_STATUS: Record<NodeType, readonly string[]> = {
  project: ["active", "parked"],
  requirement: ["proposed", "active", "implemented"],
  feature: ["proposed", "active", "implemented"],
};
const IMPL = ["new", "change"] as const;
const PRIORITY = ["high", "normal", "low"] as const;
const ACTION_STATUS = ["open", "done"] as const;
const DEFAULT_FIELD = ["to", "cc", "none"] as const;
const PARENT_TYPE: Record<NodeType, NodeType | null> = {
  project: null,
  requirement: "project",
  feature: "requirement",
};
const MAX_FEATURES = 5;
const MAX_CARD = 300;
const MAX_BODY = 20_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface NodeRow {
  id: number;
  code: string;
  type: NodeType;
  parent_id: number | null;
  status: string;
  detail_yaml: string;
  deleted_at: string | null;
}

interface ActionRow {
  id: number;
  code: string;
  deleted_at: string | null;
}

/* ── Helpers ───────────────────────────────────────────────── */

// Millisecond precision: restore matches rows deleted in the same operation by
// their exact deleted_at, so two deletes must never share a timestamp.
const now = () => new Date().toISOString();

function refOrThrow(idOrCode: IdOrCode): Ref {
  const ref = parseRef(idOrCode);
  if (!ref) throw new WriteError(`Not found: ${idOrCode}`);
  return ref;
}

function refWhere(ref: Ref, alias = ""): [string, string | number] {
  return ref.by === "id" ? [`${alias}id = ?`, ref.id] : [`${alias}code = ?`, ref.code];
}

async function findNode(
  db: D1Database,
  userId: string,
  idOrCode: IdOrCode,
  opts: { deleted?: boolean } = {},
): Promise<NodeRow> {
  const ref = refOrThrow(idOrCode);
  if (ref.by === "code" && ref.code.startsWith("ACT-")) throw new WriteError(`Not found: ${idOrCode}`);
  const [where, val] = refWhere(ref);
  const row = await db
    .prepare(
      `SELECT id, code, type, parent_id, status, detail_yaml, deleted_at FROM nodes
       WHERE user_id = ? AND deleted_at IS ${opts.deleted ? "NOT NULL" : "NULL"} AND ${where}`,
    )
    .bind(userId, val)
    .first<NodeRow>();
  if (!row) throw new WriteError(opts.deleted ? `No deleted item: ${idOrCode}` : `Not found: ${idOrCode}`);
  return row;
}

async function findAction(
  db: D1Database,
  userId: string,
  idOrCode: IdOrCode,
  opts: { deleted?: boolean } = {},
): Promise<ActionRow> {
  const ref = refOrThrow(idOrCode);
  if (ref.by === "code" && !ref.code.startsWith("ACT-")) throw new WriteError(`Not found: ${idOrCode}`);
  const [where, val] = refWhere(ref);
  const row = await db
    .prepare(
      `SELECT id, code, deleted_at FROM actions
       WHERE user_id = ? AND deleted_at IS ${opts.deleted ? "NOT NULL" : "NULL"} AND ${where}`,
    )
    .bind(userId, val)
    .first<ActionRow>();
  if (!row) throw new WriteError(opts.deleted ? `No deleted action: ${idOrCode}` : `Not found: ${idOrCode}`);
  return row;
}

function checkEnum(errors: FieldError[], field: string, value: unknown, allowed: readonly string[]) {
  if (value !== undefined && value !== null && !allowed.includes(value as string)) {
    errors.push({ field, reason: `must be one of: ${allowed.join(", ")}` });
  }
}

function checkText(errors: FieldError[], fields: Record<string, unknown>) {
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (field === "title" && typeof value === "string" && !value.trim()) {
      errors.push({ field, reason: "must not be empty" });
    }
    checkSensitive(field, value, errors);
  }
}

/** Validate a detail_yaml against its schema and scan every string in it. */
function checkYaml(
  errors: FieldError[],
  type: SchemaType,
  yamlText: string | undefined,
): Record<string, unknown> | undefined {
  if (yamlText === undefined) return undefined;
  const res = validate(type, yamlText);
  if (!res.ok) {
    for (const e of res.errors) {
      const field = e.field.startsWith("(") ? "detail_yaml" : `detail_yaml.${e.field}`;
      errors.push({ field, reason: e.reason });
    }
    return undefined;
  }
  checkSensitive("detail_yaml", res.data, errors);
  return res.data;
}

function throwIfErrors(errors: FieldError[]) {
  if (errors.length) throw new WriteError("Validation failed", errors);
}

/** Reserved tag pairs (work/personal, risk:low/risk:high) may not both sit on one item. */
function checkTags(errors: FieldError[], data: Record<string, unknown> | undefined) {
  for (const [a, b] of conflictingPairs(tagsFromYaml(data))) {
    errors.push({ field: "detail_yaml.tags", reason: `${a} and ${b} can't both be set on one item — keep one` });
  }
}

async function nextSortOrder(db: D1Database, userId: string, parentId: number | null): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM nodes
       WHERE user_id = ? AND parent_id IS ? AND deleted_at IS NULL`,
    )
    .bind(userId, parentId)
    .first<{ n: number }>();
  return row?.n ?? 1;
}

/** Warning (not an error) when a requirement holds more than 5 features. */
async function featureWarnings(db: D1Database, userId: string, requirementId: number): Promise<string[]> {
  const row = await db
    .prepare(
      `SELECT r.code, (SELECT COUNT(*) FROM nodes f WHERE f.user_id = r.user_id AND f.parent_id = r.id
                        AND f.type = 'feature' AND f.deleted_at IS NULL) AS n
       FROM nodes r WHERE r.user_id = ? AND r.id = ?`,
    )
    .bind(userId, requirementId)
    .first<{ code: string; n: number }>();
  return row && row.n > MAX_FEATURES
    ? [`${row.code} has ${row.n} features (guideline 3–5) — consider splitting it into two requirements`]
    : [];
}

function hasProposal(yamlData: Record<string, unknown> | undefined): boolean {
  return !!yamlData && yamlData.proposal !== undefined;
}

async function loadNode(db: D1Database, userId: string, code: string) {
  const node = await getNode(db, userId, code);
  if (!node) throw new WriteError(`Not found: ${code}`);
  return node;
}

/* ── Nodes ─────────────────────────────────────────────────── */

export interface CreateNodeInput {
  parent_id?: IdOrCode | null;
  type: NodeType;
  title: string;
  summary?: string;
  detail_yaml?: string;
  status?: string;
  impl?: string;
  agent?: string | null;
}

export async function createNode(db: D1Database, userId: string, input: CreateNodeInput) {
  const errors: FieldError[] = [];
  const parentType = PARENT_TYPE[input.type];
  let parent: NodeRow | null = null;

  if (!parentType) {
    if (input.parent_id !== undefined && input.parent_id !== null && input.parent_id !== "") {
      errors.push({ field: "parent_id", reason: "a project has no parent — omit parent_id" });
    }
  } else if (input.parent_id === undefined || input.parent_id === null || input.parent_id === "") {
    errors.push({ field: "parent_id", reason: `a ${input.type} must be under a ${parentType}` });
  } else {
    parent = await findNode(db, userId, input.parent_id);
    if (parent.type !== parentType) {
      errors.push({
        field: "parent_id",
        reason: `a ${input.type} must be under a ${parentType}; ${parent.code} is a ${parent.type}`,
      });
    }
  }

  const status = input.status ?? "active";
  checkEnum(errors, "status", status, NODE_STATUS[input.type]);
  let impl: string | null = null;
  if (input.type === "project") {
    if (input.impl) errors.push({ field: "impl", reason: "not used for projects" });
  } else {
    impl = input.impl ?? "new";
    checkEnum(errors, "impl", impl, IMPL);
  }
  checkText(errors, { title: input.title, summary: input.summary });
  const yamlData = checkYaml(errors, input.type, input.detail_yaml ?? "");
  checkTags(errors, yamlData);
  if (hasProposal(yamlData) && status !== "proposed") {
    errors.push({ field: "detail_yaml.proposal", reason: "only allowed when status is proposed" });
  }
  throwIfErrors(errors);

  const code = await nextCode(db, userId, input.type);
  const parentId = parent?.id ?? null;
  const sortOrder = await nextSortOrder(db, userId, parentId);
  const agent = input.agent || null;
  const inserted = await db
    .prepare(
      `INSERT INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, impl,
                          agent, agent_status, sort_order, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      userId,
      code,
      parentId,
      input.type,
      input.title.trim(),
      (input.summary ?? "").trim(),
      input.detail_yaml ?? "",
      status,
      impl,
      agent,
      agent ? "pending" : null,
      sortOrder,
      JSON.stringify(tagsFromYaml(yamlData)),
    )
    .first<{ id: number }>();

  const warnings = input.type === "feature" && parent ? await featureWarnings(db, userId, parent.id) : [];
  await refreshContentHash(db, userId, inserted!.id);
  return { node: await loadNode(db, userId, code), warnings };
}

export interface UpdateNodeInput {
  id: IdOrCode;
  title?: string;
  summary?: string;
  detail_yaml?: string;
  status?: string;
  impl?: string;
  agent?: string | null;
}

export async function updateNode(db: D1Database, userId: string, input: UpdateNodeInput) {
  const node = await findNode(db, userId, input.id);
  const errors: FieldError[] = [];
  checkEnum(errors, "status", input.status, NODE_STATUS[node.type]);
  if (input.impl !== undefined) {
    if (node.type === "project") errors.push({ field: "impl", reason: "not used for projects" });
    else checkEnum(errors, "impl", input.impl, IMPL);
  }
  checkText(errors, { title: input.title, summary: input.summary });
  const newYaml = checkYaml(errors, node.type, input.detail_yaml);
  checkTags(errors, newYaml);
  const finalStatus = input.status ?? node.status;
  const stored = validate(node.type, node.detail_yaml);
  const finalYaml = input.detail_yaml !== undefined ? newYaml : stored.ok ? stored.data : undefined;
  if (hasProposal(finalYaml) && finalStatus !== "proposed") {
    errors.push({
      field: "detail_yaml.proposal",
      reason: "only allowed when status is proposed — send the full detail_yaml without proposal",
    });
  }
  throwIfErrors(errors);

  const sets: string[] = [];
  const binds: (string | number | null)[] = [];
  const set = (col: string, val: string | number | null) => {
    sets.push(`${col} = ?`);
    binds.push(val);
  };
  if (input.title !== undefined) set("title", input.title.trim());
  if (input.summary !== undefined) set("summary", input.summary.trim());
  if (input.detail_yaml !== undefined) {
    set("detail_yaml", input.detail_yaml);
    set("tags", JSON.stringify(tagsFromYaml(newYaml)));
  }
  if (input.status !== undefined) set("status", input.status);
  if (input.impl !== undefined) set("impl", input.impl);
  if (input.agent !== undefined) {
    set("agent", input.agent || null);
    set("agent_status", input.agent ? "pending" : null);
    set("last_error", null);
  }
  if (!sets.length) throw new WriteError("Nothing to update — pass at least one field to change");

  await db
    .prepare(`UPDATE nodes SET ${sets.join(", ")}, updated_at = datetime('now') WHERE user_id = ? AND id = ?`)
    .bind(...binds, userId, node.id)
    .run();
  await refreshContentHash(db, userId, node.id);
  // FEA-064: an item that is no longer open leaves its pipeline work at once.
  if (input.status !== undefined) await prunePipeline(db, userId);
  return { node: await loadNode(db, userId, node.code), warnings: [] as string[] };
}

/**
 * Set a node's tags (website editor). Rewrites the `tags:` key of the stored
 * detail_yaml and saves it through updateNode, so validation is shared. An
 * empty list removes the key.
 */
export async function setNodeTags(db: D1Database, userId: string, id: IdOrCode, tags: string[]) {
  const node = await findNode(db, userId, id);
  let data: Record<string, unknown> = {};
  if (node.detail_yaml?.trim()) {
    const parsed = parseYaml(node.detail_yaml) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  }
  const clean = [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
  if (clean.length) data.tags = clean;
  else delete data.tags;
  const yaml = Object.keys(data).length ? stringifyYaml(data, { lineWidth: 0 }) : "";
  return updateNode(db, userId, { id: node.code, detail_yaml: yaml });
}

export async function moveNode(db: D1Database, userId: string, id: IdOrCode, newParentId: IdOrCode) {
  const node = await findNode(db, userId, id);
  const parentType = PARENT_TYPE[node.type];
  if (!parentType) throw new WriteError(`${node.code} is a project — projects can't be moved`);
  const parent = await findNode(db, userId, newParentId);
  if (parent.type !== parentType) {
    throw new WriteError("Validation failed", [
      {
        field: "new_parent_id",
        reason: `a ${node.type} must be under a ${parentType}; ${parent.code} is a ${parent.type}`,
      },
    ]);
  }
  if (parent.id !== node.parent_id) {
    const sortOrder = await nextSortOrder(db, userId, parent.id);
    await db
      .prepare(
        `UPDATE nodes SET parent_id = ?, sort_order = ?, updated_at = datetime('now')
         WHERE user_id = ? AND id = ?`,
      )
      .bind(parent.id, sortOrder, userId, node.id)
      .run();
  }
  const warnings = node.type === "feature" ? await featureWarnings(db, userId, parent.id) : [];
  return { node: await loadNode(db, userId, node.code), warnings };
}

// The node and its descendants (two levels at most: project → req → feature).
const SUBTREE = `(id = ?2 OR parent_id = ?2 OR parent_id IN (SELECT id FROM nodes WHERE user_id = ?1 AND parent_id = ?2))`;

export async function deleteNode(db: D1Database, userId: string, id: IdOrCode) {
  const node = await findNode(db, userId, id);
  const res = await db
    .prepare(
      `UPDATE nodes SET deleted_at = ?3 WHERE user_id = ?1 AND deleted_at IS NULL AND ${SUBTREE}
       RETURNING code`,
    )
    .bind(userId, node.id, now())
    .all<{ code: string }>();
  await prunePipeline(db, userId); // FEA-064
  return {
    deleted: res.results.map((r) => r.code).sort(),
    note: `Soft-deleted. restore_node("${node.code}") brings it back with the same codes.`,
  };
}

export async function restoreNode(db: D1Database, userId: string, id: IdOrCode) {
  const node = await findNode(db, userId, id, { deleted: true });
  if (node.parent_id !== null) {
    const parent = await db
      .prepare("SELECT code, deleted_at FROM nodes WHERE user_id = ? AND id = ?")
      .bind(userId, node.parent_id)
      .first<{ code: string; deleted_at: string | null }>();
    if (parent?.deleted_at) {
      throw new WriteError(`Its parent ${parent.code} is deleted — restore ${parent.code} first`);
    }
  }
  // Only rows deleted together with this node; children deleted separately stay deleted.
  const res = await db
    .prepare(
      `UPDATE nodes SET deleted_at = NULL WHERE user_id = ?1 AND deleted_at = ?3 AND ${SUBTREE}
       RETURNING code`,
    )
    .bind(userId, node.id, node.deleted_at)
    .all<{ code: string }>();
  return { restored: res.results.map((r) => r.code).sort(), node: await loadNode(db, userId, node.code) };
}

export interface MergeNodesInput {
  source_ids: IdOrCode[];
  target_id: IdOrCode;
  title?: string;
  summary: string;
  detail_yaml: string;
}

export async function mergeNodes(db: D1Database, userId: string, input: MergeNodesInput) {
  const target = await findNode(db, userId, input.target_id);
  const sources: NodeRow[] = [];
  for (const s of input.source_ids) {
    const src = await findNode(db, userId, s);
    if (src.id === target.id) throw new WriteError(`${src.code} is the target — it can't also be a source`);
    if (src.type !== target.type) {
      throw new WriteError(`Can't merge ${src.code} (${src.type}) into ${target.code} (${target.type}) — types must match`);
    }
    if (!sources.some((x) => x.id === src.id)) sources.push(src);
  }
  if (!sources.length) throw new WriteError("source_ids must name at least one node");

  const errors: FieldError[] = [];
  checkText(errors, { title: input.title, summary: input.summary });
  const yamlData = checkYaml(errors, target.type, input.detail_yaml);
  if (hasProposal(yamlData) && target.status !== "proposed") {
    errors.push({ field: "detail_yaml.proposal", reason: "only allowed when status is proposed" });
  }
  throwIfErrors(errors);

  const ids = JSON.stringify(sources.map((s) => s.id));
  const inSources = "IN (SELECT value FROM json_each(?))";
  const ts = now();
  const titleSet = input.title !== undefined ? "title = ?," : "";
  const targetBinds = input.title !== undefined ? [input.title.trim()] : [];
  // D1 runs a batch as one transaction.
  await db.batch([
    db
      .prepare(
        `UPDATE nodes SET ${titleSet} summary = ?, detail_yaml = ?, updated_at = datetime('now')
         WHERE user_id = ? AND id = ?`,
      )
      .bind(...targetBinds, input.summary.trim(), input.detail_yaml, userId, target.id),
    db
      .prepare(
        `UPDATE nodes SET parent_id = ?, updated_at = datetime('now')
         WHERE user_id = ? AND deleted_at IS NULL AND parent_id ${inSources}`,
      )
      .bind(target.id, userId, ids),
    db
      .prepare(`UPDATE actions SET related_node_id = ? WHERE user_id = ? AND related_node_id ${inSources}`)
      .bind(target.id, userId, ids),
    db
      .prepare(`UPDATE attachments SET node_id = ? WHERE user_id = ? AND node_id ${inSources}`)
      .bind(target.id, userId, ids),
    db.prepare(`UPDATE nodes SET deleted_at = ? WHERE user_id = ? AND id ${inSources}`).bind(ts, userId, ids),
  ]);

  await refreshContentHash(db, userId, target.id);
  await prunePipeline(db, userId); // FEA-064: merged sources are soft-deleted
  const warnings = target.type === "requirement" ? await featureWarnings(db, userId, target.id) : [];
  return {
    merged: sources.map((s) => s.code),
    node: await loadNode(db, userId, target.code),
    warnings,
  };
}

/* ── Actions ───────────────────────────────────────────────── */

export interface ActionInput {
  title?: string;
  summary?: string;
  owner?: string;
  assignee?: string | null;
  priority?: string;
  status?: string;
  related_node_id?: IdOrCode | null;
  detail_yaml?: string;
  agent?: string | null;
}

async function checkAction(db: D1Database, userId: string, input: ActionInput, errors: FieldError[]) {
  checkEnum(errors, "priority", input.priority, PRIORITY);
  checkEnum(errors, "status", input.status, ACTION_STATUS);
  checkText(errors, {
    title: input.title,
    summary: input.summary,
    owner: input.owner,
    assignee: input.assignee,
  });
  checkYaml(errors, "action", input.detail_yaml);
  if (input.related_node_id === undefined || input.related_node_id === null || input.related_node_id === "") {
    return input.related_node_id === undefined ? undefined : null;
  }
  return (await findNode(db, userId, input.related_node_id)).id;
}

export async function createAction(db: D1Database, userId: string, input: ActionInput & { title: string }) {
  const errors: FieldError[] = [];
  const relatedId = await checkAction(db, userId, input, errors);
  throwIfErrors(errors);

  const code = await nextCode(db, userId, "action");
  const agent = input.agent || null;
  await db
    .prepare(
      `INSERT INTO actions (user_id, code, title, summary, owner, assignee, priority, status,
                            related_node_id, detail_yaml, agent, agent_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      userId,
      code,
      input.title.trim(),
      (input.summary ?? "").trim(),
      input.owner?.trim() || "me",
      input.assignee?.trim() || null,
      input.priority ?? "normal",
      input.status ?? "open",
      relatedId ?? null,
      input.detail_yaml ?? "",
      agent,
      agent ? "pending" : null,
    )
    .run();
  return { action: await loadNode(db, userId, code), warnings: [] as string[] };
}

export async function updateAction(db: D1Database, userId: string, input: ActionInput & { id: IdOrCode }) {
  const action = await findAction(db, userId, input.id);
  const errors: FieldError[] = [];
  const relatedId = await checkAction(db, userId, input, errors);
  throwIfErrors(errors);

  const sets: string[] = [];
  const binds: (string | number | null)[] = [];
  const set = (col: string, val: string | number | null) => {
    sets.push(`${col} = ?`);
    binds.push(val);
  };
  if (input.title !== undefined) set("title", input.title.trim());
  if (input.summary !== undefined) set("summary", input.summary.trim());
  if (input.owner !== undefined) set("owner", input.owner.trim() || "me");
  if (input.assignee !== undefined) set("assignee", input.assignee?.trim() || null);
  if (input.priority !== undefined) set("priority", input.priority);
  if (input.status !== undefined) set("status", input.status);
  if (relatedId !== undefined) set("related_node_id", relatedId);
  if (input.detail_yaml !== undefined) set("detail_yaml", input.detail_yaml);
  if (input.agent !== undefined) {
    set("agent", input.agent || null);
    set("agent_status", input.agent ? "pending" : null);
    set("last_error", null);
  }
  if (!sets.length) throw new WriteError("Nothing to update — pass at least one field to change");

  await db
    .prepare(`UPDATE actions SET ${sets.join(", ")}, updated_at = datetime('now') WHERE user_id = ? AND id = ?`)
    .bind(...binds, userId, action.id)
    .run();
  return { action: await loadNode(db, userId, action.code), warnings: [] as string[] };
}

export async function deleteAction(db: D1Database, userId: string, id: IdOrCode) {
  const action = await findAction(db, userId, id);
  await db
    .prepare("UPDATE actions SET deleted_at = ? WHERE user_id = ? AND id = ?")
    .bind(now(), userId, action.id)
    .run();
  return { deleted: [action.code], note: `Soft-deleted. restore_action("${action.code}") brings it back.` };
}

export async function restoreAction(db: D1Database, userId: string, id: IdOrCode) {
  const action = await findAction(db, userId, id, { deleted: true });
  await db
    .prepare("UPDATE actions SET deleted_at = NULL WHERE user_id = ? AND id = ?")
    .bind(userId, action.id)
    .run();
  return { restored: [action.code], action: await loadNode(db, userId, action.code) };
}

/* ── Contacts ──────────────────────────────────────────────── */

const CONTACT_COLS = `id, name, email, "group", role, default_field, card, updated_at`;

export async function getContacts(db: D1Database, userId: string, opts: { query?: string; group?: string } = {}) {
  const filters = ["user_id = ?", "deleted_at IS NULL"];
  const binds: string[] = [userId];
  if (opts.query?.trim()) {
    const like = `%${opts.query.trim().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    filters.push(`(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR "group" LIKE ? ESCAPE '\\' OR role LIKE ? ESCAPE '\\')`);
    binds.push(like, like, like, like);
  }
  if (opts.group?.trim()) {
    filters.push(`lower("group") = lower(?)`);
    binds.push(opts.group.trim());
  }
  const res = await db
    .prepare(`SELECT ${CONTACT_COLS} FROM contacts WHERE ${filters.join(" AND ")} ORDER BY "group", name`)
    .bind(...binds)
    .all();
  return { contacts: res.results };
}

export interface ContactInput {
  id?: number;
  name?: string;
  email?: string;
  group?: string;
  role?: string;
  default_field?: string;
  card?: string;
}

export async function upsertContact(db: D1Database, userId: string, input: ContactInput) {
  const errors: FieldError[] = [];
  checkEnum(errors, "default_field", input.default_field, DEFAULT_FIELD);
  if (input.card !== undefined && input.card.length > MAX_CARD) {
    errors.push({ field: "card", reason: `is ${input.card.length} characters; max ${MAX_CARD} — distil it` });
  }
  if (input.email && !EMAIL_RE.test(input.email.trim())) {
    errors.push({ field: "email", reason: "not a valid email address" });
  }
  if (input.name !== undefined && !input.name.trim()) errors.push({ field: "name", reason: "must not be empty" });
  checkText(errors, { name: input.name, group: input.group, role: input.role, card: input.card });
  throwIfErrors(errors);

  // Match: id, else email (case-insensitive), else exact name.
  let existing: { id: number } | null = null;
  const live = "user_id = ? AND deleted_at IS NULL";
  if (input.id !== undefined) {
    existing = await db.prepare(`SELECT id FROM contacts WHERE ${live} AND id = ?`).bind(userId, input.id).first();
    if (!existing) throw new WriteError(`Not found: contact ${input.id}`);
  } else if (input.email?.trim()) {
    existing = await db
      .prepare(`SELECT id FROM contacts WHERE ${live} AND lower(email) = lower(?)`)
      .bind(userId, input.email.trim())
      .first();
  }
  if (!existing && input.id === undefined && input.name?.trim()) {
    existing = await db
      .prepare(`SELECT id FROM contacts WHERE ${live} AND lower(name) = lower(?) AND (email = '' OR ? = '')`)
      .bind(userId, input.name.trim(), input.email?.trim() ?? "")
      .first();
  }

  const fields: [string, string | undefined][] = [
    ["name", input.name?.trim()],
    ["email", input.email?.trim()],
    ['"group"', input.group?.trim()],
    ["role", input.role?.trim()],
    ["default_field", input.default_field],
    ["card", input.card?.trim()],
  ];
  const given = fields.filter(([, v]) => v !== undefined) as [string, string][];

  let id: number;
  let created = false;
  if (existing) {
    if (!given.length) throw new WriteError("Nothing to update — pass at least one field to change");
    await db
      .prepare(
        `UPDATE contacts SET ${given.map(([c]) => `${c} = ?`).join(", ")}, updated_at = datetime('now')
         WHERE user_id = ? AND id = ?`,
      )
      .bind(...given.map(([, v]) => v), userId, existing.id)
      .run();
    id = existing.id;
  } else {
    if (!input.name?.trim()) {
      throw new WriteError("Validation failed", [{ field: "name", reason: "required for a new contact" }]);
    }
    const row = await db
      .prepare(
        `INSERT INTO contacts (user_id, ${given.map(([c]) => c).join(", ")})
         VALUES (?, ${given.map(() => "?").join(", ")}) RETURNING id`,
      )
      .bind(userId, ...given.map(([, v]) => v))
      .first<{ id: number }>();
    id = row!.id;
    created = true;
  }
  const contact = await db
    .prepare(`SELECT ${CONTACT_COLS} FROM contacts WHERE user_id = ? AND id = ?`)
    .bind(userId, id)
    .first();
  return { created, contact };
}

export async function deleteContact(db: D1Database, userId: string, id: number) {
  const res = await db
    .prepare("UPDATE contacts SET deleted_at = ? WHERE user_id = ? AND id = ? AND deleted_at IS NULL RETURNING name")
    .bind(now(), userId, id)
    .first<{ name: string }>();
  if (!res) throw new WriteError(`Not found: contact ${id}`);
  return { deleted: res.name };
}

/* ── Attachment references ─────────────────────────────────── */

// A reference only: the file stays where it is (the PA Gmail message, or
// wherever Steven keeps it). Its contents are never read or copied.

export interface AttachmentInput {
  target: IdOrCode;
  file_name: string;
  link: string;
  summary?: string;
}

export async function addAttachment(db: D1Database, userId: string, input: AttachmentInput) {
  const errors: FieldError[] = [];
  if (!input.file_name.trim()) errors.push({ field: "file_name", reason: "must not be empty" });
  if (!/^https?:\/\/\S+$/i.test(input.link.trim())) {
    errors.push({ field: "link", reason: "must be an http(s) link (e.g. the Gmail message link)" });
  }
  checkText(errors, { file_name: input.file_name, summary: input.summary });
  throwIfErrors(errors);

  const ref = refOrThrow(input.target);
  const isAction = ref.by === "code" && ref.code.startsWith("ACT-");
  const target = isAction ? await findAction(db, userId, input.target) : await findNode(db, userId, input.target);
  const row = await db
    .prepare(
      `INSERT INTO attachments (user_id, node_id, action_id, file_name, link, summary)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id, file_name, link, summary`,
    )
    .bind(
      userId,
      isAction ? null : target.id,
      isAction ? target.id : null,
      input.file_name.trim(),
      input.link.trim(),
      (input.summary ?? "").trim(),
    )
    .first();
  return { attached_to: target.code, attachment: row };
}

/* ── Drafts (the Outbox) ───────────────────────────────────── */

// Agentlytics never sends: a draft waits in the Outbox until Steven sends it
// from his own email client and marks it sent.

export interface DraftInput {
  action_id?: IdOrCode | null;
  to: string;
  cc?: string;
  subject: string;
  body: string;
}

/** Validates a comma-separated address list; returns it normalised ("a@x.com, b@y.com"). */
function checkAddresses(errors: FieldError[], field: string, raw: string | undefined, required: boolean): string {
  const parts = (raw ?? "").split(",").map((a) => a.trim());
  if (parts.length === 1 && !parts[0]) {
    if (required) errors.push({ field, reason: "at least one email address is required" });
    return "";
  }
  parts.forEach((a, i) => {
    if (!EMAIL_RE.test(a)) errors.push({ field: `${field}[${i}]`, reason: a ? "not a valid email address" : "empty address" });
  });
  return parts.join(", ");
}

async function findDraft(db: D1Database, userId: string, id: number, opts: { deleted?: boolean } = {}) {
  const row = await db
    .prepare(
      `SELECT id, action_id, deleted_at FROM drafts
       WHERE user_id = ? AND id = ? AND deleted_at IS ${opts.deleted ? "NOT NULL" : "NULL"}`,
    )
    .bind(userId, id)
    .first<{ id: number; action_id: number | null; deleted_at: string | null }>();
  if (!row) throw new WriteError(opts.deleted ? `No deleted draft: ${id}` : `Not found: draft ${id}`);
  return row;
}

async function loadDraft(db: D1Database, userId: string, id: number) {
  const draft = await getDraft(db, userId, id);
  if (!draft) throw new WriteError(`Not found: draft ${id}`);
  return draft;
}

export async function saveDraft(db: D1Database, userId: string, input: DraftInput) {
  const errors: FieldError[] = [];
  const to = checkAddresses(errors, "to", input.to, true);
  const cc = checkAddresses(errors, "cc", input.cc, false);
  if (!input.subject?.trim()) errors.push({ field: "subject", reason: "must not be empty" });
  if (!input.body?.trim()) errors.push({ field: "body", reason: "must not be empty" });
  else if (input.body.length > MAX_BODY) {
    errors.push({ field: "body", reason: `is ${input.body.length} characters; max ${MAX_BODY}` });
  }
  checkText(errors, { subject: input.subject, body: input.body });
  const hasAction = input.action_id !== undefined && input.action_id !== null && input.action_id !== "";
  const action = hasAction ? await findAction(db, userId, input.action_id!) : null;
  throwIfErrors(errors);

  const existed = action
    ? await db
        .prepare("SELECT 1 FROM drafts WHERE user_id = ? AND action_id = ? AND deleted_at IS NULL")
        .bind(userId, action.id)
        .first()
    : null;
  // One live draft per action: saving again overwrites it and puts it back to ready.
  const row = await db
    .prepare(
      `INSERT INTO drafts (user_id, action_id, "to", cc, subject, body) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, action_id) WHERE action_id IS NOT NULL AND deleted_at IS NULL DO UPDATE SET
         "to" = excluded."to", cc = excluded.cc, subject = excluded.subject, body = excluded.body,
         status = 'ready', sent_at = NULL, updated_at = datetime('now')
       RETURNING id`,
    )
    .bind(userId, action?.id ?? null, to, cc, input.subject.trim(), input.body)
    .first<{ id: number }>();
  return { created: !existed, draft: await loadDraft(db, userId, row!.id) };
}

export async function markDraftSent(db: D1Database, userId: string, id: number) {
  const draft = await findDraft(db, userId, id);
  const ts = now();
  const stmts = [
    db.prepare("UPDATE drafts SET status = 'sent', sent_at = ?, updated_at = datetime('now') WHERE user_id = ? AND id = ?").bind(ts, userId, draft.id),
  ];
  if (draft.action_id !== null) {
    stmts.push(
      db
        .prepare("UPDATE actions SET status = 'done', updated_at = datetime('now') WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, draft.action_id),
    );
  }
  await db.batch(stmts);
  return { draft: await loadDraft(db, userId, draft.id) };
}

export async function deleteDraft(db: D1Database, userId: string, id: number) {
  const draft = await findDraft(db, userId, id);
  await db.prepare("UPDATE drafts SET deleted_at = ? WHERE user_id = ? AND id = ?").bind(now(), userId, draft.id).run();
  return { deleted: draft.id, note: `Discarded. restore_draft(${draft.id}) brings it back.` };
}

export async function restoreDraft(db: D1Database, userId: string, id: number) {
  const draft = await findDraft(db, userId, id, { deleted: true });
  if (draft.action_id !== null) {
    const live = await db
      .prepare("SELECT id FROM drafts WHERE user_id = ? AND action_id = ? AND deleted_at IS NULL")
      .bind(userId, draft.action_id)
      .first<{ id: number }>();
    if (live) {
      throw new WriteError(`Its action already has a live draft (${live.id}) — delete that one first`);
    }
  }
  await db.prepare("UPDATE drafts SET deleted_at = NULL WHERE user_id = ? AND id = ?").bind(userId, draft.id).run();
  return { draft: await loadDraft(db, userId, draft.id) };
}
