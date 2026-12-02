// Phase 2.5 test scenarios (docs/phase-2.5.md.md): the Outbox.

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildEml, buildMailto } from "../../src/worker/pa/outbox";
import { addUser, client, tokenFor } from "./helpers";

type Draft = {
  id: number;
  action: string | null;
  to: string;
  cc: string;
  subject: string;
  body?: string;
  preview?: string;
  status: "ready" | "sent";
  sent_at: string | null;
  mailto: string | null;
};
type Saved = { created: boolean; draft: Draft };

let steven: ReturnType<typeof client>;
let bob: ReturnType<typeof client>;

beforeAll(async () => {
  await addUser("bob", "bob@example.com");
  steven = client(await tokenFor("steven"));
  bob = client(await tokenFor("bob"));
});

const newAction = async (title: string) =>
  (await steven.json<{ action: { code: string } }>("create_action", { title })).action.code;
const ready = async () => (await steven.json<{ drafts: Draft[] }>("list_drafts")).drafts;

describe("Migration 0003", () => {
  it("drafts.action_id is nullable and status defaults to ready", async () => {
    const cols = await env.PA_DB.prepare("SELECT name, \"notnull\", dflt_value FROM pragma_table_info('drafts')").all<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>();
    const byName = Object.fromEntries(cols.results.map((c) => [c.name, c]));
    expect(byName.action_id.notnull).toBe(0);
    expect(byName.status.dflt_value).toBe("'ready'");
    for (const c of ["created_at", "updated_at", "sent_at", "deleted_at"]) expect(byName[c]).toBeDefined();
  });
});

describe("Scenario: save_draft for an action", () => {
  it("creates one ready draft with a mailto link; saving again overwrites it", async () => {
    const act = await newAction("Reply to Ann about the testing delay");
    const first = await steven.json<Saved>("save_draft", {
      action_id: act,
      to: "ann@example.com",
      subject: "Testing delay",
      body: "Hi Ann,\nTesting moves to next week.\nSteven",
    });
    expect(first.created).toBe(true);
    expect(first.draft).toMatchObject({ action: act, status: "ready", to: "ann@example.com" });
    expect(first.draft.mailto).toMatch(/^mailto:ann@example\.com\?/);
    expect(first.draft.mailto).toContain("%0D%0A");

    const second = await steven.json<Saved>("save_draft", {
      action_id: act,
      to: "ann@example.com, bo@example.com",
      subject: "Testing delay (update)",
      body: "Hi Ann,\nTesting moves to Friday.",
    });
    expect(second.created).toBe(false);
    expect(second.draft.id).toBe(first.draft.id);

    const mine = (await ready()).filter((d) => d.action === act);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ subject: "Testing delay (update)", to: "ann@example.com, bo@example.com" });
    expect(mine[0].preview).toBe("Hi Ann, Testing moves to Friday.");
    expect(mine[0].mailto).toMatch(/^mailto:ann@example\.com,bo@example\.com\?/);
  });

  it("creates a standalone chat draft without an action", async () => {
    const { created, draft } = await steven.json<Saved>("save_draft", {
      to: "carl@example.com",
      cc: "dee@example.com",
      subject: "Catch up",
      body: "Free on Thursday?",
    });
    expect(created).toBe(true);
    expect(draft).toMatchObject({ action: null, cc: "dee@example.com", status: "ready" });
    expect(draft.mailto).toContain("?cc=dee@example.com&subject=Catch%20up&body=");
    const full = await steven.json<Draft>("get_draft", { id: draft.id });
    expect(full.body).toBe("Free on Thursday?");
  });
});

describe("Scenario: save_draft validation", () => {
  it("rejects a bad address, naming to[0]", async () => {
    const res = await steven.error("save_draft", { to: "not-an-email", subject: "x", body: "y" });
    expect(res.errors).toContainEqual({ field: "to[0]", reason: "not a valid email address" });
    const second = await steven.error("save_draft", { to: "a@example.com, nope", cc: "bad", subject: "x", body: "y" });
    expect(second.errors?.map((e) => e.field)).toEqual(["to[1]", "cc[0]"]);
  });

  it("rejects a phone number in the body, naming body", async () => {
    const res = await steven.error("save_draft", {
      to: "ann@example.com",
      subject: "Call me",
      body: "Ring me on 0412 345 678",
    });
    expect(res.errors).toHaveLength(1);
    expect(res.errors![0]).toMatchObject({ field: "body", reason: expect.stringMatching(/phone number/) });
    expect(res.errors![0].reason).not.toMatch(/Outlook|OneDrive/);
  });

  it("requires subject and body and caps the body", async () => {
    const res = await steven.error("save_draft", { to: "ann@example.com", subject: " ", body: "" });
    expect(res.errors?.map((e) => e.field)).toEqual(["subject", "body"]);
    const long = await steven.error("save_draft", { to: "ann@example.com", subject: "x", body: "a".repeat(20_001) });
    expect(long.errors?.[0]).toMatchObject({ field: "body", reason: expect.stringMatching(/max 20000/) });
  });
});

describe("Scenario: mark_draft_sent, delete, restore", () => {
  it("marks the draft sent and its action done", async () => {
    const act = await newAction("Send the site visit notes");
    const { draft } = await steven.json<Saved>("save_draft", {
      action_id: act,
      to: "ann@example.com",
      subject: "Site visit notes",
      body: "Notes attached in the shared folder.",
    });
    const sent = await steven.json<{ draft: Draft }>("mark_draft_sent", { id: draft.id });
    expect(sent.draft).toMatchObject({ status: "sent", sent_at: expect.any(String) });
    expect((await steven.json<{ status: string }>("get_node", { id: act })).status).toBe("done");
    expect((await ready()).map((d) => d.id)).not.toContain(draft.id);
    const sentList = await steven.json<{ drafts: Draft[] }>("list_drafts", { status: "sent" });
    expect(sentList.drafts.map((d) => d.id)).toContain(draft.id);
  });

  it("a deleted draft comes back with restore_draft", async () => {
    const { draft } = await steven.json<Saved>("save_draft", { to: "ann@example.com", subject: "Temp", body: "x" });
    await steven.json("delete_draft", { id: draft.id });
    expect((await ready()).map((d) => d.id)).not.toContain(draft.id);
    expect((await steven.call("get_draft", { id: draft.id })).isError).toBe(true);
    await steven.json("restore_draft", { id: draft.id });
    expect((await ready()).map((d) => d.id)).toContain(draft.id);
  });

  it("a discarded action draft can't be restored over a newer live one", async () => {
    const act = await newAction("Reply to Bo");
    const old = (await steven.json<Saved>("save_draft", { action_id: act, to: "bo@example.com", subject: "a", body: "a" }))
      .draft;
    await steven.json("delete_draft", { id: old.id });
    const fresh = await steven.json<Saved>("save_draft", { action_id: act, to: "bo@example.com", subject: "b", body: "b" });
    expect(fresh.created).toBe(true);
    expect((await steven.error("restore_draft", { id: old.id })).error).toMatch(/already has a live draft/);
  });
});

describe("Scenario: a second user cannot see Steven's drafts", () => {
  it("list is empty; every draft tool answers not found", async () => {
    const act = await newAction("Steven's private reply");
    const { draft } = await steven.json<Saved>("save_draft", {
      action_id: act,
      to: "ann@example.com",
      subject: "Private",
      body: "Only Steven sees this.",
    });
    expect((await bob.json<{ drafts: Draft[] }>("list_drafts")).drafts).toEqual([]);
    expect((await bob.error("mark_draft_sent", { id: draft.id })).error).toBe(`Not found: draft ${draft.id}`);
    expect((await bob.call("get_draft", { id: draft.id })).isError).toBe(true);
    expect((await bob.error("delete_draft", { id: draft.id })).error).toMatch(/Not found/);
    expect((await bob.error("save_draft", { action_id: act, to: "x@example.com", subject: "x", body: "x" })).error).toBe(
      `Not found: ${act}`,
    );
    expect((await steven.json<Draft>("get_draft", { id: draft.id })).status).toBe("ready");
  });
});

describe("outbox.ts", () => {
  const decodeB64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

  it("buildEml: CRLF, X-Unsent, no From, RFC 2047 subject, body round-trips", () => {
    const body = "你好 Ann,\n测试推迟到下周。\nThanks";
    const subject = "测试延期通知——关于下周的现场测试安排和准备工作";
    const eml = buildEml({ to: "ann@example.com", cc: "bo@example.com", subject, body });

    expect(eml.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    const [head, rawBody] = eml.split("\r\n\r\n");
    expect(head).toContain("\r\nX-Unsent: 1");
    expect(head).toMatch(/^To: ann@example\.com\r\nCc: bo@example\.com\r\n/);
    expect(head).not.toMatch(/^From:/im);
    expect(head).toContain("Content-Type: text/plain; charset=utf-8");
    expect(head).toContain("Content-Transfer-Encoding: base64");

    const words = [...head.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)];
    expect(words.length).toBeGreaterThan(1); // long subject is split and folded
    for (const w of words) expect(w[0].length).toBeLessThanOrEqual(75);
    expect(words.map((w) => decodeB64(w[1])).join("")).toBe(subject);

    expect(decodeB64(rawBody.replace(/\r\n/g, ""))).toBe(body.replace(/\n/g, "\r\n"));
    for (const line of rawBody.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
  });

  it("buildEml keeps an ASCII subject as is", () => {
    expect(buildEml({ to: "a@example.com", subject: "Hello", body: "x" })).toContain("\r\nSubject: Hello\r\n");
  });

  it("buildMailto returns null for a very long body", () => {
    expect(buildMailto({ to: "a@example.com", subject: "x", body: "word ".repeat(500) })).toBeNull();
    expect(buildMailto({ to: "a@example.com", subject: "x", body: "short" })).toBe(
      "mailto:a@example.com?subject=x&body=short",
    );
  });
});
