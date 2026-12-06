// Execution Pipeline data model (FEA-062, REQ-022). A pipeline work is an
// ordered group of open requirement / feature codes of one project, with a
// label and a short summary. This module is a grouping layer only: it reads
// nodes (SELECT) and writes pipeline_works / pipeline_work_items, never nodes.
// The work / personal group is derived from the project's tags on every read.
// Every statement is scoped by user_id; another user's row reads as missing.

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
