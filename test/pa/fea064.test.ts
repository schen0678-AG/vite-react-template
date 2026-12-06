// FEA-064 (REQ-022): auto-prune. When a requirement or feature stops being
// open work (implemented, deleted, merged away) it leaves its pipeline
// work at once, and a work left empty is removed. The pipeline agent prunes
// again at the start of every run, which catches any other write path. Moves
// are left to the regroup run. Pruning never writes to nodes.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createPipelineWork, listPipelineWorks, PIPELINE_QUIET_MINUTES } from "../../src/worker/pa/pipeline";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser, agentDefinition, client, mcpRequest, tokenFor, type ToolResult } from "./helpers";

const USER = "pruner";
const OTHER = "pruner-other";
const db = () => env.PA_DB;

let steven: ReturnType<typeof client>;
let agentToken: string;
let proj: string, req: string, otherUserFeature: string, otherUserWork: number;

async function registerAgent(userId: string, name: string): Promise<string> {
  const cookie = `${SESSION_COOKIE}=${await createSession(env, userId)}`;
  const res = await exports.default.fetch(`${ORIGIN}/api/pa/agents`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name, definition_yaml: agentDefinition() }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/** pipeline-agent starting a run: get_my_tasks. */
async function agentRuns(): Promise<string[]> {
  const res = await mcpRequest("tools/call", { name: "get_my_tasks", arguments: { agent: "pipeline-agent" } }, agentToken, "/agent-mcp");
  expect(res.status).toBe(200);
  const r = ((await res.json()) as { result: ToolResult }).result;
  expect(r.isError).toBeFalsy();
  return (JSON.parse(r.content[0].text) as { tasks: { code: string }[] }).tasks.map((t) => t.code);
}

async function create(type: string, title: string, parent?: string, detail_yaml?: string, userClient = steven) {
  return (
    await userClient.json<{ node: { code: string } }>("create_node", {
      type,
      title,
      ...(parent ? { parent_id: parent } : {}),
      ...(detail_yaml ? { detail_yaml } : {}),
    })
  ).node.code;
}

async function work(title: string, codes: string[], userId = USER, project = proj) {
  return (await createPipelineWork(db(), userId, { project, title, label: "low-risk", codes })).id;
}

async function works() {
  return (await listPipelineWorks(db(), USER, { project: proj })).map((w) => ({ title: w.title, codes: w.items.map((i) => i.code) }));
}

async function nodes() {
  return (await db().prepare("SELECT * FROM nodes ORDER BY id").all()).results;
}

/** Push every node timestamp of the user out of the quiet window. */
async function age() {
  await db()
    .prepare(
      `UPDATE nodes SET updated_at = datetime(updated_at, ?1),
         deleted_at = CASE WHEN deleted_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at, ?1) END
       WHERE user_id = ?2`,
    )
    .bind(`-${PIPELINE_QUIET_MINUTES + 1} minutes`, USER)
    .run();
}

beforeAll(async () => {
  await addUser(USER, "pruner@example.com");
  await addUser(OTHER, "pruner-other@example.com");
  steven = client(await tokenFor(USER));
  agentToken = await registerAgent(USER, "pipeline-agent");
  proj = await create("project", "Prune lab", undefined, "tags: [personal]\n");
  req = await create("requirement", "Prunable", proj);

  const other = client(await tokenFor(OTHER));
  const oProj = await create("project", "Other lab", undefined, undefined, other);
  const oReq = await create("requirement", "Other req", oProj, undefined, other);
  otherUserFeature = await create("feature", "Other feature", oReq, undefined, other);
  otherUserWork = await work("Other work", [otherUserFeature], OTHER, oProj);
  // Closed in the other user's data behind the hook's back: only that user's own prune may remove it.
  await db().prepare("UPDATE nodes SET status = 'implemented' WHERE user_id = ? AND code = ?").bind(OTHER, otherUserFeature).run();
});

describe("FEA-064 auto-prune", () => {
  it("the last open feature of a work marked implemented: the work disappears when the agent runs", async () => {
    const f = await create("feature", "Only one", req);
    await work("Single", [f]);
    await steven.json("update_node", { id: f, status: "implemented" });
    await agentRuns();
    expect((await works()).find((w) => w.title === "Single")).toBeUndefined();
  });

  it("an implemented feature leaves its work at once; the rest keep their order", async () => {
    const [a, b, c] = [await create("feature", "A", req), await create("feature", "B", req), await create("feature", "C", req)];
    await work("Three", [a, b, c]);
    await steven.json("update_node", { id: b, status: "implemented" });
    expect((await works()).find((w) => w.title === "Three")!.codes).toEqual([a, c]);
  });

  it("delete_node of a feature or a requirement and merge_nodes sources leave their works; empty works go", async () => {
    const d1 = await create("feature", "Deleted feature", req);
    const keep = await create("feature", "Kept", req);
    await work("Delete one", [d1, keep]);
    await steven.json("delete_node", { id: d1 });
    expect((await works()).find((w) => w.title === "Delete one")!.codes).toEqual([keep]);

    const req2 = await create("requirement", "Doomed requirement", proj);
    const r1 = await create("feature", "R1", req2);
    const r2 = await create("feature", "R2", req2);
    await work("Doomed", [r1, r2]);
    await steven.json("delete_node", { id: req2 });
    expect((await works()).find((w) => w.title === "Doomed")).toBeUndefined();

    const src = await create("feature", "Merge source", req);
    const target = await create("feature", "Merge target", req);
    await work("Merged away", [src]);
    await work("Merge target work", [target]);
    await steven.json("merge_nodes", { source_ids: [src], target_id: target, summary: "Merged.", detail_yaml: "" });
    const after = await works();
    expect(after.find((w) => w.title === "Merged away")).toBeUndefined();
    expect(after.find((w) => w.title === "Merge target work")!.codes).toEqual([target]);
  });

  it("an implemented requirement listed by its own code is pruned; a title-only update is not", async () => {
    const r = await create("requirement", "Requirement item", proj);
    const t = await create("feature", "Renamed", req);
    await work("Requirement and rename", [r, t]);
    await steven.json("update_node", { id: t, title: "Renamed again" });
    expect((await works()).find((w) => w.title === "Requirement and rename")!.codes).toEqual([r, t]);
    await steven.json("update_node", { id: r, status: "implemented" });
    expect((await works()).find((w) => w.title === "Requirement and rename")!.codes).toEqual([t]);
  });

  it("a soft-delete made outside the write path is pruned on the agent's next run", async () => {
    const s = await create("feature", "Raw delete", req);
    await work("Raw", [s]);
    await db().prepare("UPDATE nodes SET deleted_at = ? WHERE user_id = ? AND code = ?").bind(new Date().toISOString(), USER, s).run();
    expect((await works()).find((w) => w.title === "Raw")).toBeDefined();
    await agentRuns();
    expect((await works()).find((w) => w.title === "Raw")).toBeUndefined();
  });

  it("move_node keeps the item for the regroup run, and a closed item still queues its project", async () => {
    const otherProj = await create("project", "Move target", undefined, "tags: [personal]\n");
    const otherReq = await create("requirement", "Move req", otherProj);
    const m = await create("feature", "Mover", req);
    await work("Moving", [m]);
    await steven.json("move_node", { id: m, new_parent_id: otherReq });
    expect((await works()).find((w) => w.title === "Moving")!.codes).toEqual([m]);
    await age();
    expect(await agentRuns()).toEqual(expect.arrayContaining([proj, otherProj]));

    const done = await create("feature", "Done later", req);
    await work("Done later", [done]);
    await steven.json("update_node", { id: done, status: "implemented" });
    await age();
    expect(await agentRuns()).toContain(proj);
  });

  it("never changes nodes and never touches another user's works", async () => {
    const n = await create("feature", "Snapshot", req);
    await work("Snapshot", [n]);
    await db().prepare("UPDATE nodes SET status = 'implemented' WHERE user_id = ? AND code = ?").bind(USER, n).run();
    const before = await nodes();
    await agentRuns();
    expect(await nodes()).toEqual(before);
    expect((await works()).find((w) => w.title === "Snapshot")).toBeUndefined();

    const theirs = await db()
      .prepare("SELECT count(*) AS n FROM pipeline_work_items WHERE user_id = ? AND work_id = ?")
      .bind(OTHER, otherUserWork)
      .first<{ n: number }>();
    expect(theirs!.n).toBe(1);
  });
});
