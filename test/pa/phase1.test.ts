// Phase 1 test scenarios (docs/phase-1.md.md) plus auth and search checks.
// Auth is OAuth since phase 2 — see helpers.ts for how tokens are issued.
// Runs inside workerd against a local D1 with schema + seed applied.

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { nextCode } from "../../src/worker/pa/codes";
import { validate } from "../../src/worker/pa/validate";
import { client, mcpRequest, tokenFor } from "./helpers";

const USER = "steven";

let steven: ReturnType<typeof client>;
beforeAll(async () => {
  steven = client(await tokenFor(USER));
});

async function mcp(method: string, params: unknown = {}) {
  return steven.request(method, params);
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  return steven.call(name, args);
}

async function callToolJson<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}) {
  const result = await callTool(name, args);
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0].text) as T;
}

async function insertRequirement(code: string, parentCode = "PRJ-001") {
  const parent = await env.PA_DB.prepare("SELECT id FROM nodes WHERE user_id = ? AND code = ?")
    .bind(USER, parentCode)
    .first<{ id: number }>();
  await env.PA_DB.prepare(
    `INSERT INTO nodes (user_id, code, parent_id, type, title, summary, detail_yaml, status, impl)
     VALUES (?, ?, ?, 'requirement', 'Battery sizing calculator', 'Size a C&I battery from interval data.',
             'description: Size batteries from 30-min interval data\n', 'active', 'new')`,
  )
    .bind(USER, code, parent!.id)
    .run();
}

describe("MCP server", () => {
  it("initializes and advertises the instructions and the read tools", async () => {
    const init = await mcp("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: { instructions: string } };
    expect(initBody.result.instructions).toMatch(/get_instructions.*get_context/s);

    const list = await mcp("tools/list");
    const tools = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["get_context", "get_instructions", "get_node", "list_actions", "search"]),
    );
  });

  it("rejects a missing or wrong token with an OAuth challenge", async () => {
    const none = await mcpRequest("tools/list", {}, null);
    expect(none.status).toBe(401);
    expect(none.headers.get("WWW-Authenticate")).toMatch(/resource_metadata=/);
    expect((await mcpRequest("tools/list", {}, "nope")).status).toBe(401);
    // The phase-1 token-in-URL form is gone.
    expect((await mcpRequest("tools/list", {}, null, "/mcp/test-token")).status).toBe(401);
  });

  it("get_instructions returns the operating manual", async () => {
    const result = await callTool("get_instructions");
    expect(result.content[0].text).toMatch(/Classification rules/);
    expect(result.content[0].text).toMatch(/Read summaries first/);
  });
});

describe("Scenario: get_context lists the 10 seeded projects with context", () => {
  it("returns 10 projects, each with a context point", async () => {
    const ctx = await callToolJson<{
      projects: { code: string; title: string; context: { point: string }[] }[];
      open_actions: unknown[];
      proposed_requirements: unknown[];
      recently_updated: unknown[];
    }>("get_context");
    expect(ctx.projects).toHaveLength(10);
    expect(ctx.projects[0]).toMatchObject({ code: "PRJ-001", title: "UP Power" });
    expect(ctx.projects[0].context[0].point).toBe("C&I solar + battery business");
    for (const p of ctx.projects) expect(p.context.length).toBeGreaterThan(0);
    expect(ctx.projects.map((p) => p.title)).toContain("Marketing Agent");
    expect(ctx.recently_updated.length).toBeLessThanOrEqual(10);
    // Read tools return summaries, not YAML.
    expect(JSON.stringify(ctx)).not.toContain("detail_yaml");
  });
});

describe("Scenario: get_node by code", () => {
  it("returns the full REQ-001 node, and the project shows it as a child", async () => {
    await insertRequirement("REQ-001");
    const node = await callToolJson<Record<string, unknown>>("get_node", { id: "REQ-001" });
    expect(node).toMatchObject({
      kind: "node",
      code: "REQ-001",
      type: "requirement",
      title: "Battery sizing calculator",
      status: "active",
      impl: "new",
      parent_code: "PRJ-001",
      project: "PRJ-001 UP Power",
    });
    expect(node.detail_yaml).toContain("description:");
    expect(node).not.toHaveProperty("user_id");

    const project = await callToolJson<{ children: { code: string }[] }>("get_node", { id: "prj-001" });
    expect(project.children.map((c) => c.code)).toContain("REQ-001");
  });

  it("returns an error for an unknown code", async () => {
    const result = await callTool("get_node", { id: "REQ-999" });
    expect(result.isError).toBe(true);
  });
});

describe("Scenario: validate rejects unknown fields", () => {
  it("names the unknown field", () => {
    const res = validate("requirement", "description: Something\nfoo: 1\n");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toContainEqual({ field: "foo", reason: "unknown field" });
  });

  it("names nested fields and missing required fields", () => {
    const res = validate(
      "requirement",
      "test_scenarios:\n  - given: a\n    when: b\ncontext:\n  - point: x\n    colour: red\n",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toContainEqual({ field: "test_scenarios[0].then", reason: "required field missing" });
    expect(res.errors).toContainEqual({ field: "context[0].colour", reason: "unknown field" });
  });

  it("accepts valid YAML for every type, and reports bad YAML", () => {
    expect(validate("project", "context:\n  - point: x\n    from: seed\nrepo: gh/x\n").ok).toBe(true);
    expect(
      validate(
        "requirement",
        "description: d\nproposal:\n  proposed_by: Ann\n  options: [a, b]\n  preference: a\n",
      ).ok,
    ).toBe(true);
    expect(validate("feature", "description: d\nlinks: [https://x]\n").ok).toBe(true);
    expect(validate("action", "notes: n\nrecipients: [ann@x.com]\ntrigger: when ready\n").ok).toBe(true);
    expect(validate("context", "point: p\nlink: https://x\n").ok).toBe(true);
    expect(validate("feature", "").ok).toBe(true);
    const bad = validate("feature", "description: [unclosed\n");
    expect(bad.ok).toBe(false);
  });
});

describe("Scenario: concurrent code requests get different codes", () => {
  it("never hands out the same code twice", async () => {
    const codes = await Promise.all(Array.from({ length: 5 }, () => nextCode(env.PA_DB, USER, "requirement")));
    expect(new Set(codes).size).toBe(5);
    for (const c of codes) expect(c).toMatch(/^REQ-\d{3}$/);
    // Seeded project counter continues after PRJ-010.
    expect(await nextCode(env.PA_DB, USER, "project")).toBe("PRJ-011");
    expect(await nextCode(env.PA_DB, "someone-else", "action")).toBe("ACT-001");
  });
});

describe("search and list_actions", () => {
  it("finds a seeded project by a word in its context", async () => {
    const res = await callToolJson<{ projects: { code: string }[] }>("search", { text: "zoho" });
    expect(res.projects.map((p) => p.code)).toEqual(["PRJ-009"]);
  });

  it("finds by prefix, filters by type, and survives FTS syntax characters", async () => {
    const res = await callToolJson<{ total: number; projects: unknown[] }>("search", {
      text: 'migrat "AND (',
      type: "project",
    });
    expect(res.projects.length).toBeGreaterThan(0);
  });

  it("sorts open actions by priority and hides done/deleted ones", async () => {
    const db = env.PA_DB;
    const prj = await db.prepare("SELECT id FROM nodes WHERE code = 'PRJ-002'").first<{ id: number }>();
    await db.batch([
      db.prepare(
        "INSERT INTO actions (user_id, code, title, priority, related_node_id) VALUES (?, 'ACT-001', 'Low one', 'low', ?)",
      ).bind(USER, prj!.id),
      db.prepare(
        "INSERT INTO actions (user_id, code, title, priority, related_node_id) VALUES (?, 'ACT-002', 'High one', 'high', ?)",
      ).bind(USER, prj!.id),
      db.prepare("INSERT INTO actions (user_id, code, title, status) VALUES (?, 'ACT-003', 'Done one', 'done')").bind(USER),
      db.prepare(
        "INSERT INTO actions (user_id, code, title, deleted_at) VALUES (?, 'ACT-004', 'Deleted one', datetime('now'))",
      ).bind(USER),
      db.prepare("INSERT INTO actions (user_id, code, title) VALUES ('other-user', 'ACT-001', 'Not mine')"),
    ]);

    const open = await callToolJson<{ actions: { code: string }[] }>("list_actions");
    expect(open.actions.map((a) => a.code)).toEqual(["ACT-002", "ACT-001"]);

    const all = await callToolJson<{ actions: { code: string }[] }>("list_actions", { include_done: true });
    expect(all.actions.map((a) => a.code)).toEqual(["ACT-002", "ACT-001", "ACT-003"]);

    const byProject = await callToolJson<{ actions: { code: string; project: string }[] }>("list_actions", {
      project_id: "PRJ-002",
    });
    expect(byProject.actions.map((a) => a.code)).toEqual(["ACT-002", "ACT-001"]);
    expect(byProject.actions[0].project).toBe("PRJ-002 Smart Home");

    const none = await callToolJson<{ actions: unknown[] }>("list_actions", { project_id: "PRJ-001" });
    expect(none.actions).toEqual([]);

    const deleted = await callToolJson<{ total: number }>("search", { text: "Deleted" });
    expect(deleted.total).toBe(0);

    const action = await callToolJson<Record<string, unknown>>("get_node", { id: "ACT-002" });
    expect(action).toMatchObject({ kind: "action", code: "ACT-002", related: "PRJ-002" });
  });
});
