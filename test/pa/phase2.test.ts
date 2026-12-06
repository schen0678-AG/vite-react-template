// Phase 2 test scenarios (docs/phase-2.md.md): OAuth isolation and write tools.

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { sensitiveKind } from "../../src/worker/pa/sensitive";
import { ORIGIN, addUser, client, tokenFor } from "./helpers";

type Node = {
  id: number;
  code: string;
  type: string;
  status: string;
  impl: string | null;
  parent_code: string | null;
  project: string | null;
  detail_yaml: string;
  children: { code: string }[];
  related_actions: { code: string }[];
};
type Written = { node: Node; warnings: string[] };
type Action = { code: string; priority: string; owner: string; status: string; related: string | null; title: string };

let steven: ReturnType<typeof client>;
let bob: ReturnType<typeof client>;

beforeAll(async () => {
  await addUser("bob", "bob@example.com");
  steven = client(await tokenFor("steven"));
  bob = client(await tokenFor("bob"));
});

const req = (title: string, parent = "PRJ-001", extra: Record<string, unknown> = {}) =>
  steven.json<Written>("create_node", { type: "requirement", parent_id: parent, title, ...extra });
const feat = (title: string, parent: string) =>
  steven.json<Written>("create_node", { type: "feature", parent_id: parent, title });

describe("OAuth discovery", () => {
  it("publishes authorization server and protected resource metadata", async () => {
    const as = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(as.status).toBe(200);
    const meta = (await as.json()) as Record<string, string>;
    expect(meta).toMatchObject({
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/token`,
      registration_endpoint: `${ORIGIN}/register`,
    });
    const pr = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(((await pr.json()) as { resource: string }).resource).toBe(`${ORIGIN}/mcp`);
  });

  it("a token for a user that no longer exists is refused", async () => {
    const ghost = client(await tokenFor("ghost"));
    const res = await ghost.request("tools/list");
    expect(res.status).toBe(401);
  });
});

describe("Scenario: one sentence creates a requirement under UP Power", () => {
  it("assigns a REQ code under PRJ-001", async () => {
    const { node, warnings } = await req("Generate a website per customer", "PRJ-001", {
      summary: "Generate a tailored website for each UP Power customer.",
      detail_yaml: "description: One generated site per C&I customer\n",
    });
    expect(node.code).toMatch(/^REQ-\d{3}$/);
    expect(node).toMatchObject({
      type: "requirement",
      status: "active",
      impl: "new",
      parent_code: "PRJ-001",
      project: "PRJ-001 UP Power",
    });
    expect(warnings).toEqual([]);
    const found = await steven.json<{ requirements: { code: string }[] }>("search", { text: "website per customer" });
    expect(found.requirements.map((r) => r.code)).toContain(node.code);
  });

  it("rejects a requirement without a project parent, and a project with a parent", async () => {
    const noParent = await steven.error("create_node", { type: "requirement", title: "x" });
    expect(noParent.errors).toContainEqual({ field: "parent_id", reason: "a requirement must be under a project" });
    const { node } = await req("Holder");
    const wrong = await steven.error("create_node", { type: "requirement", parent_id: node.code, title: "x" });
    expect(wrong.errors?.[0].reason).toMatch(/must be under a project; REQ-\d+ is a requirement/);
    const prj = await steven.error("create_node", { type: "project", parent_id: "PRJ-001", title: "x" });
    expect(prj.errors?.[0].field).toBe("parent_id");
  });

  it("rejected writes don't burn codes", async () => {
    const a = await req("Before");
    await steven.error("create_node", { type: "requirement", parent_id: "PRJ-001", title: "x", detail_yaml: "foo: 1\n" });
    const b = await req("After");
    expect(Number(b.node.code.slice(4))).toBe(Number(a.node.code.slice(4)) + 1);
  });
});

describe("Scenario: move_node", () => {
  it("rejects moving a feature directly under a project; keeps the code on a valid move", async () => {
    const r1 = (await req("Move source")).node;
    const r2 = (await req("Move target", "PRJ-002")).node;
    const f = (await feat("Movable feature", r1.code)).node;

    const bad = await steven.error("move_node", { id: f.code, new_parent_id: "PRJ-001" });
    expect(bad.errors).toContainEqual({
      field: "new_parent_id",
      reason: "a feature must be under a requirement; PRJ-001 is a project",
    });

    const moved = await steven.json<Written>("move_node", { id: f.code, new_parent_id: r2.code });
    expect(moved.node).toMatchObject({ code: f.code, parent_code: r2.code, project: "PRJ-002 Smart Home" });

    const prj = await steven.error("move_node", { id: "PRJ-001", new_parent_id: "PRJ-002" });
    expect(prj.error).toMatch(/projects can't be moved/);
  });
});

describe("Scenario: a second user cannot see or touch Steven's data", () => {
  it("returns not found for every cross-user read and write", async () => {
    const { node } = await req("Steven only");
    const notFound = `Not found: ${node.code}`;

    const read = await bob.call("get_node", { id: node.code });
    expect(read.isError).toBe(true);
    expect(read.content[0].text).toBe(notFound);
    expect((await bob.call("get_node", { id: node.id })).isError).toBe(true);

    expect((await bob.error("update_node", { id: node.code, title: "hijack" })).error).toBe(notFound);
    expect((await bob.error("delete_node", { id: node.code })).error).toBe(notFound);
    expect((await bob.error("create_node", { type: "feature", parent_id: node.code, title: "x" })).error).toBe(
      notFound,
    );
    expect((await bob.error("create_action", { title: "x", related_node_id: node.code })).error).toBe(notFound);

    const ctx = await bob.json<{ projects: unknown[] }>("get_context");
    expect(ctx.projects).toEqual([]);
    const search = await bob.json<{ total: number }>("search", { text: "Steven only" });
    expect(search.total).toBe(0);

    // Bob's own codes start at 001 and don't collide with Steven's.
    const bobPrj = await bob.json<Written>("create_node", { type: "project", title: "Bob's project" });
    expect(bobPrj.node.code).toBe("PRJ-001");
    const still = await steven.json<Node>("get_node", { id: "PRJ-001" });
    expect(still).toMatchObject({ code: "PRJ-001" });
    expect((still as unknown as { title: string }).title).toBe("UP Power");
  });
});

describe("Scenario: update_action without priority keeps normal", () => {
  it("defaults owner me / priority normal and leaves priority alone on update", async () => {
    const { action } = await steven.json<{ action: Action }>("create_action", {
      title: "Send the battery quote",
      related_node_id: "PRJ-001",
    });
    expect(action).toMatchObject({ owner: "me", priority: "normal", status: "open", related: "PRJ-001" });

    const updated = await steven.json<{ action: Action }>("update_action", {
      id: action.code,
      title: "Send the revised battery quote",
    });
    expect(updated.action).toMatchObject({ priority: "normal", title: "Send the revised battery quote" });

    const done = await steven.json<{ action: Action }>("update_action", { id: action.code, status: "done" });
    expect(done.action.status).toBe("done");

    expect((await steven.error("update_action", { id: action.code })).error).toMatch(/Nothing to update/);
    await steven.json("delete_action", { id: action.code });
    expect((await steven.call("get_node", { id: action.code })).isError).toBe(true);
    await steven.json("restore_action", { id: action.code });
    expect((await steven.json<Action>("get_node", { id: action.code })).code).toBe(action.code);
  });

  it("an email reply action is queued for the email-drafter", async () => {
    const { action } = await steven.json<{ action: Action & { agent: string; agent_status: string } }>(
      "create_action",
      { title: "Reply to Ann about meter data", agent: "email-drafter", detail_yaml: "recipients: [ann@example.com]\n" },
    );
    expect(action).toMatchObject({ agent: "email-drafter", agent_status: "pending" });
  });
});

describe("Scenario: sensitive data is rejected", () => {
  it("rejects a phone number in detail_yaml, naming the field", async () => {
    const res = await steven.error("create_node", {
      type: "requirement",
      parent_id: "PRJ-001",
      title: "Call back",
      detail_yaml: "description: Site visit\ncontext:\n  - point: Call Ann on 0412 345 678\n",
    });
    expect(res.errors).toHaveLength(1);
    expect(res.errors![0].field).toBe("detail_yaml.context[0].point");
    expect(res.errors![0].reason).toMatch(/looks like a phone number/);
  });

  it("checks titles, action owners and contact cards too", async () => {
    expect((await steven.error("create_action", { title: "Pay card 4111 1111 1111 1111" })).errors?.[0]).toMatchObject({
      field: "title",
      reason: expect.stringMatching(/card number/),
    });
    expect((await steven.error("upsert_contact", { name: "Ann", card: "Her TFN is 123 456 782" })).errors?.[0].field).toBe(
      "card",
    );
  });

  it("flags the obvious cases", () => {
    expect(sensitiveKind("+61 412 345 678")).toBe("a phone number");
    expect(sensitiveKind("ring (02) 9876 5432")).toBe("a phone number");
    expect(sensitiveKind("1300 123 456")).toBe("a phone number");
    expect(sensitiveKind("手机 13812345678")).toBe("a phone number");
    expect(sensitiveKind("card 4111-1111-1111-1111")).toBe("a card number");
    expect(sensitiveKind("BSB 062-000 acct 12345678")).toBe("an ID or account number");
    expect(sensitiveKind("passport N1234567")).toBe("a passport number");
    expect(sensitiveKind("身份证 11010519491231002X")).toBeTruthy();
    expect(sensitiveKind("GB82 WEST 1234 5698 7654 32")).toBe("a bank account number (IBAN)");
    expect(sensitiveKind("ref 123456789012")).toBe("an ID or account number");
  });

  it("does not flag normal business text", () => {
    for (const ok of [
      "Due 2026-11-30T09:00",
      "Follow up REQ-012 and ACT-003",
      "Quote is $1,200,000 for 100-500 kW",
      "See https://contoso.sharepoint.com/sites/x/Shared%20Documents/1234567890123/plan.docx",
      "Email ann.smith2024@example.com",
      "Map GL account 410000 to 520000",
      "3.14159265 ratio",
      "Year 2026, 30 sites, 4000 postcode",
    ]) {
      expect(sensitiveKind(ok), ok).toBeNull();
    }
  });
});

describe("Schema validation and warnings", () => {
  it("rejects unknown YAML fields and bad enums, naming the field", async () => {
    const res = await steven.error("create_node", {
      type: "feature",
      parent_id: (await req("Schema holder")).node.code,
      title: "x",
      detail_yaml: "description: d\ncolour: red\n",
    });
    expect(res.errors).toContainEqual({ field: "detail_yaml.colour", reason: "unknown field" });
    const st = await steven.error("create_node", { type: "project", title: "x", status: "proposed" });
    expect(st.errors).toContainEqual({ field: "status", reason: "must be one of: active, parked" });
  });

  it("allows proposal only on proposed requirements", async () => {
    const proposal = "description: d\nproposal:\n  proposed_by: Ann\n  options: [a, b]\n  preference: a\n";
    const bad = await steven.error("create_node", {
      type: "requirement",
      parent_id: "PRJ-001",
      title: "x",
      detail_yaml: proposal,
    });
    expect(bad.errors).toContainEqual({ field: "detail_yaml.proposal", reason: "only allowed when status is proposed" });

    const { node } = await req("Ann's idea", "PRJ-001", { status: "proposed", detail_yaml: proposal });
    expect(node.status).toBe("proposed");
    // Accepting without dropping the proposal is refused; with the new YAML it works.
    expect((await steven.error("update_node", { id: node.code, status: "active" })).errors?.[0].field).toBe(
      "detail_yaml.proposal",
    );
    const accepted = await steven.json<Written>("update_node", {
      id: node.code,
      status: "active",
      detail_yaml: "description: d\n",
    });
    expect(accepted.node).toMatchObject({ status: "active", detail_yaml: "description: d\n" });
  });

  it("warns (not errors) when a requirement gets a 6th feature", async () => {
    const { node: r } = await req("Big requirement");
    for (let i = 1; i <= 5; i++) expect((await feat(`F${i}`, r.code)).warnings).toEqual([]);
    const sixth = await feat("F6", r.code);
    expect(sixth.node.code).toMatch(/^FEA-/);
    expect(sixth.warnings[0]).toMatch(new RegExp(`${r.code} has 6 features`));
  });

  it("update_node overwrites YAML entirely and keeps the code", async () => {
    const { node } = await req("Overwrite me", "PRJ-001", {
      detail_yaml: "description: old\nlinks: [https://a]\n",
    });
    const res = await steven.json<Written>("update_node", { id: node.code, detail_yaml: "description: new\n" });
    expect(res.node).toMatchObject({ code: node.code, detail_yaml: "description: new\n" });
  });
});

describe("Soft delete, restore and merge", () => {
  it("delete cascades to children; restore brings back exactly what was deleted with it", async () => {
    const { node: r } = await req("Delete me");
    const f1 = (await feat("Child one", r.code)).node;
    const f2 = (await feat("Child two", r.code)).node;
    await steven.json("delete_node", { id: f2.code }); // deleted separately, earlier

    const del = await steven.json<{ deleted: string[] }>("delete_node", { id: r.code });
    expect(del.deleted).toEqual([f1.code, r.code].sort());
    expect((await steven.call("get_node", { id: f1.code })).isError).toBe(true);
    expect((await steven.error("restore_node", { id: f1.code })).error).toMatch(/restore REQ-\d+ first/);

    const res = await steven.json<{ restored: string[]; node: Node }>("restore_node", { id: r.code });
    expect(res.restored).toEqual([f1.code, r.code].sort());
    expect(res.node.children.map((c) => c.code)).toEqual([f1.code]);
    expect((await steven.call("get_node", { id: f2.code })).isError).toBe(true);
  });

  it("merge writes the target, moves children and actions, soft-deletes sources", async () => {
    const { node: a } = await req("Merge A");
    const { node: b } = await req("Merge B");
    const fb = (await feat("B's feature", b.code)).node;
    const act = (await steven.json<{ action: Action }>("create_action", { title: "On B", related_node_id: b.code }))
      .action;

    const merged = await steven.json<{ merged: string[]; node: Node }>("merge_nodes", {
      source_ids: [b.code],
      target_id: a.code,
      summary: "A and B combined.",
      detail_yaml: "description: combined\n",
    });
    expect(merged.merged).toEqual([b.code]);
    expect(merged.node.children.map((c) => c.code)).toContain(fb.code);
    expect(merged.node.related_actions.map((x) => x.code)).toContain(act.code);
    expect((await steven.call("get_node", { id: b.code })).isError).toBe(true);
    expect((await steven.error("merge_nodes", {
      source_ids: ["PRJ-002"],
      target_id: a.code,
      summary: "x",
      detail_yaml: "",
    })).error).toMatch(/types must match/);
  });
});

describe("Contacts", () => {
  it("upserts by email, limits the card, soft-deletes", async () => {
    const created = await steven.json<{ created: boolean; contact: { id: number; name: string } }>("upsert_contact", {
      name: "Ann Lee",
      email: "Ann@Example.com",
      group: "Nescam",
      role: "Finance lead",
      default_field: "to",
      card: "Discussed the account mapping for the new entities.",
    });
    expect(created.created).toBe(true);

    const updated = await steven.json<{ created: boolean; contact: { id: number; role: string; name: string } }>(
      "upsert_contact",
      { email: "ann@example.com", role: "CFO" },
    );
    expect(updated).toMatchObject({ created: false, contact: { id: created.contact.id, role: "CFO", name: "Ann Lee" } });

    const long = await steven.error("upsert_contact", { email: "ann@example.com", card: "x".repeat(301) });
    expect(long.errors?.[0]).toMatchObject({ field: "card", reason: expect.stringMatching(/301 characters; max 300/) });

    const list = await steven.json<{ contacts: { name: string }[] }>("get_contacts", { group: "nescam" });
    expect(list.contacts.map((c) => c.name)).toEqual(["Ann Lee"]);
    expect((await bob.json<{ contacts: unknown[] }>("get_contacts")).contacts).toEqual([]);
    expect((await bob.error("upsert_contact", { id: created.contact.id, role: "x" })).error).toMatch(/Not found/);

    await steven.json("delete_contact", { id: created.contact.id });
    expect((await steven.json<{ contacts: unknown[] }>("get_contacts")).contacts).toEqual([]);
  });

  it("restore_contact undoes a delete, unless a live contact has the same email", async () => {
    const { contact } = await steven.json<{ contact: { id: number } }>("upsert_contact", { name: "Ben Hall", email: "ben@example.com" });
    await steven.json("delete_contact", { id: contact.id });
    const restored = await steven.json<{ contact: { id: number; name: string } }>("restore_contact", { id: contact.id });
    expect(restored.contact).toMatchObject({ id: contact.id, name: "Ben Hall" });
    expect((await steven.json<{ contacts: { name: string }[] }>("get_contacts", { query: "ben@" })).contacts.map((c) => c.name)).toEqual(["Ben Hall"]);
    expect((await bob.error("restore_contact", { id: contact.id })).error).toMatch(/Not found/);

    await steven.json("delete_contact", { id: contact.id });
    await steven.json("upsert_contact", { name: "Ben Hall (new)", email: "BEN@example.com" });
    expect((await steven.error("restore_contact", { id: contact.id })).error).toMatch(/already has ben@example.com/);
  });
});
