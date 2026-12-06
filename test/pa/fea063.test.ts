// FEA-063 (REQ-022): quiet regrouping. Any change to a project's requirements
// or features queues pipeline-agent for that project once the edits have been
// quiet for PIPELINE_QUIET_MINUTES; the agent replaces the project's pipeline
// works in one call and never writes to nodes.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { listPipelineWorks, PIPELINE_QUIET_MINUTES } from "../../src/worker/pa/pipeline";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser, agentDefinition, client, mcpRequest, tokenFor, type ToolResult } from "./helpers";

const USER = "piper";
const OTHER = "piper-other";
const db = () => env.PA_DB;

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

function agent(token: string) {
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const res = await mcpRequest("tools/call", { name, arguments: args }, token, "/agent-mcp");
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: ToolResult }).result;
  };
  return {
    call,
    async json<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const r = await call(name, args);
      if (r.isError) throw new Error(`${name} failed: ${r.content[0].text}`);
      return JSON.parse(r.content[0].text) as T;
    },
    async error(name: string, args: Record<string, unknown> = {}) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      return r.content[0].text;
    },
    async tools() {
      const res = await mcpRequest("tools/list", {}, token, "/agent-mcp");
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    },
  };
}

type Ctx = {
  project: { code: string; group: string };
  items: { code: string; type: string; requirement: string | null; tags: string[]; description: string }[];
  pipeline_works: unknown[];
  last_change: string;
};

let steven: ReturnType<typeof client>;
let piper: ReturnType<typeof agent>;

/**
 * Moves the clock forward by `minutes`: every node timestamp and every
 * recorded run of the user shifts that far into the past, so edits made
 * before the call are now outside the quiet window.
 */
async function age(minutes = PIPELINE_QUIET_MINUTES + 1) {
  const shift = `-${minutes} minutes`;
  await db().batch([
    db()
      .prepare(
        `UPDATE nodes SET updated_at = datetime(updated_at, ?1),
           deleted_at = CASE WHEN deleted_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at, ?1) END
         WHERE user_id = ?2`,
      )
      .bind(shift, USER),
    db().prepare("UPDATE pipeline_runs SET grouped_at = datetime(grouped_at, ?1) WHERE user_id = ?2").bind(shift, USER),
  ]);
}

const due = async () =>
  (await piper.json<{ tasks: { code: string }[] }>("get_my_tasks", { agent: "pipeline-agent" })).tasks.map((t) => t.code);

async function create(type: string, title: string, parent?: string, detail_yaml?: string) {
  return (
    await steven.json<{ node: { code: string } }>("create_node", {
      type,
      title,
      ...(parent ? { parent_id: parent } : {}),
      ...(detail_yaml ? { detail_yaml } : {}),
    })
  ).node.code;
}

/** A full regroup run of one project, as the agent would do it: everything open in one work. */
async function regroup(project: string, works?: { title: string; summary: string; label: string; codes: string[] }[]) {
  const ctx = await piper.json<Ctx>("get_task_context", { id: project });
  const plan = works ?? [
    { title: "All", summary: "Everything open.", label: "large-feature", codes: ctx.items.filter((i) => i.type === "feature").map((i) => i.code) },
  ];
  await piper.json("set_project_pipeline", { project, expected_change: ctx.last_change, works: plan.filter((w) => w.codes.length) });
  await piper.json("complete_task", { id: project, result: "regrouped", status: "done" });
  return ctx;
}

async function snapshot() {
  return (await db().prepare("SELECT * FROM nodes WHERE user_id = ? ORDER BY id").bind(USER).all()).results;
}

let proj: string, req: string;

beforeAll(async () => {
  await addUser(USER, "piper@example.com");
  await addUser(OTHER, "piper-other@example.com");
  steven = client(await tokenFor(USER));
  piper = agent(await registerAgent(USER, "pipeline-agent"));
  proj = await create("project", "Pipeline lab", undefined, "tags: [work]\n");
  req = await create("requirement", "Exports", proj);
});

describe("FEA-063 quiet regrouping", () => {
  it("a burst of three related features gives one run that groups them", async () => {
    const f1 = await create("feature", "Export phase 1", req);
    const f2 = await create("feature", "Export phase 2", req, "description: Depends on the phase 1 export.\n");
    const f3 = await create("feature", "Export phase 3", req);
    expect(await due()).not.toContain(proj); // still inside the quiet window
    await age();
    expect(await due()).toEqual([proj]); // once, for the project
    const ctx = await piper.json<Ctx>("get_task_context", { id: proj });
    expect(ctx.items.map((i) => i.code)).toEqual([req, f1, f2, f3]);
    expect(ctx.items.find((i) => i.code === f2)!.description).toContain("phase 1");
    expect(ctx.items.find((i) => i.code === f1)!.tags).toContain("work");
    await piper.json("set_project_pipeline", {
      project: proj,
      expected_change: ctx.last_change,
      works: [{ title: "Exports", summary: "CSV export in three phases.", label: "large-feature", codes: [f1, f2, f3] }],
    });
    await piper.json("complete_task", { id: proj, result: "1 work", status: "done" });
    expect(await due()).toEqual([]);
    const [work] = await listPipelineWorks(db(), USER, { project: proj });
    expect(work.group).toBe("work");
    expect(work.project.code).toBe(proj);
    expect(work.items.map((i) => i.code)).toEqual([f1, f2, f3]);
  });

  it("create, change, retag, move and delete each queue the project again", async () => {
    const other = await create("project", "Other lab", undefined, "tags: [personal]\n");
    const otherReq = await create("requirement", "Other req", other);
    await age();
    await regroup(other);
    expect(await due()).toEqual([]);

    const fx = await create("feature", "New one", req); // create
    await age();
    expect(await due()).toEqual([proj]);
    await regroup(proj);

    await steven.json("update_node", { id: fx, summary: "Changed." }); // change
    await age();
    expect(await due()).toEqual([proj]);
    await regroup(proj);

    await steven.json("update_node", { id: fx, detail_yaml: "tags: [bug]\n" }); // retag
    await age();
    expect(await due()).toEqual([proj]);
    const ctx = await regroup(proj);
    expect(ctx.items.find((i) => i.code === fx)!.tags).toContain("bug");

    await steven.json("move_node", { id: fx, new_parent_id: otherReq }); // move: both projects
    await age();
    expect((await due()).sort()).toEqual([proj, other].sort());
    await regroup(other);
    await regroup(proj);
    expect(await due()).toEqual([]);
    expect((await listPipelineWorks(db(), USER, { project: other }))[0].items.map((i) => i.code)).toEqual([fx]);

    await db().prepare("UPDATE nodes SET deleted_at = ? WHERE user_id = ? AND code = ?").bind(new Date().toISOString(), USER, fx).run(); // delete
    await age();
    expect(await due()).toEqual([other]);
    await regroup(other);
    expect(await listPipelineWorks(db(), USER, { project: other })).toEqual([]);
    expect(await due()).toEqual([]);
  });

  it("an edit during a run is not lost: the stale write is refused and the project stays due", async () => {
    const f = await create("feature", "Racing", req);
    await age();
    const ctx = await piper.json<Ctx>("get_task_context", { id: proj });
    await steven.json("update_node", { id: f, summary: "Edited mid-run." });
    const msg = await piper.error("set_project_pipeline", {
      project: proj,
      expected_change: ctx.last_change,
      works: [{ title: "x", summary: "", label: "bug", codes: [f] }],
    });
    expect(msg).toContain("changed since you read it");
    await piper.json("complete_task", { id: proj, result: "changed during the run", status: "done" });
    await age();
    expect(await due()).toContain(proj);
    await regroup(proj);
  });

  it("validates labels, codes and ownership, writing nothing when refused", async () => {
    await age();
    const ctx = await piper.json<Ctx>("get_task_context", { id: proj });
    const before = await listPipelineWorks(db(), USER, { project: proj });
    const feature = ctx.items.find((i) => i.type === "feature")!.code;
    const closed = await create("feature", "Done already", req);
    await steven.json("update_node", { id: closed, status: "implemented" });
    await age();
    const last = (await piper.json<Ctx>("get_task_context", { id: proj })).last_change;
    const bad = [
      [{ title: "t", summary: "", label: "urgent", codes: [feature] }],
      [{ title: "t", summary: "", label: "bug", codes: [feature, feature] }],
      [{ title: "t", summary: "", label: "bug", codes: [closed] }],
      [{ title: "t", summary: "", label: "bug", codes: ["FEA-99999"] }],
    ];
    for (const works of bad) {
      const r = await piper.call("set_project_pipeline", { project: proj, expected_change: last, works });
      expect(r.isError, JSON.stringify(works) + " " + r.content[0].text).toBe(true);
    }
    expect(await listPipelineWorks(db(), USER, { project: proj })).toEqual(before);

    // Codes are per user, so another user's project is addressed by its id.
    const foreign = (
      await client(await tokenFor(OTHER)).json<{ node: { id: number } }>("create_node", { type: "project", title: "Not yours" })
    ).node.id;
    expect(await piper.error("get_task_context", { id: foreign })).toContain("Not a project");
    expect(await piper.error("set_project_pipeline", { project: foreign, expected_change: last, works: [] })).toContain("Not a project");
    await regroup(proj);
  });

  it("never writes to nodes and has no node, draft, action or contact write tool", async () => {
    const f = await create("feature", "Snapshot", req);
    await age();
    const before = await snapshot();
    await regroup(proj, [{ title: "Quick fix", summary: "One small change.", label: "low-risk", codes: [f] }]);
    expect(await snapshot()).toEqual(before);
    const tools = await piper.tools();
    expect(tools).toContain("set_project_pipeline");
    for (const t of ["create_node", "update_node", "move_node", "create_action", "update_action", "save_draft", "upsert_contact", "update_customer_sheet", "tidy_node"]) {
      expect(tools).not.toContain(t);
    }
  });

  it("a failed run is recorded on pipeline_runs (not the nodes) and is not retried until the next edit", async () => {
    await create("feature", "Will fail", req);
    await age();
    expect(await due()).toEqual([proj]);
    const before = await snapshot();
    await piper.json("complete_task", { id: proj, result: "model error\nsecond line", status: "failed" });
    expect(await snapshot()).toEqual(before);
    const run = await db()
      .prepare("SELECT r.status, r.last_error FROM pipeline_runs r JOIN nodes p ON p.id = r.project_id WHERE r.user_id = ? AND p.code = ?")
      .bind(USER, proj)
      .first<{ status: string; last_error: string }>();
    expect(run).toEqual({ status: "failed", last_error: "model error" });
    expect(await due()).toEqual([]);
  });

  it("other agents' tasks and tools are unchanged", async () => {
    const drafter = agent(await registerAgent(USER, "email-drafter"));
    const tools = await drafter.tools();
    expect(tools).not.toContain("set_project_pipeline");
    expect(tools).toContain("update_node");
    expect((await drafter.json<{ tasks: unknown[] }>("get_my_tasks", { agent: "email-drafter" })).tasks).toEqual([]);
  });
});
