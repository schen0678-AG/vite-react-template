// FEA-062 (REQ-022): Execution Pipeline data model. Pipeline works reference
// nodes in order, show their current titles and status, derive the
// work / personal group from the project's tags, and never modify a node.

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createPipelineWork,
  deletePipelineWork,
  getPipelineWork,
  listPipelineWorks,
  setPipelineWorkItems,
  updatePipelineWork,
} from "../../src/worker/pa/pipeline";
import { createNode, deleteNode, setNodeTags, updateNode } from "../../src/worker/pa/writes";
import { addUser } from "./helpers";

const USER = "pipeliner";
const OTHER = "pipeliner-other";
const db = () => env.PA_DB;

async function node(type: "project" | "requirement" | "feature", title: string, parent?: string, yaml = "") {
  const res = await createNode(db(), USER, {
    type,
    title,
    ...(parent ? { parent_id: parent } : {}),
    ...(yaml ? { detail_yaml: yaml } : {}),
  });
  return res.node!.code as string;
}

async function nodesSnapshot() {
  const { results } = await db().prepare("SELECT * FROM nodes ORDER BY id").all();
  return results;
}

let work: string, personal: string, untagged: string, req: string, otherProjectFeature: string;
let f1: string, f2: string, f3: string, f4: string;

beforeAll(async () => {
  await addUser(USER, "pipeliner@test.local");
  await addUser(OTHER, "pipeliner-other@test.local");
  work = await node("project", "Work project", undefined, "tags: [work]\n");
  personal = await node("project", "Personal project", undefined, "tags: [personal]\n");
  untagged = await node("project", "Untagged project");
  req = await node("requirement", "Requirement A", work);
  f1 = await node("feature", "First feature", req);
  f2 = await node("feature", "Second feature", req);
  f3 = await node("feature", "Third feature", req);
  f4 = await node("feature", "Fourth feature", req);
  const preq = await node("requirement", "Personal requirement", personal);
  otherProjectFeature = await node("feature", "Personal feature", preq);
  await node("requirement", "Untagged requirement", untagged);
});

describe("FEA-062 pipeline works", () => {
  it("returns codes in stored order with current titles and status, and modifies no node", async () => {
    const before = await nodesSnapshot();
    const created = await createPipelineWork(db(), USER, {
      project: work,
      title: "Ship A",
      summary: "Three features of A",
      label: "large-feature",
      codes: [f3, f1, f2],
    });
    expect(created.items.map((i) => i.code)).toEqual([f3, f1, f2]);
    expect(await nodesSnapshot()).toEqual(before);

    const read = await getPipelineWork(db(), USER, created.id);
    expect(read).toMatchObject({
      project: { code: work, title: "Work project" },
      group: "work",
      title: "Ship A",
      summary: "Three features of A",
      label: "large-feature",
    });
    expect(read!.items).toEqual([
      { code: f3, type: "feature", title: "Third feature", status: "active" },
      { code: f1, type: "feature", title: "First feature", status: "active" },
      { code: f2, type: "feature", title: "Second feature", status: "active" },
    ]);

    // References, not copies: a node change shows up on the next read.
    // (status stays open: FEA-064 prunes implemented / parked items from their work)
    await updateNode(db(), USER, { id: f1, title: "First feature renamed", status: "proposed" });
    const again = await getPipelineWork(db(), USER, created.id);
    expect(again!.items[1]).toEqual({ code: f1, type: "feature", title: "First feature renamed", status: "proposed" });

    // Every pipeline write path leaves nodes untouched.
    const snap = await nodesSnapshot();
    await setPipelineWorkItems(db(), USER, created.id, [f1, f2, f3, req]);
    await updatePipelineWork(db(), USER, created.id, { title: "Ship A v2", label: "low-risk", summary: "s", sort_order: 2 });
    expect((await getPipelineWork(db(), USER, created.id))!.items.map((i) => i.code)).toEqual([f1, f2, f3, req]);
    await deletePipelineWork(db(), USER, created.id);
    expect(await getPipelineWork(db(), USER, created.id)).toBeNull();
    expect(await nodesSnapshot()).toEqual(snap);
    const { results } = await db().prepare("SELECT * FROM pipeline_work_items WHERE work_id = ?").bind(created.id).all();
    expect(results).toEqual([]);
  });

  it("derives the group from the project's tags, following a retag", async () => {
    const w = await createPipelineWork(db(), USER, { project: personal, title: "P", label: "bug", codes: [otherProjectFeature] });
    expect(w.group).toBe("personal");
    const u = await createPipelineWork(db(), USER, {
      project: untagged,
      title: "U",
      label: "low-risk",
      codes: [(await db().prepare("SELECT code FROM nodes WHERE title = 'Untagged requirement'").first<{ code: string }>())!.code],
    });
    expect(u.group).toBe("nowhere");
    await setNodeTags(db(), USER, untagged, ["work"]);
    expect((await getPipelineWork(db(), USER, u.id))!.group).toBe("work");
    const list = await listPipelineWorks(db(), USER);
    expect(list.map((x) => x.id)).toEqual(expect.arrayContaining([w.id, u.id]));
    expect((await listPipelineWorks(db(), USER, { project: personal })).map((x) => x.id)).toEqual([w.id]);
    await deletePipelineWork(db(), USER, w.id);
    await deletePipelineWork(db(), USER, u.id);
  });

  it("keeps a node in at most one pipeline work and enforces the rules", async () => {
    const a = await createPipelineWork(db(), USER, { project: work, title: "A", label: "bug", codes: [f2] });
    await expect(createPipelineWork(db(), USER, { project: work, title: "B", label: "bug", codes: [f2] })).rejects.toMatchObject({
      errors: [{ field: "codes", reason: `${f2} is already in another pipeline work` }],
    });
    // Rewriting its own work is fine.
    await setPipelineWorkItems(db(), USER, a.id, [f3, f2]);
    // Raw insert of a second row for the same node is blocked by the unique index.
    const b = await createPipelineWork(db(), USER, { project: work, title: "B", label: "bug", codes: [f4] });
    const f2id = (await db().prepare("SELECT id FROM nodes WHERE code = ?").bind(f2).first<{ id: number }>())!.id;
    await expect(
      db().prepare("INSERT INTO pipeline_work_items (user_id, work_id, node_id, position) VALUES (?, ?, ?, 9)").bind(USER, b.id, f2id).run(),
    ).rejects.toThrow(/UNIQUE/);

    await expect(createPipelineWork(db(), USER, { project: work, title: "C", label: "bug", codes: [otherProjectFeature] })).rejects.toMatchObject({
      errors: [{ field: "codes", reason: `${otherProjectFeature} is not under this project` }],
    });
    await expect(createPipelineWork(db(), USER, { project: work, title: "C", label: "huge", codes: [f1] })).rejects.toMatchObject({
      errors: [{ field: "label" }],
    });
    await expect(createPipelineWork(db(), USER, { project: work, title: "C", label: "bug", codes: [f1, f1] })).rejects.toMatchObject({
      errors: [{ field: "codes", reason: `${f1} is listed twice` }],
    });
    await expect(createPipelineWork(db(), USER, { project: work, title: "C", label: "bug", codes: [work] })).rejects.toMatchObject({
      errors: [{ field: "codes" }],
    });
    await expect(createPipelineWork(db(), USER, { project: work, title: "C", label: "bug", codes: [] })).rejects.toMatchObject({
      errors: [{ field: "codes" }],
    });
    // Another user sees neither the project, the codes nor the works.
    await expect(createPipelineWork(db(), OTHER, { project: work, title: "X", label: "bug", codes: [f1] })).rejects.toThrow(/Not found/);
    expect(await getPipelineWork(db(), OTHER, a.id)).toBeNull();
    expect(await listPipelineWorks(db(), OTHER)).toEqual([]);
    await expect(deletePipelineWork(db(), OTHER, a.id)).rejects.toThrow(/Not found/);

    // A soft-deleted node is skipped on read.
    await deleteNode(db(), USER, f3);
    expect((await getPipelineWork(db(), USER, a.id))!.items.map((i) => i.code)).toEqual([f2]);
  });
});
