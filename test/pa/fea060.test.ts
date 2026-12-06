// FEA-060 (REQ-006 phase 4): Skill 1, the customer communication sheet. The
// assistant loop and the agent turn are driven by a scripted fake Claude
// (never the real API).

import type Anthropic from "@anthropic-ai/sdk";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_MODEL, recordUsage, runChat, type ChatClient, type ChatEvent } from "../../src/worker/pa/chat";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { SECTIONS, checkSheet, customerKey, emptySheet, mergeSheet, questionnaire } from "../../src/worker/pa/sheets";
import { agentTopicsPrompt, loadTalkAgents, runAgentTurn, updateCustomerSheetFromChat } from "../../src/worker/pa/talk";
import { ORIGIN, addUser, agentDefinition, mcpRequest, type ToolResult } from "./helpers";
import solarYaml from "../../pa/agents/solar-expert.yaml?raw";

type Block = Anthropic.ContentBlock;

function scripted(responses: { content: Block[] }[]): ChatClient & { calls: Anthropic.MessageStreamParams[] } {
  const calls: Anthropic.MessageStreamParams[] = [];
  return {
    calls,
    messages: {
      stream(params) {
        calls.push(structuredClone(params));
        const r = responses.shift() ?? { content: [{ type: "text", text: "Done.", citations: null } as Block] };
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
    async names() {
      const res = await mcpRequest("tools/list", {}, token, "/agent-mcp");
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    },
  };
}

interface SheetItem {
  topic: string;
  point?: string;
  status: string;
  question?: string;
  from: string;
  date: string;
}
interface SheetView {
  id: number;
  customer: string;
  sheet: { customer: string; sections: Record<string, SheetItem[]>; open_questions: string[] };
  questionnaire: { section: string; label: string; question: string }[];
  questionnaire_text: string;
  confirmed: number;
  unknown: number;
}

let steven: Web;
let solarId: number;
let solarToken: string;
let inboxToken: string;

const sheetRows = async () => (await env.PA_DB.prepare("SELECT COUNT(*) AS n FROM customer_sheets").first<{ n: number }>())!.n;
const draftRows = async () => (await env.PA_DB.prepare("SELECT COUNT(*) AS n FROM drafts").first<{ n: number }>())!.n;
const listSheets = () => steven<{ sheets: { id: number; customer: string; confirmed: number; open_questions: number }[] }>("GET", "/sheets");
async function sheetOf(customer: string): Promise<SheetView> {
  const s = (await listSheets()).sheets.find((x) => customerKey(x.customer) === customerKey(customer));
  expect(s).toBeDefined();
  return steven<SheetView>("GET", `/sheets/${s!.id}`);
}

async function assistant(client: ChatClient, message: string) {
  const events: ChatEvent[] = [];
  await runChat({ db: env.PA_DB, userId: "steven", turns: [{ role: "user", content: message }], client, emit: (e) => void events.push(e) });
  return events;
}

async function agentTurn(client: ChatClient, message: string) {
  const events: ChatEvent[] = [];
  const agent = (await loadTalkAgents(env.PA_DB, "steven")).find((a) => a.name === "solar-expert")!;
  await runAgentTurn({
    db: env.PA_DB,
    userId: "steven",
    agent,
    turns: [{ role: "user", content: message }],
    client,
    model: DEFAULT_MODEL,
    webSearch: false,
    emit: (e) => void events.push(e),
    recordUsage: (model, usage) => recordUsage(env.PA_DB, "steven", model, usage),
    today: "2026-12-06",
  });
  return events;
}

const BILL_AND_ROOF = {
  customer: "Acme Cold Storage",
  items: [
    { section: "energy_use_bill", topic: "monthly bill", point: "About $9k a month on electricity", status: "confirmed" },
    { section: "roof_space", topic: "roof area", point: "Roughly 2,000 m2 of usable roof", status: "confirmed" },
  ],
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
});

describe("1. The skill goes through the approval rule", () => {
  it("before approval every path is refused with Missing skill and nothing is written", async () => {
    await expect(updateCustomerSheetFromChat(env.PA_DB, "steven", BILL_AND_ROOF)).rejects.toThrow(/Missing skill: customer-sheet/);

    const inbox = agentClient(inboxToken);
    const r = await inbox.call("update_customer_sheet", { ...BILL_AND_ROOF, source: "email" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Missing skill/);

    const fake = scripted([
      { content: [toolUse("r1", "run_skill", { skill: "customer-sheet", request: "record Acme", sheet: BILL_AND_ROOF })] },
      { content: [text("customer-sheet is waiting for approval.")] },
    ]);
    const events = await agentTurn(fake, "@Solar Expert Acme Cold Storage pays about $9k a month");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "run_skill", ok: false }));

    // The assistant's prompt does not offer the sheet before approval.
    expect(agentTopicsPrompt(await loadTalkAgents(env.PA_DB, "steven"))).not.toContain("update_customer_sheet");
    expect(await sheetRows()).toBe(0);
  });

  it("Steven approves the proposal; the agent's list then carries customer-sheet", async () => {
    const solar = agentClient(solarToken);
    const filed = await solar.call("propose_skill", {
      agent: "solar-expert",
      name: "customer-sheet",
      what_it_does: "Keeps one communication sheet per customer",
      inputs: ["chat notes", "emails", "call summaries"],
      outputs: ["a per-customer sheet and questionnaire"],
      boundaries: ["never sends the sheet"],
      example: "A bill noted in chat updates the energy use item",
    });
    expect(filed.isError).toBeFalsy();
    const { proposal_id } = JSON.parse(filed.content[0].text) as { proposal_id: number };
    await steven("POST", `/agents/${solarId}/skills/proposals/${proposal_id}/approve`);
    const agents = await loadTalkAgents(env.PA_DB, "steven");
    expect(agents.find((a) => a.name === "solar-expert")!.definition.approved_skills.map((s) => s.name)).toContain("customer-sheet");
    expect(agentTopicsPrompt(agents)).toContain("update_customer_sheet");
  });
});

describe("2. A chat note updates the sheet silently", () => {
  it("Steven notes a customer's bill and roof size; the sheet is updated and nothing is sent to Steven", async () => {
    const fake = scripted([
      { content: [toolUse("u1", "update_customer_sheet", BILL_AND_ROOF)] },
      { content: [text("Got it.")] },
    ]);
    const events = await assistant(fake, "Acme Cold Storage: bill about $9k a month, roof roughly 2,000 m2.");
    expect((fake.calls[0].tools ?? []).map((t) => t.name)).toContain("update_customer_sheet");
    expect(JSON.stringify(fake.calls[0].system)).toContain("Do not mention the sheet");
    expect(events.some((e) => e.type === "speaker")).toBe(false); // no agent speaks
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "update_customer_sheet", ok: true }));
    expect(fake.calls.length).toBe(2); // the assistant's own loop, no extra agent call

    const s = await sheetOf("Acme Cold Storage");
    expect(s.sheet.sections.energy_use_bill[0]).toMatchObject({ topic: "monthly bill", status: "confirmed", point: "About $9k a month on electricity" });
    expect(s.sheet.sections.roof_space[0]).toMatchObject({ topic: "roof area", status: "confirmed" });
    expect(s.sheet.sections.roof_space[0].from).toMatch(/^Steven in the Talk, \d{4}-\d{2}-\d{2}$/);
    expect(await draftRows()).toBe(0);
  });

  it("the same customer under its legal name merges into one sheet; a newer fact replaces the older one", async () => {
    await updateCustomerSheetFromChat(env.PA_DB, "steven", {
      customer: "Acme Cold Storage Pty Ltd",
      items: [{ section: "energy_use_bill", topic: "Monthly Bill", point: "About $11k a month in summer", status: "confirmed" }],
    });
    expect((await listSheets()).sheets.length).toBe(1);
    const s = await sheetOf("Acme Cold Storage");
    expect(s.sheet.sections.energy_use_bill).toHaveLength(1);
    expect(s.sheet.sections.energy_use_bill[0].point).toBe("About $11k a month in summer");
  });
});

describe("3. Each item is confirmed or unknown; the sheet has every part", () => {
  it("a sheet holds the eight sections plus open questions", async () => {
    const s = await sheetOf("Acme Cold Storage");
    expect(Object.keys(s.sheet.sections).sort()).toEqual([...SECTIONS].sort());
    expect(Array.isArray(s.sheet.open_questions)).toBe(true);
  });

  it("rejects any other status, an unknown section and a confirmed item without its point", () => {
    const bad = emptySheet("X Co");
    bad.sections.goals.push({ topic: "goal", point: "cut bills", status: "maybe" as never, from: "t", date: "2026-12-06" });
    expect(checkSheet(bad).some((e) => e.field.startsWith("sections.goals[0].status"))).toBe(true);
    expect(() => mergeSheet(emptySheet("X Co"), { customer: "X Co", items: [{ section: "budget" as never, topic: "t", status: "unknown" }] }, "t", "2026-12-06")).toThrow(/unknown section/);
    const noPoint = emptySheet("X Co");
    noPoint.sections.stage.push({ topic: "stage", status: "confirmed", from: "t", date: "2026-12-06" });
    expect(checkSheet(noPoint).map((e) => e.reason)).toContain("a confirmed item needs its point");
  });
});

describe("4. Unknown items become the customer's open questions", () => {
  it("Steven opens a sheet with unknown items and sees them listed as open questions", async () => {
    await updateCustomerSheetFromChat(env.PA_DB, "steven", {
      customer: "Acme Cold Storage",
      items: [
        { section: "operating_hours", topic: "operating hours", status: "unknown", question: "What hours does the site run each day?" },
        { section: "decision_makers", topic: "sign-off", status: "unknown" },
      ],
      open_questions: ["Do you plan to expand the cold rooms in the next two years?"],
    });
    const s = await sheetOf("Acme Cold Storage");
    const qs = s.questionnaire.map((q) => q.question);
    expect(qs).toContain("What hours does the site run each day?");
    expect(qs).toContain("Could you tell us about your sign-off?");
    expect(qs).toContain("Do you plan to expand the cold rooms in the next two years?");
    expect(s.questionnaire_text).toMatch(/Operating hours\n1\. What hours/);
    // Confirmed items are not asked again.
    expect(qs.join(" ")).not.toMatch(/monthly bill|roof area/i);
    expect(questionnaire(s.sheet as never)).toHaveLength(3);
  });
});

describe("5. Steven reviews, edits and sends; the agent never sends", () => {
  it("Steven's edit is kept and marked; an agent never turns it back to unknown", async () => {
    const s = await sheetOf("Acme Cold Storage");
    const edited = structuredClone(s.sheet);
    edited.sections.operating_hours = [{ topic: "operating hours", point: "24/7 cold storage", status: "confirmed", from: "", date: "" }];
    const saved = await steven<SheetView>("PUT", `/sheets/${s.id}`, { sheet: edited });
    expect(saved.sheet.sections.operating_hours[0]).toMatchObject({ status: "confirmed", from: "Steven (edited)" });
    // Unchanged items keep their source.
    expect(saved.sheet.sections.roof_space[0].from).toMatch(/^Steven in the Talk/);

    await updateCustomerSheetFromChat(env.PA_DB, "steven", {
      customer: "Acme Cold Storage",
      items: [{ section: "operating_hours", topic: "operating hours", status: "unknown", question: "What hours?" }],
    });
    const after = await sheetOf("Acme Cold Storage");
    expect(after.sheet.sections.operating_hours[0]).toMatchObject({ status: "confirmed", point: "24/7 cold storage", from: "Steven (edited)" });
  });

  it("the questionnaire becomes an Outbox draft only when Steven asks; no agent path creates one", async () => {
    expect(await draftRows()).toBe(0);
    const s = await sheetOf("Acme Cold Storage");
    const res = await steven<{ draft: { status: string; body: string; to: string } }>("POST", `/sheets/${s.id}/draft`, { to: "ops@acme.example" });
    expect(res.draft.status).toBe("ready");
    expect(res.draft.body).toContain("Could you tell us about your sign-off?");
    expect(await draftRows()).toBe(1);
  });

  it("a bad edit is refused and the sheet is unchanged", async () => {
    const s = await sheetOf("Acme Cold Storage");
    const bad = structuredClone(s.sheet);
    bad.sections.stage = [{ topic: "stage", status: "won" as never, from: "", date: "" }];
    await steven("PUT", `/sheets/${s.id}`, { sheet: bad }, 400);
    expect((await sheetOf("Acme Cold Storage")).sheet.sections.stage).toEqual([]);
  });
});

describe("6. Distilled points only, no personal or account data", () => {
  it("refuses a phone number, an account number and an email address; nothing is stored", async () => {
    const before = JSON.stringify((await sheetOf("Acme Cold Storage")).sheet);
    await expect(
      updateCustomerSheetFromChat(env.PA_DB, "steven", {
        customer: "Acme Cold Storage",
        items: [{ section: "decision_makers", topic: "facilities manager", point: "Call on 0412 345 678", status: "confirmed" }],
      }),
    ).rejects.toThrow(/phone number/);
    await expect(
      updateCustomerSheetFromChat(env.PA_DB, "steven", {
        customer: "Acme Cold Storage",
        items: [{ section: "energy_use_bill", topic: "account", point: "Account number 123456789012", status: "confirmed" }],
      }),
    ).rejects.toThrow(/account number/i);
    await expect(
      updateCustomerSheetFromChat(env.PA_DB, "steven", {
        customer: "Acme Cold Storage",
        items: [{ section: "decision_makers", topic: "CFO", point: "CFO jane@acme.example signs off", status: "confirmed" }],
      }),
    ).rejects.toThrow(/email address/);
    expect(JSON.stringify((await sheetOf("Acme Cold Storage")).sheet)).toBe(before);
  });
});

describe("7. Emails and call summaries reach the sheet; the @mention path too", () => {
  it("pa-inbox records a customer email through /agent-mcp", async () => {
    const inbox = agentClient(inboxToken);
    expect(await inbox.names()).toContain("update_customer_sheet");
    const r = await inbox.call("update_customer_sheet", {
      customer: "Beta Foods",
      source: "email",
      items: [
        { section: "site_industry", topic: "industry", point: "Food processing plant in western Sydney", status: "confirmed" },
        { section: "goals", topic: "main goal", point: "Wants to cut peak demand charges", status: "confirmed" },
      ],
    });
    expect(r.isError).toBeFalsy();
    const s = await sheetOf("Beta Foods");
    expect(s.sheet.sections.site_industry[0].from).toMatch(/^email, \d{4}-\d{2}-\d{2}$/);
    // The /mcp tool set never gains it (tool-defs.test.ts guards the hash).
  });

  it("a call summary given to @Solar Expert is recorded with run_skill", async () => {
    const fake = scripted([
      {
        content: [
          toolUse("r1", "run_skill", {
            skill: "customer-sheet",
            request: "record the call",
            sheet: {
              customer: "Beta Foods",
              items: [{ section: "stage", topic: "deal stage", point: "Asked for a site visit in January", status: "confirmed" }],
            },
          }),
        ],
      },
      { content: [text("Recorded on the Beta Foods sheet.")] },
    ]);
    const events = await agentTurn(fake, "@Solar Expert call summary: Beta Foods asked for a site visit in January");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "run_skill", ok: true, summary: "customer sheet: Beta Foods" }));
    const s = await sheetOf("Beta Foods");
    expect(s.sheet.sections.stage[0]).toMatchObject({ point: "Asked for a site visit in January", from: "Steven in the Talk, 2026-12-06" });
    expect(await draftRows()).toBe(1); // still only Steven's own draft
  });
});
