// Execution Pipeline data model (FEA-062, REQ-022). A pipeline work is an
// ordered group of open requirement / feature codes of one project, with a
// label and a short summary. This module is a grouping layer only: it reads
// nodes (SELECT) and writes pipeline_works / pipeline_work_items, never nodes.
// The work / personal group is derived from the project's tags on every read.
// Every statement is scoped by user_id; another user's row reads as missing.

import { parse as parseYaml } from "yaml";
import { tagInfo, type TagInfo } from "./tags";
import { WriteError } from "./writes";

export const PIPELINE_LABELS = ["bug", "low-risk", "large-feature"] as const;
export type PipelineLabel = (typeof PIPELINE_LABELS)[number];

export interface PipelineItem {
  code: string;
  type: "requirement" | "feature";
  title: string;
  status: string;
}

export interface PipelineWork {
  id: number;
  project: { code: string; title: string };
  group: TagInfo["runs_on"];
  title: string;
  summary: string;
  label: PipelineLabel;
  sort_order: number;
  items: PipelineItem[];
}

export interface CreatePipelineWorkInput {
  project: string | number;
  title: string;
  summary?: string;
  label: string;
  codes: string[];
  sort_order?: number;
}

export interface UpdatePipelineWorkInput {
  title?: string;
  summary?: string;
  label?: string;
  sort_order?: number;
}

interface WorkRow {
  id: number;
  project_id: number;
  project_code: string;
  project_title: string;
  project_tags: string;
  title: string;
  summary: string;
  label: PipelineLabel;
  sort_order: number;
}

interface ItemRow extends PipelineItem {
  work_id: number;
}

/* ── Validation ────────────────────────────────────────────── */

function checkLabel(label: unknown): asserts label is PipelineLabel {
  if (!PIPELINE_LABELS.includes(label as PipelineLabel)) {
    throw new WriteError("Validation failed", [
      { field: "label", reason: `must be one of ${PIPELINE_LABELS.join(", ")}` },
    ]);
  }
}

function checkTitle(title: unknown) {
  if (typeof title !== "string" || !title.trim()) {
    throw new WriteError("Validation failed", [{ field: "title", reason: "required" }]);
  }
}

async function findProject(db: D1Database, userId: string, ref: string | number) {
  const byId = typeof ref === "number" || /^\d+$/.test(String(ref));
  const row = await db
    .prepare(
      `SELECT id, code FROM nodes
       WHERE user_id = ? AND deleted_at IS NULL AND type = 'project' AND ${byId ? "id" : "code"} = ?`,
    )
    .bind(userId, byId ? Number(ref) : String(ref).trim().toUpperCase())
    .first<{ id: number; code: string }>();
  if (!row) throw new WriteError(`Not found: project ${ref}`);
  return row;
}

/**
 * Resolve codes to live requirement / feature node ids of this user under the
 * given project, keeping the order. `exceptWorkId` is the work being rewritten,
 * whose own items do not count as "already in another pipeline work".
 */
async function resolveCodes(
  db: D1Database,
  userId: string,
  projectId: number,
  codes: string[],
  exceptWorkId: number | null,
): Promise<number[]> {
  if (!Array.isArray(codes) || !codes.length) {
    throw new WriteError("Validation failed", [{ field: "codes", reason: "at least one code is required" }]);
  }
  const clean = codes.map((c) => String(c).trim().toUpperCase());
  const dup = clean.find((c, i) => clean.indexOf(c) !== i);
  if (dup) throw new WriteError("Validation failed", [{ field: "codes", reason: `${dup} is listed twice` }]);

  const placeholders = clean.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT n.id, n.code, n.type,
              CASE WHEN n.type = 'requirement' THEN n.parent_id ELSE r.parent_id END AS project_id,
              i.work_id AS in_work
       FROM nodes n
       LEFT JOIN nodes r ON r.id = n.parent_id AND n.type = 'feature'
       LEFT JOIN pipeline_work_items i ON i.user_id = n.user_id AND i.node_id = n.id
       WHERE n.user_id = ? AND n.deleted_at IS NULL AND n.type IN ('requirement', 'feature')
         AND n.code IN (${placeholders})`,
    )
    .bind(userId, ...clean)
    .all<{ id: number; code: string; type: string; project_id: number | null; in_work: number | null }>();
  const byCode = new Map(results.map((r) => [r.code, r]));

  const errors = [];
  for (const code of clean) {
    const row = byCode.get(code);
    if (!row) errors.push({ field: "codes", reason: `${code} not found (must be a live requirement or feature)` });
    else if (row.project_id !== projectId) errors.push({ field: "codes", reason: `${code} is not under this project` });
    else if (row.in_work !== null && row.in_work !== exceptWorkId) {
      errors.push({ field: "codes", reason: `${code} is already in another pipeline work` });
    }
  }
  if (errors.length) throw new WriteError("Validation failed", errors);
  return clean.map((c) => byCode.get(c)!.id);
}

function itemInserts(db: D1Database, userId: string, workId: number, nodeIds: number[]) {
  return nodeIds.map((nodeId, position) =>
    db
      .prepare("INSERT INTO pipeline_work_items (user_id, work_id, node_id, position) VALUES (?, ?, ?, ?)")
      .bind(userId, workId, nodeId, position),
  );
}

async function findWork(db: D1Database, userId: string, workId: number) {
  const row = await db
    .prepare("SELECT id, project_id FROM pipeline_works WHERE user_id = ? AND id = ?")
    .bind(userId, workId)
    .first<{ id: number; project_id: number }>();
  if (!row) throw new WriteError(`Not found: pipeline work ${workId}`);
  return row;
}

/* ── Writes (pipeline tables only) ─────────────────────────── */

export async function createPipelineWork(db: D1Database, userId: string, input: CreatePipelineWorkInput) {
  checkTitle(input.title);
  checkLabel(input.label);
  const project = await findProject(db, userId, input.project);
  const nodeIds = await resolveCodes(db, userId, project.id, input.codes, null);

  const work = await db
    .prepare(
      `INSERT INTO pipeline_works (user_id, project_id, title, summary, label, sort_order)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(userId, project.id, input.title.trim(), (input.summary ?? "").trim(), input.label, input.sort_order ?? 0)
    .first<{ id: number }>();
  try {
    await db.batch(itemInserts(db, userId, work!.id, nodeIds));
  } catch (err) {
    // A concurrent writer took one of the nodes: leave no half-made work behind.
    await db.prepare("DELETE FROM pipeline_works WHERE user_id = ? AND id = ?").bind(userId, work!.id).run();
    throw new WriteError(`Could not save the pipeline work: ${(err as Error).message}`);
  }
  return (await getPipelineWork(db, userId, work!.id))!;
}

/** Replace the ordered list of codes of a pipeline work. */
export async function setPipelineWorkItems(db: D1Database, userId: string, workId: number, codes: string[]) {
  const work = await findWork(db, userId, workId);
  const nodeIds = await resolveCodes(db, userId, work.project_id, codes, work.id);
  await db.batch([
    db.prepare("DELETE FROM pipeline_work_items WHERE user_id = ? AND work_id = ?").bind(userId, work.id),
    ...itemInserts(db, userId, work.id, nodeIds),
    db
      .prepare("UPDATE pipeline_works SET updated_at = datetime('now') WHERE user_id = ? AND id = ?")
      .bind(userId, work.id),
  ]);
  return (await getPipelineWork(db, userId, work.id))!;
}

export async function updatePipelineWork(
  db: D1Database,
  userId: string,
  workId: number,
  input: UpdatePipelineWorkInput,
) {
  const work = await findWork(db, userId, workId);
  const sets: string[] = [];
  const binds: (string | number)[] = [];
  if (input.title !== undefined) {
    checkTitle(input.title);
    sets.push("title = ?");
    binds.push(input.title.trim());
  }
  if (input.summary !== undefined) {
    sets.push("summary = ?");
    binds.push(input.summary.trim());
  }
  if (input.label !== undefined) {
    checkLabel(input.label);
    sets.push("label = ?");
    binds.push(input.label);
  }
  if (input.sort_order !== undefined) {
    sets.push("sort_order = ?");
    binds.push(input.sort_order);
  }
  if (!sets.length) throw new WriteError("Nothing to update — pass at least one field to change");
  await db
    .prepare(`UPDATE pipeline_works SET ${sets.join(", ")}, updated_at = datetime('now') WHERE user_id = ? AND id = ?`)
    .bind(...binds, userId, work.id)
    .run();
  return (await getPipelineWork(db, userId, work.id))!;
}

export async function deletePipelineWork(db: D1Database, userId: string, workId: number) {
  const work = await findWork(db, userId, workId);
  await db.prepare("DELETE FROM pipeline_works WHERE user_id = ? AND id = ?").bind(userId, work.id).run();
  return { deleted: work.id };
}

/* ── Reads ─────────────────────────────────────────────────── */

const WORK_SELECT = `
  SELECT w.id, w.project_id, p.code AS project_code, p.title AS project_title, p.tags AS project_tags,
         w.title, w.summary, w.label, w.sort_order
  FROM pipeline_works w JOIN nodes p ON p.id = w.project_id AND p.deleted_at IS NULL
  WHERE w.user_id = ?`;

async function withItems(db: D1Database, userId: string, works: WorkRow[]): Promise<PipelineWork[]> {
  if (!works.length) return [];
  const ids = works.map((w) => w.id);
  const { results } = await db
    .prepare(
      `SELECT i.work_id, n.code, n.type, n.title, n.status
       FROM pipeline_work_items i JOIN nodes n ON n.id = i.node_id AND n.user_id = i.user_id
       WHERE i.user_id = ? AND n.deleted_at IS NULL AND i.work_id IN (${ids.map(() => "?").join(", ")})
       ORDER BY i.work_id, i.position`,
    )
    .bind(userId, ...ids)
    .all<ItemRow>();
  return works.map((w) => ({
    id: w.id,
    project: { code: w.project_code, title: w.project_title },
    group: tagInfo(w.project_tags).runs_on,
    title: w.title,
    summary: w.summary,
    label: w.label,
    sort_order: w.sort_order,
    items: results
      .filter((r) => r.work_id === w.id)
      .map(({ code, type, title, status }) => ({ code, type, title, status })),
  }));
}

export async function getPipelineWork(db: D1Database, userId: string, workId: number) {
  const row = await db.prepare(`${WORK_SELECT} AND w.id = ?`).bind(userId, workId).first<WorkRow>();
  if (!row) return null;
  return (await withItems(db, userId, [row]))[0];
}

/** All pipeline works of a user (optionally one project), by project then sort order. */
export async function listPipelineWorks(db: D1Database, userId: string, opts: { project?: string | number } = {}) {
  let sql = WORK_SELECT;
  const binds: (string | number)[] = [userId];
  if (opts.project !== undefined) {
    const project = await findProject(db, userId, opts.project);
    sql += " AND w.project_id = ?";
    binds.push(project.id);
  }
  const { results } = await db
    .prepare(`${sql} ORDER BY p.sort_order, p.code, w.sort_order, w.id`)
    .bind(...binds)
    .all<WorkRow>();
  return withItems(db, userId, results);
}

/* ── Regrouping (FEA-063) ──────────────────────────────────── */

// pipeline-agent regroups one project at a time. A project's "last change" is
// the latest updated_at / deleted_at over its requirements and features
// (deleted rows included) and over every node its pipeline works point at, so
// a node moved to another project or deleted also re-queues its old project.

/** Statuses that count as open work; implemented and parked items are left out. */
export const OPEN_STATUSES = ["proposed", "active"] as const;
const OPEN_SQL = `('${OPEN_STATUSES.join("', '")}')`;

/** Minutes a project's items must sit unedited before pipeline-agent regroups it. */
export const PIPELINE_QUIET_MINUTES = 5;

/** SQL expression (needs `p` = the project row) for the project's last change. */
const LAST_CHANGE = `(
  SELECT max(max(n.updated_at, COALESCE(datetime(n.deleted_at), n.updated_at))) FROM nodes n
  WHERE n.user_id = p.user_id AND (
    (n.type = 'requirement' AND n.parent_id = p.id)
    OR (n.type = 'feature' AND n.parent_id IN (
      SELECT r.id FROM nodes r WHERE r.user_id = p.user_id AND r.type = 'requirement' AND r.parent_id = p.id))
    OR n.id IN (
      SELECT i.node_id FROM pipeline_work_items i JOIN pipeline_works w ON w.id = i.work_id
      WHERE w.user_id = p.user_id AND w.project_id = p.id)))`;

/** SQL expression (needs `p`): the project has at least one open requirement or feature. */
const HAS_OPEN = `EXISTS (
  SELECT 1 FROM nodes n
  WHERE n.user_id = p.user_id AND n.deleted_at IS NULL AND n.status IN ${OPEN_SQL} AND (
    (n.type = 'requirement' AND n.parent_id = p.id)
    OR (n.type = 'feature' AND n.parent_id IN (
      SELECT r.id FROM nodes r WHERE r.user_id = p.user_id AND r.type = 'requirement'
        AND r.parent_id = p.id AND r.deleted_at IS NULL))))`;

/**
 * Projects due for regrouping, oldest change first: live and not parked, with
 * open items or existing pipeline works, changed since the last run and quiet
 * for PIPELINE_QUIET_MINUTES.
 */
export const PIPELINE_DUE = `
  SELECT 'node' AS kind, id, code, type, title, summary FROM (
    SELECT p.id, p.code, p.type, p.title, p.summary, ${LAST_CHANGE} AS last_change, ${HAS_OPEN} AS has_open,
           EXISTS (SELECT 1 FROM pipeline_works w WHERE w.user_id = p.user_id AND w.project_id = p.id) AS has_works,
           (SELECT grouped_at FROM pipeline_runs pr WHERE pr.user_id = p.user_id AND pr.project_id = p.id) AS grouped_at
    FROM nodes p
    WHERE p.user_id = ?1 AND p.type = 'project' AND p.deleted_at IS NULL AND p.status != 'parked')
  WHERE (has_open OR has_works) AND last_change IS NOT NULL
    AND (grouped_at IS NULL OR last_change > grouped_at)
    AND last_change <= datetime('now', '-${PIPELINE_QUIET_MINUTES} minutes')
  ORDER BY last_change, id`;

/** The project's last change (see LAST_CHANGE), or null when it has no items. */
export async function projectLastChange(db: D1Database, userId: string, projectId: number): Promise<string | null> {
  const row = await db
    .prepare(`SELECT ${LAST_CHANGE} AS last_change FROM nodes p WHERE p.user_id = ? AND p.id = ?`)
    .bind(userId, projectId)
    .first<{ last_change: string | null }>();
  return row?.last_change ?? null;
}

function yamlDescription(text: string | null): string {
  if (!text?.trim()) return "";
  try {
    const data = parseYaml(text) as Record<string, unknown> | null;
    return typeof data?.description === "string" ? data.description.trim() : "";
  } catch {
    return "";
  }
}

export interface PipelineContextItem {
  code: string;
  type: "requirement" | "feature";
  requirement: string | null;
  title: string;
  summary: string;
  status: string;
  tags: string[];
  description: string;
}

/**
 * Everything pipeline-agent needs to regroup one project: its open
 * requirements and features (with tags and the description text, where
 * dependencies are named), the current pipeline works and the last change it
 * must pass back to set_project_pipeline.
 */
export async function projectPipelineContext(db: D1Database, userId: string, project: string | number) {
  const p = await findProject(db, userId, project);
  const meta = await db
    .prepare("SELECT code, title, summary, tags FROM nodes WHERE user_id = ? AND id = ?")
    .bind(userId, p.id)
    .first<{ code: string; title: string; summary: string; tags: string }>();
  const { results } = await db
    .prepare(
      `SELECT n.code, n.type, n.title, n.summary, n.status, n.tags, n.detail_yaml, r.code AS req_code, r.tags AS req_tags
       FROM nodes n LEFT JOIN nodes r ON r.id = n.parent_id AND n.type = 'feature'
       WHERE n.user_id = ?1 AND n.deleted_at IS NULL AND n.status IN ${OPEN_SQL} AND (
         (n.type = 'requirement' AND n.parent_id = ?2)
         OR (n.type = 'feature' AND r.type = 'requirement' AND r.parent_id = ?2 AND r.deleted_at IS NULL))
       ORDER BY COALESCE(r.sort_order, n.sort_order), COALESCE(r.id, n.id), n.type DESC, n.sort_order, n.id`,
    )
    .bind(userId, p.id)
    .all<{
      code: string;
      type: "requirement" | "feature";
      title: string;
      summary: string | null;
      status: string;
      tags: string;
      detail_yaml: string | null;
      req_code: string | null;
      req_tags: string | null;
    }>();
  const items: PipelineContextItem[] = results.map((n) => ({
    code: n.code,
    type: n.type,
    requirement: n.type === "feature" ? n.req_code : null,
    title: n.title,
    summary: n.summary ?? "",
    status: n.status,
    tags: tagInfo(n.tags, n.type === "feature" ? n.req_tags : meta!.tags, n.type === "feature" ? meta!.tags : undefined)
      .effective_tags,
    description: yamlDescription(n.detail_yaml),
  }));
  return {
    project: { code: meta!.code, title: meta!.title, summary: meta!.summary ?? "", group: tagInfo(meta!.tags).runs_on },
    items,
    pipeline_works: await listPipelineWorks(db, userId, { project: p.id }),
    last_change: await projectLastChange(db, userId, p.id),
  };
}

export interface ReplaceWorkInput {
  title: string;
  summary?: string;
  label: string;
  codes: string[];
}

/**
 * Replaces the whole grouping of one project in a single batch: the project's
 * pipeline works are deleted (items cascade), the listed nodes are taken out of
 * any other project's works, and the new works are inserted in the given order.
 * Every code must be an open requirement or feature of this project, listed
 * once across all works. An empty list clears the project. Never writes nodes.
 */
export async function replaceProjectPipeline(
  db: D1Database,
  userId: string,
  project: string | number,
  works: ReplaceWorkInput[],
) {
  const p = await findProject(db, userId, project);
  if (!Array.isArray(works)) throw new WriteError("Validation failed", [{ field: "works", reason: "must be a list" }]);

  const errors: { field: string; reason: string }[] = [];
  const all: string[] = [];
  works.forEach((w, i) => {
    if (typeof w?.title !== "string" || !w.title.trim()) errors.push({ field: `works[${i}].title`, reason: "required" });
    if (!PIPELINE_LABELS.includes(w?.label as PipelineLabel)) {
      errors.push({ field: `works[${i}].label`, reason: `must be one of ${PIPELINE_LABELS.join(", ")}` });
    }
    if (!Array.isArray(w?.codes) || !w.codes.length) {
      errors.push({ field: `works[${i}].codes`, reason: "at least one code is required" });
    } else all.push(...w.codes.map((c) => String(c).trim().toUpperCase()));
  });
  const dup = all.find((c, i) => all.indexOf(c) !== i);
  if (dup) errors.push({ field: "works", reason: `${dup} is listed twice` });
  if (errors.length) throw new WriteError("Validation failed", errors);

  const byCode = new Map<string, { id: number; project_id: number | null; status: string }>();
  if (all.length) {
    const { results } = await db
      .prepare(
        `SELECT n.id, n.code, n.status,
                CASE WHEN n.type = 'requirement' THEN n.parent_id ELSE r.parent_id END AS project_id
         FROM nodes n LEFT JOIN nodes r ON r.id = n.parent_id AND n.type = 'feature' AND r.deleted_at IS NULL
         WHERE n.user_id = ? AND n.deleted_at IS NULL AND n.type IN ('requirement', 'feature')
           AND n.code IN (${all.map(() => "?").join(", ")})`,
      )
      .bind(userId, ...all)
      .all<{ id: number; code: string; status: string; project_id: number | null }>();
    for (const r of results) byCode.set(r.code, r);
  }
  for (const code of all) {
    const row = byCode.get(code);
    if (!row) errors.push({ field: "codes", reason: `${code} not found (must be a live requirement or feature)` });
    else if (row.project_id !== p.id) errors.push({ field: "codes", reason: `${code} is not under this project` });
    else if (!(OPEN_STATUSES as readonly string[]).includes(row.status)) {
      errors.push({ field: "codes", reason: `${code} is ${row.status}, not open work` });
    }
  }
  if (errors.length) throw new WriteError("Validation failed", errors);

  const nodeIds = all.map((c) => byCode.get(c)!.id);
  const stmts: D1PreparedStatement[] = [
    db.prepare("DELETE FROM pipeline_works WHERE user_id = ? AND project_id = ?").bind(userId, p.id),
  ];
  if (nodeIds.length) {
    stmts.push(
      db
        .prepare(`DELETE FROM pipeline_work_items WHERE user_id = ? AND node_id IN (${nodeIds.map(() => "?").join(", ")})`)
        .bind(userId, ...nodeIds),
    );
  }
  // Ids are taken inside the batch: each work's items find it by (project, sort_order).
  works.forEach((w, i) => {
    stmts.push(
      db
        .prepare(
          `INSERT INTO pipeline_works (user_id, project_id, title, summary, label, sort_order) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(userId, p.id, w.title.trim(), (w.summary ?? "").trim(), w.label, i),
    );
    w.codes.forEach((c, position) => {
      stmts.push(
        db
          .prepare(
            `INSERT INTO pipeline_work_items (user_id, work_id, node_id, position)
             VALUES (?1, (SELECT id FROM pipeline_works WHERE user_id = ?1 AND project_id = ?2 AND sort_order = ?3), ?4, ?5)`,
          )
          .bind(userId, p.id, i, byCode.get(String(c).trim().toUpperCase())!.id, position),
      );
    });
  });
  // A work left empty in another project by the move above is removed.
  stmts.push(
    db
      .prepare(
        `DELETE FROM pipeline_works WHERE user_id = ? AND NOT EXISTS (
           SELECT 1 FROM pipeline_work_items i WHERE i.work_id = pipeline_works.id)`,
      )
      .bind(userId),
  );
  await db.batch(stmts);
  return listPipelineWorks(db, userId, { project: p.id });
}

/** Records a regroup run of a project (pipeline_runs only). */
export async function recordPipelineRun(
  db: D1Database,
  userId: string,
  projectId: number,
  groupedAt: string,
  status: "done" | "failed",
  error: string | null = null,
) {
  await db
    .prepare(
      `INSERT INTO pipeline_runs (user_id, project_id, grouped_at, status, last_error) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, project_id) DO UPDATE SET grouped_at = excluded.grouped_at, status = excluded.status,
         last_error = excluded.last_error, updated_at = datetime('now')`,
    )
    .bind(userId, projectId, groupedAt, status, error)
    .run();
}

/* ── Pruning (FEA-064) ─────────────────────────────────────── */

/**
 * Removes closed items from a user's pipeline works at once: a requirement or
 * feature that is soft-deleted or no longer open (implemented, parked) leaves
 * its work, and a work left empty is deleted. Positions keep their gaps; reads
 * sort by position, so the order is unchanged. Moves are left to the regroup
 * run (FEA-063 needs the old reference to re-queue the old project). Writes
 * pipeline tables only, never nodes.
 */
export async function prunePipeline(db: D1Database, userId: string) {
  const [items, works] = await db.batch([
    db
      .prepare(
        `DELETE FROM pipeline_work_items WHERE user_id = ?1 AND node_id IN (
           SELECT n.id FROM nodes n WHERE n.user_id = ?1
             AND (n.deleted_at IS NOT NULL OR n.status NOT IN ${OPEN_SQL}))`,
      )
      .bind(userId),
    db
      .prepare(
        `DELETE FROM pipeline_works WHERE user_id = ? AND NOT EXISTS (
           SELECT 1 FROM pipeline_work_items i WHERE i.work_id = pipeline_works.id)`,
      )
      .bind(userId),
  ]);
  return { removed_items: items.meta.changes ?? 0, removed_works: works.meta.changes ?? 0 };
}

/* ── Overview for the page and MCP (FEA-065) ───────────────── */

/** A pipeline item's plan state, read from the `Plan:` link phase-planner writes. */
export type PlanState = "ready" | "draft" | "none";

/**
 * Plan state from a node's detail_yaml: the `links` entry starting `Plan:`
 * ends with `(phase-planner, <date>, Ready|Draft)`. A plan that was executed
 * counts as ready. No entry, or YAML that does not parse, is "none".
 */
export function planState(detailYaml: string | null | undefined): PlanState {
  if (!detailYaml) return "none";
  let data: unknown;
  try {
    data = parseYaml(detailYaml);
  } catch {
    return "none";
  }
  const links = (data as { links?: unknown } | null)?.links;
  if (!Array.isArray(links)) return "none";
  const plan = links.find((l): l is string => typeof l === "string" && /^\s*Plan:/i.test(l));
  if (!plan) return "none";
  const m = /\(([^()]*)\)\s*$/.exec(plan);
  const readiness = m?.[1].split(",").pop()?.trim().toLowerCase() ?? "";
  if (readiness.startsWith("ready") || readiness.startsWith("executed")) return "ready";
  if (readiness.startsWith("draft") || readiness.startsWith("partial")) return "draft";
  return "none";
}

export interface PipelineOverviewItem extends PipelineItem {
  plan: PlanState;
}

export interface PipelineOverviewWork extends Omit<PipelineWork, "items"> {
  items: PipelineOverviewItem[];
  /** Every item has a ready plan. */
  ready: boolean;
  /** The feature-orchestrator command for this work, codes in order. */
  run_command: string;
}

export const PIPELINE_GROUPS = ["work", "personal", "nowhere"] as const;

/**
 * Pipeline works with each item's plan state, a ready flag and the
 * orchestrator command, optionally limited to one project and / or one group
 * (work / personal / nowhere). Read-only; detail_yaml is never returned.
 */
export async function pipelineOverview(
  db: D1Database,
  userId: string,
  opts: { project?: string | number; group?: TagInfo["runs_on"] } = {},
): Promise<PipelineOverviewWork[]> {
  const works = (await listPipelineWorks(db, userId, { project: opts.project })).filter(
    (w) => !opts.group || w.group === opts.group,
  );
  const codes = [...new Set(works.flatMap((w) => w.items.map((i) => i.code)))];
  const plans = new Map<string, PlanState>();
  // Chunked to stay under D1's bound-parameter limit.
  for (let i = 0; i < codes.length; i += 90) {
    const chunk = codes.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT code, detail_yaml FROM nodes
         WHERE user_id = ? AND deleted_at IS NULL AND code IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(userId, ...chunk)
      .all<{ code: string; detail_yaml: string | null }>();
    for (const r of results) plans.set(r.code, planState(r.detail_yaml));
  }
  const order = (g: TagInfo["runs_on"]) => PIPELINE_GROUPS.indexOf(g);
  return works
    .map((w) => {
      const items = w.items.map((i) => ({ ...i, plan: plans.get(i.code) ?? ("none" as PlanState) }));
      return {
        ...w,
        items,
        ready: items.length > 0 && items.every((i) => i.plan === "ready"),
        run_command: `run ${items.map((i) => i.code).join(", ")}`,
      };
    })
    .sort((a, b) => order(a.group) - order(b.group)); // stable: keeps project / sort order within a group
}
