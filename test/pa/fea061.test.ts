// FEA-061 (REQ-006 phase 5): Skill 2, the pre-sale guide, and the Solar Domain
// Expert's co-review duty. The agent turn and the co-review call are driven by
// scripted fake Claude clients (never the real API).

import type Anthropic from "@anthropic-ai/sdk";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MODEL, recordUsage, setChatClientFactory, type ChatClient, type ChatEvent } from "../../src/worker/pa/chat";
import { findFigures, saveGuide, type GuideInput } from "../../src/worker/pa/guides";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { agentTopicsPrompt, appendMemory, loadTalkAgents, runAgentTurn, updateCustomerSheetFromChat } from "../../src/worker/pa/talk";
import { guideDocx, guideOutline, type Guide } from "../../src/react-app/pa/lib/guide";
import { ORIGIN, addUser, agentDefinition, client, mcpRequest, tokenFor, type ToolResult } from "./helpers";
import solarYaml from "../../pa/agents/solar-expert.yaml?raw";

type Block = Anthropic.ContentBlock;
type Response = { content: Block[] } | (() => { content: Block[] });

function scripted(responses: Response[]): ChatClient & { calls: Anthropic.MessageStreamParams[] } {
  const calls: Anthropic.MessageStreamParams[] = [];
  return {
    calls,
    messages: {
      stream(params) {
        calls.push(structuredClone(params));
        const next = responses.shift();
        const r = typeof next === "function" ? next() : (next ?? { content: [{ type: "text", text: "Done.", citations: null } as Block] });
        const texts = r.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text);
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
              content: r.content,
              stop_reason: r.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            } as unknown as Anthropic.Message;
          },
        };
      },
    },
  };
}

const text = (t: string) => ({ type: "text", text: t, citations: null }) as unknown as Block;
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input }) as unknown as Block;

type Web = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, status?: number) => Promise<T>;

async function web(userId: string): Promise<Web> {
  const cookie = `${SESSION_COOKIE}=${await createSession(env, userId)}`;
  return async <T,>(method: string, path: string, body?: unknown, status = 200) => {
    const res = await exports.default.fetch(`${ORIGIN}/api/pa${path}`, {
      method,
      headers: { Cookie: cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(status);
    return (await res.json()) as T;
  };
}

function agentClient(token: string) {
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
    async names() {
      const res = await mcpRequest("tools/list", {}, token, "/agent-mcp");
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    },
  };
}

interface GuideView {
  id: number;
  customer_sheet_id: number;
  customer: string;
  format: "web" | "word";
  url: string;
  guide: Guide;
}
interface Flag {
  id: number;
  reason: string;
  decision_point: string;
  raised_by: string | null;
}

let steven: Web;
let solarId: number;
let solarToken: string;
let inboxToken: string;
let acmeSheetId: number;

const guideRows = async () => (await env.PA_DB.prepare("SELECT COUNT(*) AS n FROM presale_guides").first<{ n: number }>())!.n;
const draftRows = async () => (await env.PA_DB.prepare("SELECT COUNT(*) AS n FROM drafts").first<{ n: number }>())!.n;
const flagRows = async () => (await env.PA_DB.prepare("SELECT COUNT(*) AS n FROM review_flags").first<{ n: number }>())!.n;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await pause(25);
  }
}

async function agentTurn(fake: ChatClient, message: string) {
  const events: ChatEvent[] = [];
  const agent = (await loadTalkAgents(env.PA_DB, "steven")).find((a) => a.name === "solar-expert")!;
  await runAgentTurn({
    db: env.PA_DB,
    userId: "steven",
    agent,
    turns: [{ role: "user", content: message }],
    client: fake,
    model: DEFAULT_MODEL,
    webSearch: false,
    emit: (e) => void events.push(e),
    recordUsage: (model, usage) => recordUsage(env.PA_DB, "steven", model, usage),
    today: "2026-12-06",
  });
  return events;
}

const GUIDE: GuideInput = {
  customer: "Acme Cold Storage",
  situation: "A cold storage site with a bill of about $9k a month and a large usable roof.",
  scenario: "Cold storage: refrigeration runs around the clock and peaks on hot afternoons.",
  solution: "Rooftop solar sized to the daytime refrigeration load, with a battery to shift solar into the evening and ride through outages.",
  benefits: [
    { area: "savings", point: "Solar covers much of the daytime refrigeration load, so less is bought from the grid.", basis: "sheet" },
    { area: "backup", point: "A battery keeps the cold rooms running through short outages, protecting stock.", basis: "memory" },
    { area: "peak-demand", point: "The battery can trim hot-afternoon peaks if the site runs long shifts.", basis: "assumption" },
    { area: "sustainability", point: "On-site solar supports the goal of lower emissions reported to customers.", basis: "assumption" },
  ],
  assumptions: ["The site runs refrigeration through the evening (operating hours are not confirmed yet)", "Sustainability reporting matters to Acme's customers"],
  sources: ["Cold storage loads peak on hot afternoons (knowledge base)"],
};

beforeAll(async () => {
  await addUser("steven", "steven@example.com", "admin");
  steven = await web("steven");
  const solar = await steven<{ id: number; token: string }>("POST", "/agents", {
    name: "solar-expert",
    description: "Solar Domain Expert",
    definition_yaml: solarYaml,
  });
  solarId = solar.id;
  solarToken = solar.token;
  inboxToken = (await steven<{ token: string }>("POST", "/agents", { name: "pa-inbox", description: "Inbox", definition_yaml: agentDefinition("Inbox") })).token;

  // Phase 4 in place: customer-sheet approved and one sheet with confirmed and unknown items.
  const filed = await agentClient(solarToken).json<{ proposal_id: number }>("propose_skill", {
    agent: "solar-expert",
    name: "customer-sheet",
    what_it_does: "Keeps one communication sheet per customer",
    inputs: ["chat notes"],
    outputs: ["a sheet"],
    boundaries: ["never sends the sheet"],
    example: "A bill noted in chat updates the sheet",
  });
  await steven("POST", `/agents/${solarId}/skills/proposals/${filed.proposal_id}/approve`);
  const sheet = await updateCustomerSheetFromChat(env.PA_DB, "steven", {
    customer: "Acme Cold Storage",
    items: [
      { section: "site_industry", topic: "industry", point: "Cold storage warehouse", status: "confirmed" },
      { section: "energy_use_bill", topic: "monthly bill", point: "About $9k a month on electricity", status: "confirmed" },
      { section: "operating_hours", topic: "operating hours", status: "unknown", question: "What hours do the cold rooms run each day?" },
    ],
  });
  acmeSheetId = sheet.sheet_id;
  await appendMemory(env.PA_DB, "steven", solarId, [
    { point: "Cold storage loads peak on hot afternoons", from: "web research", link: "https://example.org/cold-storage" },
    { point: "Only pursue C&I sites with electricity bills over $5k a month", from: "Steven in the Talk, 2026-12-01" },
  ]);
});

describe("1. The skill goes through the approval rule", () => {
  it("before approval the guide is refused, a proposal is filed and nothing is written", async () => {
    const fake = scripted([
      { content: [toolUse("r1", "run_skill", { skill: "presale-guide", request: "pre-sale guide for Acme", guide: GUIDE })] },
      {
        content: [
          toolUse("p1", "propose_skill", {
            name: "presale-guide",
            what_it_does: "Drafts a pre-sale benefit and solution guide before a customer meeting",
            inputs: ["customer sheet", "industry scenario", "knowledge base"],
            outputs: ["a guide as a web page or Word document"],
            boundaries: ["no prices unless Steven supplies them", "never sends the guide"],
            example: "Guide for Acme Cold Storage before Tuesday's meeting",
            missing_note: "Steven asked for a pre-sale guide for Acme Cold Storage",
          }),
        ],
      },
      { content: [text("The pre-sale guide skill is waiting for your approval.")] },
    ]);
    const events = await agentTurn(fake, "@Solar Expert prepare the pre-sale guide for Acme Cold Storage");
    const tools = events.filter((e) => e.type === "tool") as { name: string; ok: boolean; summary: string }[];
    // The read tool is not even offered before approval.
    expect((fake.calls[0].tools ?? []).map((t) => t.name)).not.toContain("get_guide_inputs");
    expect(tools.find((t) => t.name === "run_skill")).toMatchObject({ ok: false, summary: expect.stringMatching(/Missing skill: presale-guide/) });
    expect(tools.find((t) => t.name === "propose_skill")).toMatchObject({ ok: true });
    await expect(saveGuide(env.PA_DB, "steven", GUIDE, "")).rejects.toThrow(/Missing skill: presale-guide/);
    expect(await guideRows()).toBe(0);
  });

  it("Steven approves the filed proposal; the same call then writes", async () => {
    const row = await env.PA_DB.prepare("SELECT id, missing_note FROM skill_proposals WHERE skill_name = 'presale-guide' AND status = 'proposed'").first<{ id: number; missing_note: string }>();
    expect(row?.missing_note).toMatch(/pre-sale guide/);
    await steven("POST", `/agents/${solarId}/skills/proposals/${row!.id}/approve`);
    const agents = await loadTalkAgents(env.PA_DB, "steven");
    expect(agents.find((a) => a.name === "solar-expert")!.definition.approved_skills.map((s) => s.name)).toEqual(["customer-sheet", "presale-guide"]);
    const saved = await saveGuide(env.PA_DB, "steven", GUIDE, "prepare the pre-sale guide for Acme Cold Storage", "2026-12-06");
    expect(saved.customer_sheet_id).toBe(acmeSheetId);
    expect(await guideRows()).toBe(1);
  });
});

describe("2. Steven asks for the pre-sale guide before a meeting", () => {
  it("the agent reads the sheet and knowledge base, then drafts the guide with assumptions marked and no prices", async () => {
    const fake = scripted([
      { content: [toolUse("g1", "get_guide_inputs", { customer: "Acme Cold Storage" })] },
      { content: [toolUse("r1", "run_skill", { skill: "presale-guide", request: "pre-sale guide for Acme as a web page", guide: GUIDE })] },
      { content: [text("Draft ready: /assistant/customers/1/guide")] },
    ]);
    const events = await agentTurn(fake, "@Solar Expert prepare the pre-sale guide for Acme Cold Storage as a web page, meeting on Tuesday");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "run_skill", ok: true, summary: "pre-sale guide: Acme Cold Storage" }));
    // The inputs the agent read: the sheet (confirmed and unknown), its questions and the knowledge base.
    const inputs = JSON.stringify(fake.calls[1].messages.at(-1));
    expect(inputs).toContain("About $9k a month on electricity");
    expect(inputs).toContain("What hours do the cold rooms run each day?");
    expect(inputs).toContain("Cold storage loads peak on hot afternoons");
    expect(JSON.stringify(fake.calls[0].system)).toContain("Never put a price");

    const g = await steven<GuideView>("GET", `/sheets/${acmeSheetId}/guide`);
    expect(g.format).toBe("web");
    expect(g.url).toBe(`/assistant/customers/${acmeSheetId}/guide`);
    expect(g.guide.benefits.map((b) => b.area)).toEqual(["savings", "backup", "peak-demand", "sustainability"]);
    expect(g.guide.benefits.filter((b) => b.basis === "assumption")).toHaveLength(2);
    expect(g.guide.assumptions.length).toBeGreaterThan(0);
    // What the sheet does not know yet is a question to confirm in the meeting.
    expect(g.guide.questions_to_confirm).toContain("What hours do the cold rooms run each day?");
    expect(JSON.stringify(g.guide)).not.toMatch(/\$\s?\d[\d,]*\s?(?:a|per) year|c\/kwh|payback/i);
    expect((await steven<{ guides: { id: number }[] }>("GET", "/guides")).guides).toHaveLength(1);
    expect((await steven<{ sheets: { id: number; guide_id: number | null }[] }>("GET", "/sheets")).sheets[0].guide_id).toBe(g.id);
  });

  it("asked as Word, the same guide is replaced with format word and downloads as a .docx with the same sections", async () => {
    const fake = scripted([
      { content: [toolUse("r1", "run_skill", { skill: "presale-guide", request: "as Word", guide: { ...GUIDE, format: "word" } })] },
      { content: [text("Done.")] },
    ]);
    await agentTurn(fake, "@Solar Expert redo the Acme Cold Storage pre-sale guide as Word");
    const g = await steven<GuideView>("GET", `/sheets/${acmeSheetId}/guide`);
    expect(g.format).toBe("word");
    expect(await guideRows()).toBe(1);

    const headings = guideOutline(g.guide).map((s) => s.heading);
    expect(headings).toEqual(["Your situation", "Industry scenario", "Proposed solution", "Savings", "Backup", "Peak demand", "Sustainability", "Assumptions", "Questions to confirm", "Sources"]);
    const buf = new Uint8Array(await guideDocx(g.guide));
    expect(String.fromCharCode(buf[0], buf[1])).toBe("PK"); // a .docx is a zip
    expect(buf.byteLength).toBeGreaterThan(2000);
  });

  it("the assistant without an @mention points Steven to @Solar Expert instead of writing a guide", async () => {
    const prompt = agentTopicsPrompt(await loadTalkAgents(env.PA_DB, "steven"));
    expect(prompt).toContain("Pre-sale guides: you never write one yourself");
    expect(prompt).toContain("@Solar Expert prepare the pre-sale guide");
  });

  it("a guide for a customer with no sheet is refused", async () => {
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, customer: "Nobody Pty Ltd" }, "")).rejects.toThrow(/No customer sheet for Nobody/);
  });
});

describe("3. Benefits in the customer's terms", () => {
  it("areas are savings, backup, peak demand, sustainability or other; a guide needs at least one benefit", async () => {
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, benefits: [{ area: "price" as never, point: "Cheap", basis: "memory" }] }, "")).rejects.toThrow(/benefits\[0\]\.area/);
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, benefits: [] }, "")).rejects.toThrow(/benefits/);
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, assumptions: [] }, "")).rejects.toThrow(/list each assumption/);
  });
});

describe("4. No prices, contract terms or committed figures unless Steven supplies them", () => {
  const withBenefit = (point: string, basis: "sheet" | "memory" | "steven" | "assumption" = "memory"): GuideInput => ({
    ...GUIDE,
    benefits: [...GUIDE.benefits!, { area: "savings", point, basis }],
  });

  it("refuses a price, a rate, a payback period and a contract term", async () => {
    for (const [point, kind] of [
      ["Saves about $40,000 a year", "price"],
      ["Solar power at 12 c/kWh", "rate"],
      ["Payback of 4 years", "payback"],
      ["Comes with a 10-year warranty", "contract term"],
      ["Cuts the bill by 35%", "percentage"],
    ]) {
      await expect(saveGuide(env.PA_DB, "steven", withBenefit(point), "prepare the guide")).rejects.toThrow(new RegExp(`contains a ${kind}`));
    }
    expect(findFigures("about $9k a month and a 10 year PPA").map((f) => f.kind)).toEqual(["contract term", "price"]);
  });

  it("accepts the same figure when Steven gave it in his request and the benefit's basis is steven", async () => {
    const req = "@Solar Expert pre-sale guide for Acme Cold Storage; use savings of $40,000 a year";
    await expect(saveGuide(env.PA_DB, "steven", withBenefit("Saves about $40,000 a year", "memory"), req)).rejects.toThrow(/needs basis "steven"/);
    const ok = await saveGuide(env.PA_DB, "steven", withBenefit("Saves about $40,000 a year", "steven"), req, "2026-12-06");
    expect(ok.guide.benefits.at(-1)).toMatchObject({ point: "Saves about $40,000 a year", basis: "steven" });
  });

  it("the situation may repeat the customer's own confirmed bill from the sheet", async () => {
    const ok = await saveGuide(env.PA_DB, "steven", GUIDE, "prepare the guide", "2026-12-06");
    expect(ok.guide.situation).toContain("$9k a month");
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, situation: "A site with a bill of about $20k a month." }, "")).rejects.toThrow(/contains a price/);
  });

  it("refuses personal and account data", async () => {
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, solution: "Call the manager on 0412 345 678" }, "")).rejects.toThrow(/phone number/);
    await expect(saveGuide(env.PA_DB, "steven", { ...GUIDE, solution: "Send it to ceo@acme.example" }, "")).rejects.toThrow(/email address/);
  });
});

describe("5. The guide is never sent", () => {
  it("no agent tool or route creates a draft or email from a guide", async () => {
    expect(await draftRows()).toBe(0);
    const g = await steven<GuideView>("GET", `/sheets/${acmeSheetId}/guide`);
    const res = await exports.default.fetch(`${ORIGIN}/api/pa/guides/${g.id}/draft`, {
      method: "POST",
      headers: { Cookie: `${SESSION_COOKIE}=${await createSession(env, "steven")}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
    const names = [...(await agentClient(solarToken).names()), ...(await agentClient(inboxToken).names())];
    expect(names.filter((n) => /guide/.test(n))).toEqual([]);
    expect(await draftRows()).toBe(0);
  });
});

/* ── Co-review ─────────────────────────────────────────────── */

const review = (conflict: boolean, reason = "", decision_point = "") => ({
  content: [toolUse("v1", "report_review", conflict ? { conflict, reason, decision_point } : { conflict })],
});
const DECISION = "Only pursue C&I sites with electricity bills over $5k a month";

describe("6. A conflicting solar action from another agent is flagged", () => {
  it("pa-inbox creates a solar action against an earlier decision; a flag with the reason is left on it", async () => {
    const fake = scripted([review(true, "The cafe's $600 monthly bill is far below the $5k a month threshold Steven set.", DECISION)]);
    setChatClientFactory(() => fake);
    const inbox = agentClient(inboxToken);
    const created = await inbox.json<{ action: { code: string; id: number; title: string } }>("create_action", {
      title: "Pitch a 10 kW solar system to Bean Cafe",
      summary: "Cafe owner emailed; bill is about $600 a month",
    });
    const flagged = await waitFor(async () => {
      const a = await steven<{ title: string; review_flags?: Flag[] }>("GET", `/actions/${created.action.code}`);
      return a.review_flags?.length ? a : null;
    });
    expect(flagged.title).toBe("Pitch a 10 kW solar system to Bean Cafe"); // the action itself is untouched
    expect(flagged.review_flags![0]).toMatchObject({ decision_point: DECISION, raised_by: "pa-inbox" });
    expect(flagged.review_flags![0].reason).toMatch(/below the \$5k/);
    // The reviewer saw the item and Steven's decisions only (not web research).
    expect(JSON.stringify(fake.calls[0].system)).toContain(DECISION);
    expect(JSON.stringify(fake.calls[0].system)).not.toContain("Cold storage loads peak");
    expect(JSON.stringify(fake.calls[0].messages)).toContain("Bean Cafe");
    // list_actions carries the flag too.
    const list = await steven<{ actions: { code: string; review_flags?: Flag[] }[] }>("GET", "/actions");
    expect(list.actions.find((a) => a.code === created.action.code)!.review_flags).toHaveLength(1);
  });

  it("a conflicting requirement is flagged on the node", async () => {
    const fake = scripted([review(true, "A 30 kW system for a $1k a month site goes against the $5k threshold.", DECISION)]);
    setChatClientFactory(() => fake);
    const steve = client(await tokenFor("steven"));
    const project = await steve.json<{ node: { code: string } }>("create_node", { type: "project", title: "UP Power sales" });
    const req = await agentClient(inboxToken).json<{ node: { code: string } }>("create_node", {
      type: "requirement",
      parent_id: project.node.code,
      title: "Battery offer for a small corner shop",
      summary: "30 kW battery for a shop with a $1k monthly bill",
      status: "proposed",
    });
    const node = await waitFor(async () => {
      const n = await steven<{ review_flags?: Flag[] }>("GET", `/nodes/${req.node.code}`);
      return n.review_flags?.length ? n : null;
    });
    expect(node.review_flags![0].decision_point).toBe(DECISION);
  });
});

describe("7. No flag without a conflict, outside solar, or for Steven's own writes", () => {
  it("a non-solar action makes no model call; a solar action with no conflict makes one call and no flag", async () => {
    const fake = scripted([review(false)]);
    setChatClientFactory(() => fake);
    const before = await flagRows();
    const inbox = agentClient(inboxToken);
    await inbox.json("create_action", { title: "Book the dentist", summary: "Check-up next month" });
    await pause(300);
    expect(fake.calls).toHaveLength(0);

    await inbox.json("create_action", { title: "Send Acme Cold Storage the battery brochure", summary: "Bill is about $9k a month" });
    await waitFor(async () => fake.calls.length === 1);
    await pause(200);
    expect(await flagRows()).toBe(before);
  });

  it("Steven's own solar action through /mcp is not reviewed", async () => {
    const fake = scripted([review(true, "conflict", DECISION)]);
    setChatClientFactory(() => fake);
    const before = await flagRows();
    await client(await tokenFor("steven")).json("create_action", { title: "Pitch a 5 kW solar system to my neighbour's cafe" });
    await pause(300);
    expect(fake.calls).toHaveLength(0);
    expect(await flagRows()).toBe(before);
  });
});

describe("8. The review never blocks or breaks the agent's write", () => {
  it("the reviewer fails; the action is still created and no flag is written", async () => {
    let thrown = false;
    const failing: ChatClient = {
      messages: {
        stream() {
          thrown = true;
          throw new Error("API down");
        },
      },
    };
    setChatClientFactory(() => failing);
    const before = await flagRows();
    const r = await agentClient(inboxToken).call("create_action", { title: "Quote a battery for Delta Dairy", summary: "Solar plus battery enquiry" });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text).action.code).toMatch(/^ACT-\d+$/);
    await waitFor(async () => thrown);
    await pause(100);
    expect(await flagRows()).toBe(before);
  });
});

describe("9. Only Steven dismisses a flag", () => {
  it("dismiss closes the flag and it leaves the action; agents have no tool for it", async () => {
    const open = await steven<{ flags: (Flag & { code: string; target_type: string })[] }>("GET", "/flags");
    const actionFlag = open.flags.find((f) => f.target_type === "action")!;
    expect(actionFlag.code).toMatch(/^ACT-/);
    await steven("POST", `/flags/${actionFlag.id}/dismiss`);
    const a = await steven<{ review_flags?: Flag[] }>("GET", `/actions/${actionFlag.code}`);
    expect(a.review_flags).toBeUndefined();
    await steven("POST", `/flags/${actionFlag.id}/dismiss`, undefined, 404);
    expect((await steven<{ flags: Flag[] }>("GET", "/flags?status=dismissed")).flags.map((f) => f.id)).toContain(actionFlag.id);
    const names = [...(await agentClient(solarToken).names()), ...(await agentClient(inboxToken).names())];
    expect(names.filter((n) => /flag|dismiss|review/.test(n))).toEqual([]);
  });
});
