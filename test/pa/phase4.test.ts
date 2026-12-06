// Phase 4 test scenarios (docs/phase-4.md.md), Worker side: the agent registry
// and its tokens, /agent-mcp and its tool set, the agent tools, and
// add_attachment. The container scheduler has its own tests in agents/test.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "../../src/worker/pa/agents";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser, agentDefinition, client, mcpRequest, tokenFor, type ToolResult } from "./helpers";

/* ── Helpers ───────────────────────────────────────────────── */

async function web(userId: string) {
  const cookie = `${SESSION_COOKIE}=${await createSession(env, userId)}`;
  return async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, status = 200) => {
    const res = await exports.default.fetch(`${ORIGIN}/api/pa${path}`, {
      method,
      headers: { Cookie: cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(status);
    return (await res.json()) as T;
  };
}

/** An MCP client on /agent-mcp with an agent token. */
function agent(token: string) {
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const res = await mcpRequest("tools/call", { name, arguments: args }, token, "/agent-mcp");
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: ToolResult }).result;
  };
  return {
    call,
    request: (method: string, params: unknown = {}) => mcpRequest(method, params, token, "/agent-mcp"),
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

type Tasks = { agent: string; enabled: boolean; tasks: { kind: string; code: string; title: string }[] };

let stevenWeb: Awaited<ReturnType<typeof web>>;
let bobWeb: Awaited<ReturnType<typeof web>>;
let steven: ReturnType<typeof client>;
let inboxId: number;
let inboxToken: string;
let drafterToken: string;
let bobDrafterToken: string;

beforeAll(async () => {
  await addUser("bob", "bob@example.com");
  stevenWeb = await web("steven");
  bobWeb = await web("bob");
  steven = client(await tokenFor("steven"));
  const inbox = await stevenWeb<{ id: number; token: string }>("POST", "/agents", {
    name: "pa-inbox",
    target: "laptop",
    description: "Turns PA Gmail mail into items",
    definition_yaml: agentDefinition("Files PA Gmail mail"),
  });
  inboxId = inbox.id;
  inboxToken = inbox.token;
  drafterToken = (await stevenWeb<{ token: string }>("POST", "/agents", { name: "email-drafter", target: "laptop", definition_yaml: agentDefinition() })).token;
  bobDrafterToken = (await bobWeb<{ token: string }>("POST", "/agents", { name: "email-drafter", definition_yaml: agentDefinition() })).token;
});

/* ── Registry and tokens ───────────────────────────────────── */

describe("Agent registry and tokens", () => {
  it("stores only the token hash", async () => {
    expect(inboxToken).toMatch(/^agt_[A-Za-z0-9_-]{40,}$/);
    const row = await env.PA_DB.prepare("SELECT token_hash FROM agents WHERE id = ?").bind(inboxId).first<{ token_hash: string }>();
    expect(row!.token_hash).toBe(await hashToken(inboxToken));
    expect(row!.token_hash).not.toContain(inboxToken);
  });

  it("lists agents with their state, never the token", async () => {
    const { agents } = await stevenWeb<{ agents: Record<string, unknown>[] }>("GET", "/agents");
    expect(agents.map((a) => a.name)).toEqual(["email-drafter", "pa-inbox"]);
    expect(agents[1]).toMatchObject({ target: "laptop", enabled: true, has_token: true });
    expect(JSON.stringify(agents)).not.toContain("agt_");
    expect(agents[1]).not.toHaveProperty("token_hash");
  });

  it("rejects a bad or duplicate name", async () => {
    const bad = await stevenWeb<{ errors: { field: string }[] }>("POST", "/agents", { name: "PA Inbox!" }, 400);
    expect(bad.errors[0].field).toBe("name");
    await stevenWeb("POST", "/agents", { name: "pa-inbox", definition_yaml: agentDefinition() }, 409);
  });

  it("refuses requests without a valid agent token, and OAuth tokens on /agent-mcp", async () => {
    expect((await mcpRequest("tools/list", {}, null, "/agent-mcp")).status).toBe(401);
    expect((await mcpRequest("tools/list", {}, "agt_nope", "/agent-mcp")).status).toBe(401);
    expect((await mcpRequest("tools/list", {}, await tokenFor("steven"), "/agent-mcp")).status).toBe(401);
    // ...and an agent token is not an OAuth token for /mcp.
    expect((await mcpRequest("tools/list", {}, inboxToken, "/mcp")).status).toBe(401);
  });

  it("a new token replaces the old one; revoke cuts access", async () => {
    const { id, token } = await stevenWeb<{ id: number; token: string }>("POST", "/agents", { name: "req-tidier", definition_yaml: agentDefinition() });
    expect((await agent(token).request("tools/list")).status).toBe(200);
    const { token: next } = await stevenWeb<{ token: string }>("POST", `/agents/${id}/token`);
    expect((await agent(token).request("tools/list")).status).toBe(401);
    expect((await agent(next).request("tools/list")).status).toBe(200);
    await stevenWeb("DELETE", `/agents/${id}/token`);
    expect((await agent(next).request("tools/list")).status).toBe(401);
    // Another user can't touch it.
    await bobWeb("POST", `/agents/${id}/token`, undefined, 404);
  });

  it("updates last_seen on every call", async () => {
    await agent(inboxToken).request("tools/list");
    const { agents } = await stevenWeb<{ agents: { name: string; online: boolean }[] }>("GET", "/agents");
    expect(agents.find((a) => a.name === "pa-inbox")!.online).toBe(true);
  });
});

/* ── Tool set ──────────────────────────────────────────────── */

describe("Agent tool set", () => {
  it("exposes the agent tools and no destructive ones", async () => {
    const res = await agent(inboxToken).request("tools/list");
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["get_my_tasks", "get_task_context", "complete_task", "report_run", "create_action", "add_attachment"]),
    );
    for (const banned of [
      "delete_node",
      "delete_action",
      "delete_contact",
      "delete_draft",
      "merge_nodes",
      "move_node",
      "restore_node",
      "mark_draft_sent",
    ]) {
      expect(names).not.toContain(banned);
    }
  });

  it("an agent can't run a hidden tool by name", async () => {
    const text = await agent(inboxToken).error("delete_node", { id: "PRJ-001" });
    expect(text).toMatch(/not found/i);
    expect((await steven.json<{ code: string }>("get_node", { id: "PRJ-001" })).code).toBe("PRJ-001");
  });

  it("OAuth users don't get the agent tools", async () => {
    const res = await steven.request("tools/list");
    const names = ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(names).toContain("add_attachment");
    expect(names).not.toContain("get_my_tasks");
  });
});

/* ── Tasks ─────────────────────────────────────────────────── */

describe("get_my_tasks / get_task_context / complete_task", () => {
  let actCode: string;
  let reqCode: string;

  beforeAll(async () => {
    await steven.json("upsert_contact", { name: "Ann Lee", email: "ann@example.com", card: "Leads the testing team." });
    await stevenWeb("PUT", "/settings", { writing_style: "Short and direct." });
    reqCode = (
      await steven.json<{ node: { code: string } }>("create_node", {
        type: "requirement",
        parent_id: "PRJ-001",
        title: "Customer portal",
        detail_yaml: "description: A portal\ncontext:\n  - point: Ann wants weekly status\n    from: Ann Lee\n",
      })
    ).node.code;
    actCode = (
      await steven.json<{ action: { code: string } }>("create_action", {
        title: "Reply to Ann about the testing delay",
        related_node_id: reqCode,
        detail_yaml: "recipients:\n  - ann@example.com\n",
        agent: "email-drafter",
      })
    ).action.code;
    // Bob has an email-drafter task of his own.
    const bob = client(await tokenFor("bob"));
    const bobProject = await bob.json<{ node: { code: string } }>("create_node", { type: "project", title: "Bob stuff" });
    await bob.json("create_action", { title: "Bob's reply", related_node_id: bobProject.node.code, agent: "email-drafter" });
  });

  it("returns only this agent's pending tasks for its owner", async () => {
    const mine = await agent(drafterToken).json<Tasks>("get_my_tasks", { agent: "email-drafter" });
    expect(mine.tasks.map((t) => t.code)).toEqual([actCode]);
    const bobs = await agent(bobDrafterToken).json<Tasks>("get_my_tasks", { agent: "email-drafter" });
    expect(bobs.tasks.map((t) => t.title)).toEqual(["Bob's reply"]);
    const inbox = await agent(inboxToken).json<Tasks>("get_my_tasks", { agent: "pa-inbox" });
    expect(inbox.tasks).toEqual([]);
  });

  it("the agent name must match the token", async () => {
    expect(await agent(inboxToken).error("get_my_tasks", { agent: "email-drafter" })).toMatch(/belongs to pa-inbox/);
  });

  it("another agent can't read or complete the task", async () => {
    expect(await agent(inboxToken).error("get_task_context", { id: actCode })).toMatch(/Not a task of pa-inbox/);
    // Codes are per user (Bob has his own ACT-001), so Bob's agent tries Steven's task by id.
    const { id } = await steven.json<{ id: number }>("get_node", { id: actCode });
    expect(await agent(bobDrafterToken).error("complete_task", { id, result: "x", status: "done" })).toMatch(/Not a task/);
  });

  it("task context carries ancestors, contacts and writing style", async () => {
    const ctx = await agent(drafterToken).json<{
      record: { code: string };
      ancestors: { code: string; context: unknown[] }[];
      contacts: { name: string }[];
      writing_style: string;
    }>("get_task_context", { id: actCode });
    expect(ctx.record.code).toBe(actCode);
    expect(ctx.ancestors.map((a) => a.code)).toEqual([reqCode, "PRJ-001"]);
    expect(ctx.ancestors[0].context).toHaveLength(1);
    expect(ctx.contacts.map((c) => c.name)).toEqual(["Ann Lee"]);
    expect(ctx.writing_style).toBe("Short and direct.");
  });

  it("a disabled agent gets no tasks", async () => {
    const { agents } = await stevenWeb<{ agents: { id: number; name: string }[] }>("GET", "/agents");
    const id = agents.find((a) => a.name === "email-drafter")!.id;
    await stevenWeb("PATCH", `/agents/${id}`, { enabled: false });
    const off = await agent(drafterToken).json<Tasks>("get_my_tasks", { agent: "email-drafter" });
    expect(off).toMatchObject({ enabled: false, tasks: [] });
    await stevenWeb("PATCH", `/agents/${id}`, { enabled: true });
  });

  it("failed → last_error on the record (no retry); re-queueing clears it", async () => {
    const res = await agent(drafterToken).json("complete_task", {
      id: actCode,
      result: "No email for the recipient\nstack trace…",
      status: "failed",
    });
    expect(res).toMatchObject({ code: actCode, agent_status: "failed" });
    const { actions } = await stevenWeb<{ actions: { code: string; agent_status: string; last_error: string }[] }>(
      "GET",
      "/actions",
    );
    expect(actions.find((a) => a.code === actCode)).toMatchObject({
      agent_status: "failed",
      last_error: "No email for the recipient",
    });
    expect((await agent(drafterToken).json<Tasks>("get_my_tasks", { agent: "email-drafter" })).tasks).toEqual([]);

    await steven.json("update_action", { id: actCode, agent: "email-drafter" });
    expect((await agent(drafterToken).json<Tasks>("get_my_tasks", { agent: "email-drafter" })).tasks).toHaveLength(1);
    await agent(drafterToken).json("complete_task", { id: actCode, result: "Draft saved", status: "done" });
    const after = await steven.json<{ agent_status: string; last_error: string | null }>("get_node", { id: actCode });
    expect(after).toMatchObject({ agent_status: "done", last_error: null });
  });

  it("report_run sets and clears the agent's last error", async () => {
    await agent(inboxToken).json("report_run", { agent: "pa-inbox", error: "Gmail 500\nmore" });
    let { agents } = await stevenWeb<{ agents: { name: string; last_error: string | null }[] }>("GET", "/agents");
    expect(agents.find((a) => a.name === "pa-inbox")!.last_error).toBe("Gmail 500");
    await agent(inboxToken).json("report_run", { agent: "pa-inbox", error: "" });
    ({ agents } = await stevenWeb("GET", "/agents"));
    expect(agents.find((a) => a.name === "pa-inbox")!.last_error).toBeNull();
  });
});

/* ── pa-inbox writes ───────────────────────────────────────── */

describe("Scenario: an email with a PDF attachment", () => {
  const link = "https://mail.google.com/mail/u/?authuser=schen0678pa@gmail.com#all/18c2f0a1b2c3d4e5";

  it("records a reference with the file name and Gmail link", async () => {
    const inbox = agent(inboxToken);
    const { action } = await inbox.json<{ action: { code: string } }>("create_action", {
      title: "Review the Q3 tariff report",
      related_node_id: "PRJ-001",
      detail_yaml: `source_link: "${link}"\n`,
    });
    const res = await inbox.json<{ attached_to: string; attachment: { file_name: string; link: string } }>(
      "add_attachment",
      { target: action.code, file_name: "Q3-tariffs.pdf", link, summary: "Q3 tariff report mentioned in the email" },
    );
    expect(res).toMatchObject({ attached_to: action.code, attachment: { file_name: "Q3-tariffs.pdf", link } });
    const full = await steven.json<{ attachments: { file_name: string; link: string }[] }>("get_node", { id: action.code });
    expect(full.attachments).toEqual([expect.objectContaining({ file_name: "Q3-tariffs.pdf", link })]);
  });

  it("attaches to a node too, and validates the link", async () => {
    const res = await agent(inboxToken).json<{ attached_to: string }>("add_attachment", {
      target: "PRJ-001",
      file_name: "NSW-incentive.pdf",
      link,
    });
    expect(res.attached_to).toBe("PRJ-001");
    const bad = await agent(inboxToken).error("add_attachment", { target: "PRJ-001", file_name: "x.pdf", link: "file:///etc/passwd" });
    expect(bad).toMatch(/link/);
  });

  it("can't attach to another user's record", async () => {
    // Bob has a PRJ-001 of his own; Steven's project, by id, is invisible to him.
    const { id } = await steven.json<{ id: number }>("get_node", { id: "PRJ-001" });
    const bobAgent = agent(bobDrafterToken);
    expect(await bobAgent.error("add_attachment", { target: id, file_name: "x.pdf", link })).toMatch(/Not found/);
  });
});
