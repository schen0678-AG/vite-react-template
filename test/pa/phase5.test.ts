// Phase 5 test scenarios (docs/phase-5.md.md), Worker side: req-tidier's
// content-hash queue, quiet period and write tools. email-drafter needs no
// Worker code (phase-4 platform + save_draft); its skill is checked end to end.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { contentHash } from "../../src/worker/pa/tidy";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser, client, mcpRequest, tokenFor, type ToolResult, agentDefinition } from "./helpers";

/* ── Helpers ───────────────────────────────────────────────── */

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
  };
}

type Tasks = { tasks: { code: string }[] };
type Ctx = {
  record: { code: string; hash: string };
  features: { code: string; hash: string; detail_yaml: string }[];
  ancestors: { code: string; repo?: string | null }[];
};

/** Pretends the given nodes were last edited `minutes` ago (the quiet period is 15). */
async function age(codes: string[], minutes = 20) {
  for (const code of codes) {
    await env.PA_DB.prepare(`UPDATE nodes SET updated_at = datetime('now', ?) WHERE user_id = 'tess' AND code = ?`)
      .bind(`-${minutes} minutes`, code)
      .run();
  }
}

async function row(code: string) {
  return env.PA_DB.prepare(
    "SELECT id, parent_id, status, content_hash, tidied_hash, agent, agent_status, last_error FROM nodes WHERE user_id = 'tess' AND code = ?",
  )
    .bind(code)
    .first<{ id: number; parent_id: number; status: string; content_hash: string | null; tidied_hash: string | null; agent: string | null; agent_status: string | null; last_error: string | null }>();
}

let tess: ReturnType<typeof client>;
let tidier: ReturnType<typeof agent>;
let tidierToken: string;
let drafterToken: string;
let projectCode: string;

const due = async () => (await tidier.json<Tasks>("get_my_tasks", { agent: "req-tidier" })).tasks.map((t) => t.code);

async function newRequirement(title: string, features: string[], parent = projectCode) {
  const req = (await tess.json<{ node: { code: string } }>("create_node", { type: "requirement", parent_id: parent, title, summary: `${title}.` })).node.code;
  const feas: string[] = [];
  for (const f of features) {
    feas.push((await tess.json<{ node: { code: string } }>("create_node", { type: "feature", parent_id: req, title: f })).node.code);
  }
  return { req, feas };
}

beforeAll(async () => {
  await addUser("tess", "tess@example.com");
  tess = client(await tokenFor("tess"));
  tidierToken = await registerAgent("tess", "req-tidier");
  tidier = agent(tidierToken);
  drafterToken = await registerAgent("tess", "email-drafter");
  projectCode = (
    await tess.json<{ node: { code: string } }>("create_node", {
      type: "project",
      title: "Tidy lab",
      detail_yaml: "repo: ~/Projects/tidy-lab\n",
    })
  ).node.code;
});

/* ── Content hash ──────────────────────────────────────────── */

describe("Content hash", () => {
  it("ignores YAML formatting and links, not content", async () => {
    const base = { type: "feature", title: "Export", summary: "CSV export." };
    const a = await contentHash({ ...base, detail_yaml: "description: Export rows\nlinks:\n  - https://a.example\n" });
    const b = await contentHash({ ...base, detail_yaml: "links: [https://b.example]\ndescription:   Export rows\n" });
    const c = await contentHash({ ...base, detail_yaml: "description: Export all rows\n" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("is stored on every write; legacy rows (both NULL) count as tidied", async () => {
    const { req } = await newRequirement("Legacy", ["One"]);
    expect((await row(req))!.content_hash).toMatch(/^[0-9a-f]{64}$/);
    await env.PA_DB.prepare("UPDATE nodes SET content_hash = NULL, tidied_hash = NULL WHERE user_id = 'tess' AND (code = ? OR parent_id = ?)")
      .bind(req, (await row(req))!.id)
      .run();
    await age([req]);
    expect(await due()).not.toContain(req);
  });
});

/* ── Queue ─────────────────────────────────────────────────── */

describe("req-tidier queue", () => {
  it("waits out the quiet period after the last edit in the group", async () => {
    const { req, feas } = await newRequirement("Quiet", ["A", "B"]);
    expect(await due()).not.toContain(req);
    await age([req, ...feas]);
    expect(await due()).toContain(req);
    // Editing one feature restarts the clock for the whole requirement.
    await tess.json("update_node", { id: feas[0], summary: "Changed just now." });
    expect(await due()).not.toContain(req);
  });

  it("skips implemented requirements and parked projects", async () => {
    const parked = (await tess.json<{ node: { code: string } }>("create_node", { type: "project", title: "Parked one", status: "parked" })).node.code;
    const { req: inParked } = await newRequirement("In parked", ["X"], parked);
    const { req: done } = await newRequirement("Done one", ["Y"]);
    await tess.json("update_node", { id: done, status: "implemented" });
    await age([inParked, done]);
    const list = await due();
    expect(list).not.toContain(inParked);
    expect(list).not.toContain(done);
  });

  it("only req-tidier sees the tidy tools, and it can't use update_node or deletes", async () => {
    const names = async (token: string) =>
      ((await (await mcpRequest("tools/list", {}, token, "/agent-mcp")).json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    const tidierTools = await names(tidierToken);
    expect(tidierTools).toEqual(expect.arrayContaining(["tidy_node", "split_requirement", "get_task_context", "get_node"]));
    for (const banned of ["update_node", "create_node", "move_node", "merge_nodes", "delete_node", "save_draft"]) {
      expect(tidierTools).not.toContain(banned);
    }
    const drafterTools = await names(drafterToken);
    expect(drafterTools).not.toContain("tidy_node");
    expect(drafterTools).not.toContain("split_requirement");
  });
});

/* ── Tidy and split ────────────────────────────────────────── */

describe("Scenario: a messy requirement with 8 features", () => {
  let req: string;
  let feas: string[];

  beforeAll(async () => {
    ({ req, feas } = await newRequirement("Custmer portal", [
      "Login with emial",
      "Password reset",
      "Two factor login",
      "Session timeout",
      "Invoice list",
      "Invoice PDF download",
      "Pay invoice online",
      "Payment receipts",
    ]));
    await age([req, ...feas]);
  });

  it("task context has every feature in full and the project's repo", async () => {
    const ctx = await tidier.json<Ctx>("get_task_context", { id: req });
    expect(ctx.features.map((f) => f.code)).toEqual(feas);
    expect(ctx.record.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx.ancestors.at(-1)).toMatchObject({ code: projectCode, repo: "~/Projects/tidy-lab" });
  });

  it("refuses a stale hash (Steven edited it meanwhile)", async () => {
    const ctx = await tidier.json<Ctx>("get_task_context", { id: req });
    await tess.json("update_node", { id: feas[0], summary: "Steven's edit." });
    expect(await tidier.error("tidy_node", { id: feas[0], expected_hash: ctx.features[0].hash, title: "Login with email" })).toMatch(
      /changed since you read it/,
    );
    expect((await tess.json<{ summary: string }>("get_node", { id: feas[0] })).summary).toBe("Steven's edit.");
    await age([req, ...feas]);
  });

  it("splits off a requirement in the same project and refuses foreign features", async () => {
    const { feas: other } = await newRequirement("Other", ["Elsewhere"]);
    expect(await tidier.error("split_requirement", { id: req, title: "x", summary: "x", feature_ids: [other[0]] })).toMatch(/not a feature of/);
    expect(await tidier.error("split_requirement", { id: req, title: "x", summary: "x", feature_ids: feas })).toMatch(/At least one feature must stay/);

    const res = await tidier.json<{ created: string; moved: string[] }>("split_requirement", {
      id: req,
      title: "Customer portal billing",
      summary: "Invoices and online payment in the customer portal.",
      detail_yaml: "test_scenarios:\n  - given: a customer with an unpaid invoice\n    when: they pay online\n    then: the invoice shows as paid\n",
      feature_ids: feas.slice(4),
    });
    expect(res.moved).toEqual(feas.slice(4));
    const created = await row(res.created);
    expect(created!.parent_id).toBe((await row(projectCode))!.id);
    expect(created!.tidied_hash).toBe(created!.content_hash);
    expect(created!.status).toBe("active");
    for (const f of feas.slice(4)) expect((await row(f))!.parent_id).toBe(created!.id);
  });

  it("tidies text and scenarios; status can't be changed; a second run finds nothing", async () => {
    const ctx = await tidier.json<Ctx>("get_task_context", { id: req });
    expect(ctx.features).toHaveLength(4);
    // tidy_node has no status field: an extra one is ignored and the status stays.
    await tidier.call("tidy_node", { id: req, expected_hash: ctx.record.hash, status: "implemented" });
    expect((await row(req))!.status).toBe("active");
    await tidier.json("tidy_node", {
      id: req,
      expected_hash: ctx.record.hash,
      title: "Customer portal sign-in",
      detail_yaml: "test_scenarios:\n  - given: a registered customer\n    when: they sign in with email\n    then: they see their dashboard\n",
    });
    await tidier.json("tidy_node", { id: feas[0], expected_hash: ctx.features[0].hash, title: "Sign in with email" });
    // The other features need no change: complete_task marks them tidied.
    await tidier.json("complete_task", { id: req, result: "Tidied and split", status: "done" });

    const r = await row(req);
    expect(r).toMatchObject({ status: "active", agent: null, agent_status: null });
    expect(r!.tidied_hash).toBe(r!.content_hash);
    for (const f of feas.slice(0, 4)) {
      const fr = await row(f);
      expect(fr!.tidied_hash).toBe(fr!.content_hash);
    }
    await age([req, ...feas]);
    expect(await due()).not.toContain(req);
    expect((await tess.json<{ title: string }>("get_node", { id: req })).title).toBe("Customer portal sign-in");
  });

  it("editing one feature re-queues only its requirement", async () => {
    await tess.json("update_node", { id: feas[1], summary: "Reset by email link." });
    await age([req, ...feas]);
    const list = await due();
    expect(list).toContain(req);
  });

  it("failed → reason on the requirement, no retry until the next edit", async () => {
    await tidier.json("complete_task", { id: req, result: "Contradictory features\nmore", status: "failed" });
    expect(await row(req)).toMatchObject({ agent: "req-tidier", agent_status: "failed", last_error: "Contradictory features" });
    await age([req, ...feas]);
    expect(await due()).not.toContain(req);
    // A later good run clears the failure.
    await tess.json("update_node", { id: feas[2], summary: "Code by authenticator app." });
    await age([req, ...feas]);
    expect(await due()).toContain(req);
    await tidier.json("complete_task", { id: req, result: "ok", status: "done" });
    expect(await row(req)).toMatchObject({ agent: null, agent_status: null, last_error: null });
  });
});
