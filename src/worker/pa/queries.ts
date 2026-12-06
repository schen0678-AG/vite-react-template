// Read-side queries for the Agentlytics PA. Every query is scoped by the
// user_id resolved from the token and excludes soft-deleted rows. Lists return
// title + summary only; YAML is returned only by getNode.

import { parse } from "yaml";
import { buildMailto } from "./outbox";
import { parseTags, splitTagQuery, tagInfo } from "./tags";

type Row = Record<string, unknown>;

export interface ContextPoint {
  point: string;
  from?: string;
  link?: string;
}

export interface NodeSummary {
  id: number;
  code: string;
  type: "project" | "requirement" | "feature";
  title: string;
  summary: string;
  status: string;
  project: string | null; // "PRJ-001 UP Power"
  updated_at: string;
}

export interface ActionSummary {
  id: number;
  code: string;
  title: string;
  summary: string;
  priority: "high" | "normal" | "low";
  status: "open" | "done";
  owner: string;
  assignee: string | null;
  related: string | null; // code of the related node
  project: string | null;
  agent: string | null;
  agent_status: string | null;
  last_error: string | null;
  updated_at: string;
  /** Open co-review flags (FEA-061); present only when there are some. */
  review_flags?: ReviewFlag[];
}

/** A co-review flag the Solar Domain Expert left on an item (FEA-061). */
export interface ReviewFlag {
  id: number;
  reason: string;
  decision_point: string;
  raised_by: string | null;
  created_at: string;
}

const FLAG_COLS = "id, reason, decision_point, raised_by, created_at";

async function flagsOf(db: D1Database, userId: string, type: "action" | "node", id: unknown): Promise<ReviewFlag[]> {
  return (
    await db
      .prepare(`SELECT ${FLAG_COLS} FROM review_flags WHERE user_id = ? AND target_type = ? AND target_id = ? AND status = 'open' ORDER BY id`)
      .bind(userId, type, id as number)
      .all<ReviewFlag>()
  ).results;
}

/* ── SQL fragments ─────────────────────────────────────────── */

// Resolve the root project of node `n` (project → itself, requirement → parent,
// feature → grandparent). Requires joins p (parent) and g (grandparent).
const NODE_JOINS = `
  LEFT JOIN nodes p ON p.id = n.parent_id
  LEFT JOIN nodes g ON g.id = p.parent_id`;
const NODE_PROJECT = `
  CASE n.type WHEN 'project' THEN n.code || ' ' || n.title
              WHEN 'requirement' THEN p.code || ' ' || p.title
              ELSE g.code || ' ' || g.title END`;
const NODE_COLS = `n.id, n.code, n.type, n.title, n.summary, n.status, n.updated_at,
  ${NODE_PROJECT} AS project`;

// Same for actions via related_node_id (r = related node, rp, rg its ancestors).
const ACTION_JOINS = `
  LEFT JOIN nodes r  ON r.id = a.related_node_id AND r.deleted_at IS NULL
  LEFT JOIN nodes rp ON rp.id = r.parent_id
  LEFT JOIN nodes rg ON rg.id = rp.parent_id`;
const ACTION_PROJECT = `
  CASE r.type WHEN 'project' THEN r.code || ' ' || r.title
              WHEN 'requirement' THEN rp.code || ' ' || rp.title
              WHEN 'feature' THEN rg.code || ' ' || rg.title END`;
const ACTION_PROJECT_ID = `
  CASE r.type WHEN 'project' THEN r.id WHEN 'requirement' THEN rp.id WHEN 'feature' THEN rg.id END`;
const ACTION_COLS = `a.id, a.code, a.title, a.summary, a.priority, a.status, a.owner, a.assignee,
  r.code AS related, ${ACTION_PROJECT} AS project, a.agent, a.agent_status, a.last_error, a.updated_at`;
const PRIORITY_ORDER = `CASE a.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END`;

/* ── Helpers ───────────────────────────────────────────────── */

function contextPoints(detailYaml: string): ContextPoint[] {
  if (!detailYaml.trim()) return [];
  try {
    const data = parse(detailYaml) as { context?: ContextPoint[] } | null;
    return Array.isArray(data?.context) ? data.context : [];
  } catch {
    return [];
  }
}

const CODE_RE = /^(PRJ|REQ|FEA|ACT)-\d+$/i;

export type Ref = { by: "id"; id: number } | { by: "code"; code: string };

export function parseRef(idOrCode: string | number): Ref | null {
  if (typeof idOrCode === "number") return Number.isInteger(idOrCode) ? { by: "id", id: idOrCode } : null;
  const s = idOrCode.trim();
  if (/^\d+$/.test(s)) return { by: "id", id: Number(s) };
  if (CODE_RE.test(s)) return { by: "code", code: s.toUpperCase() };
  return null;
}

/* ── get_context ───────────────────────────────────────────── */

export async function getContext(db: D1Database, userId: string) {
  const [projects, actions, proposed, recent] = await db.batch([
    db
      .prepare(
        `SELECT id, code, title, summary, status, detail_yaml FROM nodes
         WHERE user_id = ? AND type = 'project' AND deleted_at IS NULL
         ORDER BY sort_order, code`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT ${ACTION_COLS} FROM actions a ${ACTION_JOINS}
         WHERE a.user_id = ? AND a.deleted_at IS NULL AND a.status = 'open'
         ORDER BY ${PRIORITY_ORDER}, a.updated_at DESC`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT ${NODE_COLS} FROM nodes n ${NODE_JOINS}
         WHERE n.user_id = ? AND n.deleted_at IS NULL AND n.type = 'requirement' AND n.status = 'proposed'
         ORDER BY n.updated_at DESC`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT ${NODE_COLS} FROM nodes n ${NODE_JOINS}
         WHERE n.user_id = ? AND n.deleted_at IS NULL AND n.status <> 'implemented'
         ORDER BY n.updated_at DESC, n.id DESC LIMIT 10`,
      )
      .bind(userId),
  ]);

  return {
    projects: (projects.results as Row[]).map((p) => ({
      id: p.id as number,
      code: p.code as string,
      title: p.title as string,
      summary: p.summary as string,
      status: p.status as string,
      context: contextPoints(p.detail_yaml as string),
    })),
    open_actions: actions.results as unknown as ActionSummary[],
    proposed_requirements: proposed.results as unknown as NodeSummary[],
    recently_updated: recent.results as unknown as NodeSummary[],
  };
}

/* ── search ────────────────────────────────────────────────── */

export type SearchType = "project" | "requirement" | "feature" | "action";

// Turn free text into an FTS5 query of quoted prefix terms, so user input can
// never be interpreted as FTS syntax.
function ftsQuery(text: string, joiner: "AND" | "OR"): string | null {
  const terms = text
    .split(/[\s"'`(){}[\]:^*+\-,.;!?/\\|<>=]+/u)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"*`).join(` ${joiner} `);
}

export async function search(
  db: D1Database,
  userId: string,
  text: string,
  opts: { type?: SearchType; includeClosed?: boolean } = {},
) {
  // `tag:<name>` tokens filter nodes by effective tags (AND); the rest is the text query.
  const { text: words, tags: wantTags } = splitTagQuery(text);
  const query = text;
  text = words;
  const hits = new Map<string, number>(); // "node:12" → rank order
  const addHits = (rows: Row[]) => {
    for (const r of rows) {
      const key = `${r.kind}:${r.ref_id}`;
      if (!hits.has(key)) hits.set(key, hits.size);
    }
  };

  for (const joiner of ["AND", "OR"] as const) {
    const q = ftsQuery(text, joiner);
    if (!q) break;
    const res = await db
      .prepare(
        `SELECT kind, ref_id FROM search_fts WHERE search_fts MATCH ? AND user_id = ?
         ORDER BY rank LIMIT 50`,
      )
      .bind(q, userId)
      .all();
    addHits(res.results as Row[]);
    if (hits.size) break;
  }

  // Fallback for text the tokenizer splits poorly (e.g. Chinese without spaces).
  if (!hits.size && text.trim()) {
    const like = `%${text.trim().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const res = await db
      .prepare(
        `SELECT kind, ref_id FROM search_fts
         WHERE user_id = ?1 AND (title LIKE ?2 ESCAPE '\\' OR summary LIKE ?2 ESCAPE '\\'
                                 OR detail LIKE ?2 ESCAPE '\\' OR code LIKE ?2 ESCAPE '\\')
         LIMIT 50`,
      )
      .bind(userId, like)
      .all();
    addHits(res.results as Row[]);
  }

  const nodeIds: number[] = [];
  const actionIds: number[] = [];
  for (const key of hits.keys()) {
    const [kind, id] = key.split(":");
    (kind === "node" ? nodeIds : actionIds).push(Number(id));
  }

  const rank = (kind: string, id: number) => hits.get(`${kind}:${id}`) ?? 0;
  const groups = {
    projects: [] as NodeSummary[],
    requirements: [] as NodeSummary[],
    features: [] as NodeSummary[],
    actions: [] as ActionSummary[],
  };

  const wantNodes = !opts.type || opts.type !== "action";
  // Tags exist only on nodes, so a tag filter leaves actions out.
  const wantActions = (!opts.type || opts.type === "action") && !wantTags.length;
  const tagsOnly = wantTags.length > 0 && !text;

  if (wantNodes && (nodeIds.length || tagsOnly)) {
    const typeFilter = opts.type ? `AND n.type = '${opts.type}'` : "";
    const closedFilter = opts.includeClosed ? "" : "AND n.status <> 'implemented'";
    const idFilter = tagsOnly ? "" : "AND n.id IN (SELECT value FROM json_each(?))";
    const stmt = db.prepare(
      `SELECT ${NODE_COLS}, n.tags AS _tags, p.tags AS _ptags, g.tags AS _gtags FROM nodes n ${NODE_JOINS}
       WHERE n.user_id = ? AND n.deleted_at IS NULL ${typeFilter} ${closedFilter} ${idFilter}
       ORDER BY n.updated_at DESC LIMIT 200`,
    );
    const res = await (tagsOnly ? stmt.bind(userId) : stmt.bind(userId, JSON.stringify(nodeIds))).all<
      NodeSummary & { _tags: string; _ptags: string | null; _gtags: string | null }
    >();
    const rows = res.results
      .map(({ _tags, _ptags, _gtags, ...r }) => {
        const info = tagInfo(_tags, _ptags, _gtags);
        return { ...r, tags: info.tags, effective_tags: info.effective_tags };
      })
      .filter((r) => wantTags.every((t) => r.effective_tags.includes(t)));
    if (!tagsOnly) rows.sort((a, b) => rank("node", a.id) - rank("node", b.id));
    for (const r of rows) groups[`${r.type}s` as "projects" | "requirements" | "features"].push(r);
  }

  if (wantActions && actionIds.length) {
    const closedFilter = opts.includeClosed ? "" : "AND a.status = 'open'";
    const res = await db
      .prepare(
        `SELECT ${ACTION_COLS} FROM actions a ${ACTION_JOINS}
         WHERE a.user_id = ? AND a.deleted_at IS NULL ${closedFilter}
           AND a.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(userId, JSON.stringify(actionIds))
      .all<ActionSummary>();
    groups.actions = res.results.sort((a, b) => rank("action", a.id) - rank("action", b.id));
  }

  const total =
    groups.projects.length + groups.requirements.length + groups.features.length + groups.actions.length;
  return { query, total, ...groups };
}

/* ── tree (website) ───────────────────────────────────────── */

export interface TreeNode {
  id: number;
  code: string;
  type: "project" | "requirement" | "feature";
  title: string;
  summary: string;
  status: string;
  impl: string | null;
  agent_status: string | null;
  open_actions: number;
  updated_at: string;
  tags: string[];
  effective_tags: string[];
  children: TreeNode[];
}

/** Every live project → requirement → feature, ordered; implemented items only when asked. */
export async function getTree(db: D1Database, userId: string, opts: { includeImplemented?: boolean } = {}) {
  const res = await db
    .prepare(
      `SELECT n.id, n.parent_id, n.code, n.type, n.title, n.summary, n.status, n.impl, n.agent_status, n.updated_at,
              n.tags,
              (SELECT count(*) FROM actions a WHERE a.user_id = n.user_id AND a.related_node_id = n.id
                 AND a.deleted_at IS NULL AND a.status = 'open') AS open_actions
       FROM nodes n
       WHERE n.user_id = ? AND n.deleted_at IS NULL ${opts.includeImplemented ? "" : "AND n.status <> 'implemented'"}
       ORDER BY n.sort_order, n.id`,
    )
    .bind(userId)
    .all<Omit<TreeNode, "tags" | "effective_tags"> & { parent_id: number | null; tags: string }>();
  const byId = new Map<number, TreeNode>();
  for (const row of res.results) {
    const node: TreeNode & { parent_id?: number | null } = {
      ...row,
      tags: parseTags(row.tags),
      effective_tags: [],
      children: [],
    };
    delete node.parent_id;
    byId.set(row.id, node);
  }
  const projects: TreeNode[] = [];
  for (const row of res.results) {
    const node = byId.get(row.id)!;
    if (row.parent_id === null) projects.push(node);
    else byId.get(row.parent_id)?.children.push(node); // parent hidden → child hidden too
  }
  const inherit = (node: TreeNode, ancestors: string[][]) => {
    node.effective_tags = tagInfo(node.tags, ancestors[0], ancestors[1]).effective_tags;
    for (const child of node.children) inherit(child, [node.tags, ...ancestors]);
  };
  for (const p of projects) inherit(p, []);
  return { projects };
}

/* ── get_node ──────────────────────────────────────────────── */

export async function getNode(db: D1Database, userId: string, idOrCode: string | number) {
  const ref = parseRef(idOrCode);
  if (!ref) return null;
  if (ref.by === "code" && ref.code.startsWith("ACT-")) return getAction(db, userId, ref);

  const where = ref.by === "id" ? "n.id = ?" : "n.code = ?";
  const node = await db
    .prepare(
      `SELECT n.*, p.code AS parent_code, ${NODE_PROJECT} AS project, p.tags AS _ptags, g.tags AS _gtags
       FROM nodes n ${NODE_JOINS}
       WHERE n.user_id = ? AND n.deleted_at IS NULL AND ${where}`,
    )
    .bind(userId, ref.by === "id" ? ref.id : ref.code)
    .first<Row>();
  if (!node) return null;

  const [children, attachments, actions] = await db.batch([
    db
      .prepare(
        `SELECT id, code, type, title, summary, status, updated_at FROM nodes
         WHERE user_id = ? AND parent_id = ? AND deleted_at IS NULL
         ORDER BY sort_order, code`,
      )
      .bind(userId, node.id),
    db
      .prepare(
        `SELECT id, file_name, link, summary FROM attachments
         WHERE user_id = ? AND node_id = ? AND deleted_at IS NULL ORDER BY id`,
      )
      .bind(userId, node.id),
    db
      .prepare(
        `SELECT id, code, title, summary, priority, status FROM actions a
         WHERE user_id = ? AND related_node_id = ? AND deleted_at IS NULL AND status = 'open'
         ORDER BY ${PRIORITY_ORDER}, updated_at DESC`,
      )
      .bind(userId, node.id),
  ]);

  const tags = tagInfo(node.tags, node._ptags, node._gtags);
  const flags = node.type === "requirement" ? await flagsOf(db, userId, "node", node.id) : [];
  delete node.user_id;
  delete node.deleted_at;
  delete node._ptags;
  delete node._gtags;
  return {
    kind: "node" as const,
    ...node,
    ...tags,
    children: children.results,
    attachments: attachments.results,
    related_actions: actions.results,
    ...(flags.length ? { review_flags: flags } : {}),
  };
}

async function getAction(db: D1Database, userId: string, ref: Ref) {
  const where = ref.by === "id" ? "a.id = ?" : "a.code = ?";
  const action = await db
    .prepare(
      `SELECT a.*, r.code AS related, ${ACTION_PROJECT} AS project
       FROM actions a ${ACTION_JOINS}
       WHERE a.user_id = ? AND a.deleted_at IS NULL AND ${where}`,
    )
    .bind(userId, ref.by === "id" ? ref.id : ref.code)
    .first<Row>();
  if (!action) return null;
  const attachments = await db
    .prepare(
      `SELECT id, file_name, link, summary FROM attachments
       WHERE user_id = ? AND action_id = ? AND deleted_at IS NULL ORDER BY id`,
    )
    .bind(userId, action.id)
    .all();
  const flags = await flagsOf(db, userId, "action", action.id);
  delete action.user_id;
  delete action.deleted_at;
  return { kind: "action" as const, ...action, attachments: attachments.results, ...(flags.length ? { review_flags: flags } : {}) };
}

/* ── list_actions ──────────────────────────────────────────── */

export async function listActions(
  db: D1Database,
  userId: string,
  opts: { project?: string | number; includeDone?: boolean } = {},
): Promise<{ actions: ActionSummary[] } | { error: string }> {
  let projectId: number | null = null;
  if (opts.project !== undefined && opts.project !== "") {
    const ref = parseRef(opts.project);
    const row = ref
      ? await db
          .prepare(
            `SELECT id FROM nodes WHERE user_id = ? AND type = 'project' AND deleted_at IS NULL AND ${
              ref.by === "id" ? "id" : "code"
            } = ?`,
          )
          .bind(userId, ref.by === "id" ? ref.id : ref.code)
          .first<{ id: number }>()
      : null;
    if (!row) return { error: `project not found: ${opts.project}` };
    projectId = row.id;
  }

  const filters = ["a.user_id = ?", "a.deleted_at IS NULL"];
  const binds: (string | number)[] = [userId];
  if (!opts.includeDone) filters.push("a.status = 'open'");
  if (projectId !== null) {
    filters.push(`${ACTION_PROJECT_ID} = ?`);
    binds.push(projectId);
  }
  const res = await db
    .prepare(
      `SELECT ${ACTION_COLS} FROM actions a ${ACTION_JOINS}
       WHERE ${filters.join(" AND ")}
       ORDER BY a.status = 'done', ${PRIORITY_ORDER}, a.updated_at DESC`,
    )
    .bind(...binds)
    .all<ActionSummary>();
  const flags = (
    await db
      .prepare(`SELECT target_id, ${FLAG_COLS} FROM review_flags WHERE user_id = ? AND target_type = 'action' AND status = 'open' ORDER BY id`)
      .bind(userId)
      .all<ReviewFlag & { target_id: number }>()
  ).results;
  if (!flags.length) return { actions: res.results };
  return {
    actions: res.results.map((a) => {
      const own = flags.filter((f) => f.target_id === a.id).map((f): ReviewFlag => ({ id: f.id, reason: f.reason, decision_point: f.decision_point, raised_by: f.raised_by, created_at: f.created_at }));
      return own.length ? { ...a, review_flags: own } : a;
    }),
  };
}

/* ── Outbox (drafts) ───────────────────────────────────────── */

export type DraftStatus = "ready" | "sent";

const DRAFT_COLS = `d.id, a.code AS action, d."to", d.cc, d.subject, d.body, d.status,
  d.created_at, d.updated_at, d.sent_at`;
const DRAFT_JOIN = "LEFT JOIN actions a ON a.id = d.action_id";
const MAILTO_NOTE = "Too long for a mailto link — download the .eml from the Outbox page instead.";

interface DraftRow {
  id: number;
  action: string | null;
  to: string;
  cc: string;
  subject: string;
  body: string;
  status: DraftStatus;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

function preview(body: string, max = 140): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function withMailto<T extends DraftRow>(d: T) {
  const mailto = buildMailto(d);
  return mailto ? { ...d, mailto } : { ...d, mailto: null, mailto_note: MAILTO_NOTE };
}

/** The Outbox: newest first, a short body preview instead of the full body. */
export async function listDrafts(
  db: D1Database,
  userId: string,
  status: DraftStatus = "ready",
  opts: { fullBody?: boolean } = {},
) {
  const res = await db
    .prepare(
      `SELECT ${DRAFT_COLS} FROM drafts d ${DRAFT_JOIN}
       WHERE d.user_id = ? AND d.deleted_at IS NULL AND d.status = ?
       ORDER BY d.updated_at DESC, d.id DESC`,
    )
    .bind(userId, status)
    .all<DraftRow>();
  return {
    status,
    drafts: res.results.map((row) => {
      const { body, ...d } = withMailto(row);
      return opts.fullBody ? { ...d, body, preview: preview(body) } : { ...d, preview: preview(body) };
    }),
  };
}

export async function getDraft(db: D1Database, userId: string, id: number) {
  const row = await db
    .prepare(`SELECT ${DRAFT_COLS} FROM drafts d ${DRAFT_JOIN} WHERE d.user_id = ? AND d.deleted_at IS NULL AND d.id = ?`)
    .bind(userId, id)
    .first<DraftRow>();
  return row ? withMailto(row) : null;
}
