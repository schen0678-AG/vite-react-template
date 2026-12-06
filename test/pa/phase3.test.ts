// Phase 3 test scenarios (docs/phase-3.md.md): website REST API (session
// cookie, view-as, Outbox .eml), the chat assistant loop and onboarding.

import type Anthropic from "@anthropic-ai/sdk";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  MONTHLY_CAP_MICRO_USD,
  RESTRUCTURE_MODEL,
  overCap,
  pickModel,
  runChat,
  type ChatClient,
  type ChatEvent,
} from "../../src/worker/pa/chat";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser } from "./helpers";

/* ── Helpers ───────────────────────────────────────────────── */

async function sessionFor(userId: string) {
  return `${SESSION_COOKIE}=${await createSession(env, userId)}`;
}

function api(cookie: string | null, extra: Record<string, string> = {}) {
  const call = (method: string, path: string, body?: unknown) =>
    exports.default.fetch(`${ORIGIN}/api/pa${path}`, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extra,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  return {
    raw: call,
    async json<T = Record<string, unknown>>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
      const res = await call(method, path, body);
      const data = (await res.json()) as T;
      expect(res.status, JSON.stringify(data)).toBe(status);
      return data;
    },
  };
}

let steven: ReturnType<typeof api>;
let bob: ReturnType<typeof api>;

beforeAll(async () => {
  await addUser("bob", "bob@example.com");
  steven = api(await sessionFor("steven"));
  bob = api(await sessionFor("bob"));
});

/* ── Session + isolation ───────────────────────────────────── */

describe("Web session", () => {
  it("refuses requests without a session cookie", async () => {
    const res = await api(null).raw("GET", "/me");
    expect(res.status).toBe(401);
  });

  it("refuses a forged session id", async () => {
    const res = await api(`${SESSION_COOKIE}=nope`).raw("GET", "/context");
    expect(res.status).toBe(401);
  });

  it("/me reports role and onboarding", async () => {
    const me = await steven.json<{ user: { id: string; role: string }; onboarded: boolean }>("GET", "/me");
    expect(me.user).toMatchObject({ id: "steven", role: "admin" });
    expect(me.onboarded).toBe(true);
    const bobMe = await bob.json<{ onboarded: boolean }>("GET", "/me");
    expect(bobMe.onboarded).toBe(false);
  });

  it("another user's node is Not found", async () => {
    await bob.json("GET", "/nodes/PRJ-001", undefined, 404);
  });

  it("/pa/login redirects to Google with PKCE", async () => {
    const res = await exports.default.fetch(`${ORIGIN}/pa/login?next=/assistant/outbox`, { redirect: "manual" });
    if (res.status === 500) return; // GOOGLE_CLIENT_ID not set in this environment
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.host).toBe("accounts.google.com");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/pa/login/callback`);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

/* ── Search, tree, inline edit ─────────────────────────────── */

describe("Scenario: search", () => {
  it("returns grouped results with codes", async () => {
    await steven.json("POST", "/nodes", {
      type: "requirement",
      parent_id: "PRJ-007",
      title: "Telegram bot input",
      summary: "Capture notes from a chat bot.",
    });
    const res = await steven.json<{ requirements: { code: string; project: string }[] }>("GET", "/search?q=bot");
    expect(res.requirements[0].code).toMatch(/^REQ-\d+$/);
    expect(res.requirements[0].project).toMatch(/^PRJ-007 /);
  });
});

describe("Scenario: inline edit of a test scenario", () => {
  it("saves YAML through the same validation, and rejects unknown fields", async () => {
    const created = await steven.json<{ node: { code: string } }>("POST", "/nodes", {
      type: "requirement",
      parent_id: "PRJ-001",
      title: "Battery dispatch report",
    });
    const code = created.node.code;
    const yaml = "test_scenarios:\n  - given: a site\n    when: the report runs\n    then: it shows dispatch\n";
    const updated = await steven.json<{ node: { detail_yaml: string } }>("PATCH", `/nodes/${code}`, { detail_yaml: yaml });
    expect(updated.node.detail_yaml).toBe(yaml);
    const bad = await steven.json<{ errors: { field: string }[] }>(
      "PATCH",
      `/nodes/${code}`,
      { detail_yaml: "colour: blue\n" },
      400,
    );
    expect(bad.errors[0].field).toContain("colour");
  });

  it("rejects wrongly typed input before it reaches the write", async () => {
    const res = await steven.json<{ errors: { field: string }[] }>("PATCH", "/nodes/PRJ-001", { title: 42 }, 400);
    expect(res.errors[0].field).toBe("title");
  });

  it("tree nests requirements under projects", async () => {
    const tree = await steven.json<{ projects: { code: string; children: { code: string }[] }[] }>("GET", "/tree");
    expect(tree.projects).toHaveLength(10);
    const upPower = tree.projects.find((p) => p.code === "PRJ-001")!;
    expect(upPower.children.some((r) => r.code.startsWith("REQ-"))).toBe(true);
  });
});

/* ── View as (admin, read-only) ────────────────────────────── */

describe("View as", () => {
  it("admin can read another user's data but not write it", async () => {
    const asBob = api((await sessionFor("steven")), { "X-PA-View-As": "bob" });
    const ctx = await asBob.json<{ projects: unknown[] }>("GET", "/context");
    expect(ctx.projects).toHaveLength(0);
    await asBob.json("POST", "/nodes", { type: "project", title: "Nope" }, 403);
  });

  it("a normal user can't view as anyone, or see user management", async () => {
    const res = await api(await sessionFor("bob"), { "X-PA-View-As": "steven" }).raw("GET", "/context");
    expect(res.status).toBe(403);
    await bob.json("GET", "/users", undefined, 403);
  });

  it("admin can add a user with a slug id", async () => {
    const res = await steven.json<{ user: { id: string; role: string } }>("POST", "/users", {
      email: "carol.lee@example.com",
      name: "Carol",
    });
    expect(res.user).toMatchObject({ id: "carol-lee", role: "user" });
  });
});

/* ── Outbox ────────────────────────────────────────────────── */

describe("Scenario: Outbox", () => {
  let draftId: number;
  let actionCode: string;

  beforeAll(async () => {
    const act = await steven.json<{ action: { code: string } }>("POST", "/actions", { title: "Reply to Ann" });
    actionCode = act.action.code;
    const saved = await env.PA_DB.prepare(
      `INSERT INTO drafts (user_id, action_id, "to", cc, subject, body)
       SELECT 'steven', id, 'ann@example.com', 'joe@example.com', 'Testing update', 'Hi Ann,
Testing moves to next week.' FROM actions WHERE user_id = 'steven' AND code = ? RETURNING id`,
    )
      .bind(actionCode)
      .first<{ id: number }>();
    draftId = saved!.id;
  });

  it("lists ready drafts with full body and mailto", async () => {
    const res = await steven.json<{ drafts: { id: number; body: string; mailto: string | null }[] }>("GET", "/drafts");
    const d = res.drafts.find((x) => x.id === draftId)!;
    expect(d.body).toContain("next week");
    expect(d.mailto).toMatch(/^mailto:ann@example\.com\?/);
  });

  it("downloads an unsent .eml with To, Cc, subject and no From", async () => {
    const res = await steven.raw("GET", `/drafts/${draftId}.eml`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("message/rfc822");
    expect(res.headers.get("Content-Disposition")).toContain('filename="Testing update.eml"');
    const eml = await res.text();
    expect(eml).toContain("To: ann@example.com");
    expect(eml).toContain("Cc: joe@example.com");
    expect(eml).toContain("X-Unsent: 1");
    expect(eml).not.toMatch(/^From:/m);
  });

  it("another user can't download it", async () => {
    const res = await bob.raw("GET", `/drafts/${draftId}.eml`);
    expect(res.status).toBe(404);
  });

  it("discard then restore", async () => {
    await steven.json("DELETE", `/drafts/${draftId}`);
    await steven.json("GET", `/drafts/${draftId}`, undefined, 404);
    await steven.json("POST", `/drafts/${draftId}/restore`);
  });

  it("mark sent moves the draft to Sent and closes the action", async () => {
    await steven.json("POST", `/drafts/${draftId}/sent`);
    const sent = await steven.json<{ drafts: { id: number }[] }>("GET", "/drafts?status=sent");
    expect(sent.drafts.map((d) => d.id)).toContain(draftId);
    const action = await steven.json<{ status: string }>("GET", `/actions/${actionCode}`);
    expect(action.status).toBe("done");
  });
});

describe("Plan viewer", () => {
  it("answers no plan yet for a requirement without one", async () => {
    const created = await steven.json<{ node: { code: string } }>("POST", "/nodes", {
      type: "requirement",
      parent_id: "PRJ-002",
      title: "Scene presets",
    });
    const res = await steven.json<{ plan: unknown; requirement: { code: string } }>(
      "GET",
      `/plans/${created.node.code}`,
    );
    expect(res.requirement.code).toBe(created.node.code);
    expect(res.plan).toBeNull();
  });
});

/* ── Onboarding ────────────────────────────────────────────── */

describe("Onboarding", () => {
  it("a template creates empty projects once", async () => {
    await addUser("dina", "dina@example.com");
    const dina = api(await sessionFor("dina"));
    const res = await dina.json<{ created: string[] }>("POST", "/onboarding", { template: "personal" });
    expect(res.created).toEqual(["PRJ-001", "PRJ-002", "PRJ-003", "PRJ-004", "PRJ-005"]);
    await dina.json("POST", "/onboarding", { template: "blank" }, 409);
    const me = await dina.json<{ onboarded: boolean }>("GET", "/me");
    expect(me.onboarded).toBe(true);
  });
});

/* ── Chat assistant ────────────────────────────────────────── */

type Block = Anthropic.ContentBlock;

/** A fake Claude that replays scripted responses in order. */
function scripted(responses: Block[][]): ChatClient & { calls: Anthropic.MessageStreamParams[] } {
  const calls: Anthropic.MessageStreamParams[] = [];
  return {
    calls,
    messages: {
      stream(params) {
        calls.push(structuredClone(params));
        const content = responses.shift() ?? [{ type: "text", text: "Done.", citations: null } as Block];
        const texts = content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text);
        return {
          on(_event, cb) {
            texts.forEach(cb);
            return this;
          },
          async finalMessage() {
            return {
              id: "msg",
              type: "message",
              role: "assistant",
              model: params.model,
              content,
              stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            } as unknown as Anthropic.Message;
          },
        };
      },
    },
  };
}

const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
  ({ type: "tool_use", id, name, input }) as unknown as Block;

async function chat(client: ChatClient, text: string, userId = "steven") {
  const events: ChatEvent[] = [];
  await runChat({ db: env.PA_DB, userId, turns: [{ role: "user", content: text }], client, emit: (e) => void events.push(e) });
  return events;
}

async function nodeParent(code: string) {
  return env.PA_DB.prepare(
    "SELECT p.code AS parent FROM nodes n JOIN nodes p ON p.id = n.parent_id WHERE n.user_id = 'steven' AND n.code = ?",
  )
    .bind(code)
    .first<{ parent: string }>();
}

describe("Scenario: chat moves a feature", () => {
  it("runs move_node directly and the feature keeps its code", async () => {
    const reqA = (await steven.json<{ node: { code: string } }>("POST", "/nodes", { type: "requirement", parent_id: "PRJ-003", title: "Source A" })).node.code;
    const reqB = (await steven.json<{ node: { code: string } }>("POST", "/nodes", { type: "requirement", parent_id: "PRJ-003", title: "Target B" })).node.code;
    const fea = (await steven.json<{ node: { code: string } }>("POST", "/nodes", { type: "feature", parent_id: reqA, title: "Row diff" })).node.code;

    const fake = scripted([[toolUse("t1", "move_node", { id: fea, new_parent_id: reqB })], []]);
    const events = await chat(fake, `move ${fea} under ${reqB}`);
    expect(fake.calls[0].model).toBe(RESTRUCTURE_MODEL);
    expect(events.find((e) => e.type === "tool")).toMatchObject({ name: "move_node", ok: true });
    expect(events.some((e) => e.type === "confirm")).toBe(false);
    expect(await nodeParent(fea)).toEqual({ parent: reqB });
    // The tool result went back to Claude in the second request.
    const last = fake.calls[1].messages.at(-1)!;
    expect(JSON.stringify(last.content)).toContain(fea);
  });
});

describe("Scenario: chat deletes, merges and bulk moves run directly (FEA-030)", () => {
  const newNode = async (body: Record<string, unknown>) =>
    (await steven.json<{ node: { code: string } }>("POST", "/nodes", body)).node.code;

  it("merges inside the loop with no confirm event", async () => {
    const a = await newNode({ type: "requirement", parent_id: "PRJ-004", title: "Report A" });
    const b = await newNode({ type: "requirement", parent_id: "PRJ-004", title: "Report B" });
    const merge = { source_ids: [b], target_id: a, summary: "Both reports in one.", detail_yaml: "" };

    const fake = scripted([[toolUse("t1", "merge_nodes", merge)], []]);
    const events = await chat(fake, `merge ${a} and ${b}`);
    expect(events.find((e) => e.type === "tool")).toMatchObject({ name: "merge_nodes", ok: true });
    expect(events.some((e) => e.type === "confirm")).toBe(false);
    await steven.json("GET", `/nodes/${b}`, undefined, 404);
  });

  it("deletes inside the loop, and restore brings the node back", async () => {
    const req = await newNode({ type: "requirement", parent_id: "PRJ-004", title: "Throwaway" });

    const del = scripted([[toolUse("d1", "delete_node", { id: req })], []]);
    const events = await chat(del, `delete ${req}`);
    expect(events.find((e) => e.type === "tool")).toMatchObject({ name: "delete_node", ok: true });
    expect(events.some((e) => e.type === "confirm")).toBe(false);
    await steven.json("GET", `/nodes/${req}`, undefined, 404);

    const restore = scripted([[toolUse("r1", "restore_node", { id: req })], []]);
    await chat(restore, `restore ${req}`);
    await steven.json("GET", `/nodes/${req}`);
  });

  it("runs three moves in one turn directly", async () => {
    const from = await newNode({ type: "requirement", parent_id: "PRJ-003", title: "Moves from" });
    const to = await newNode({ type: "requirement", parent_id: "PRJ-003", title: "Moves to" });
    const feas = [await newNode({ type: "feature", parent_id: from, title: "F1" }), await newNode({ type: "feature", parent_id: from, title: "F2" }), await newNode({ type: "feature", parent_id: from, title: "F3" })];

    const fake = scripted([feas.map((id, i) => toolUse(`m${i}`, "move_node", { id, new_parent_id: to })), []]);
    const events = await chat(fake, "move these three features");
    expect(events.filter((e) => e.type === "tool" && e.ok)).toHaveLength(3);
    expect(events.some((e) => e.type === "confirm")).toBe(false);
    for (const f of feas) expect(await nodeParent(f)).toEqual({ parent: to });
  });
});

describe("Chat usage cap", () => {
  it("records cost and caps non-admins at US$5 a month", async () => {
    const fake = scripted([[{ type: "text", text: "Hi", citations: null } as Block]]);
    await chat(fake, "hello", "bob");
    const row = await env.PA_DB.prepare("SELECT cost_micro_usd FROM chat_usage WHERE user_id = 'bob'").first<{ cost_micro_usd: number }>();
    expect(row!.cost_micro_usd).toBe(1000 * 2 + 100 * 10); // Sonnet 5.5 prices
    await env.PA_DB.prepare("UPDATE chat_usage SET cost_micro_usd = ? WHERE user_id = 'bob'").bind(MONTHLY_CAP_MICRO_USD).run();
    const res = await bob.raw("POST", "/chat", { messages: [{ role: "user", content: "hello" }] });
    expect(res.status).toBe(429);
  });

  it("admin is not capped", async () => {
    await env.PA_DB.prepare(
      `INSERT INTO chat_usage (user_id, month, cost_micro_usd) VALUES ('steven', ?, ?)
       ON CONFLICT (user_id, month) DO UPDATE SET cost_micro_usd = excluded.cost_micro_usd`,
    )
      .bind(new Date().toISOString().slice(0, 7), MONTHLY_CAP_MICRO_USD * 2)
      .run();
    expect(await overCap(env.PA_DB, "steven", "admin")).toBe(false);
    expect(await overCap(env.PA_DB, "bob", "user")).toBe(true);
  });

  it("chat is read-only while viewing as another user", async () => {
    const res = await api(await sessionFor("steven"), { "X-PA-View-As": "bob" }).raw("POST", "/chat", {
      messages: [{ role: "user", content: "hello" }],
    });
    expect(res.status).toBe(403);
  });

  it("routes restructures to Opus and everything else to Sonnet", () => {
    expect(pickModel([{ role: "user", content: "把 FEA-1 移到 REQ-2" }])).toBe(RESTRUCTURE_MODEL);
    expect(pickModel([{ role: "user", content: "what is open?" }])).toBe("claude-sonnet-5-5");
  });
});
