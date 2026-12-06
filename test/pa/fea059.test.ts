// FEA-059 (REQ-006 phase 3): @mention in the Talk and the agent knowledge
// base. The agent turn and the assistant loop are driven by a scripted fake
// Claude (never the real API).

import type Anthropic from "@anthropic-ai/sdk";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { costOf, DEFAULT_MODEL, recordUsage, runChat, setChatClientFactory, type ChatClient, type ChatEvent } from "../../src/worker/pa/chat";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import {
  MAX_MEMORY_POINTS,
  WEB_SEARCH_MICRO_USD,
  appendMemory,
  findMention,
  loadTalkAgents,
  runAgentTurn,
  type TalkAgent,
} from "../../src/worker/pa/talk";
import { ORIGIN, addUser, agentDefinition } from "./helpers";
import solarYaml from "../../pa/agents/solar-expert.yaml?raw";

type Block = Anthropic.ContentBlock;

/** A fake Claude that replays scripted responses in order. */
function scripted(responses: { content: Block[]; stop?: string; searches?: number }[]): ChatClient & { calls: Anthropic.MessageStreamParams[] } {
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
              stop_reason: r.stop ?? (r.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
              stop_sequence: null,
              usage: {
                input_tokens: 1000,
                output_tokens: 100,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                server_tool_use: { web_search_requests: r.searches ?? 0, web_fetch_requests: 0 },
              },
            } as unknown as Anthropic.Message;
          },
        };
      },
    },
  };
}

const text = (t: string, citations: unknown[] | null = null) => ({ type: "text", text: t, citations }) as unknown as Block;
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input }) as unknown as Block;

const REBATE_URL = "https://www.dcceew.gov.au/energy/programs/cheaper-home-batteries";
const STC_URL = "https://cer.gov.au/schemes/renewable-energy-target/small-scale-renewable-energy-scheme";

let solarId: number;
let cookie: string;

async function solar(): Promise<TalkAgent> {
  return (await loadTalkAgents(env.PA_DB, "steven")).find((a) => a.name === "solar-expert")!;
}

async function kb(): Promise<{ point: string; from?: string; link?: string }[]> {
  return (await solar()).points;
}

async function agentTurn(client: ChatClient, message: string, opts: { webSearch?: boolean; agent?: TalkAgent } = {}) {
  const events: ChatEvent[] = [];
  await runAgentTurn({
    db: env.PA_DB,
    userId: "steven",
    agent: opts.agent ?? (await solar()),
    turns: [{ role: "user", content: message }],
    client,
    model: DEFAULT_MODEL,
    webSearch: opts.webSearch ?? true,
    emit: (e) => void events.push(e),
    recordUsage: (model, usage) => recordUsage(env.PA_DB, "steven", model, usage),
    today: "2026-12-06",
  });
  return events;
}

const replyText = (events: ChatEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("");

beforeAll(async () => {
  await addUser("steven", "steven@example.com", "admin");
  cookie = `${SESSION_COOKIE}=${await createSession(env, "steven")}`;
  const res = await exports.default.fetch(`${ORIGIN}/api/pa/agents`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "solar-expert", description: "Solar Domain Expert", definition_yaml: solarYaml }),
  });
  expect(res.status).toBe(200);
  solarId = ((await res.json()) as { id: number }).id;
  await exports.default.fetch(`${ORIGIN}/api/pa/agents`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "test-off", description: "Sleepy Agent", definition_yaml: agentDefinition() }),
  });
  await env.PA_DB.prepare("UPDATE agents SET enabled = 0 WHERE name = 'test-off'").run();
});

describe("@mention parsing", () => {
  it("matches the agent by name with spaces, by description, or by name; ignores case", async () => {
    const agents = await loadTalkAgents(env.PA_DB, "steven");
    expect(findMention("@Solar Expert research the commercial battery rebate", agents)?.name).toBe("solar-expert");
    expect(findMention("hey @solar domain expert, what do you know?", agents)?.name).toBe("solar-expert");
    expect(findMention("ask @solar-expert", agents)?.name).toBe("solar-expert");
  });

  it("is not a mention inside an email address, a longer word or without @", async () => {
    const agents = await loadTalkAgents(env.PA_DB, "steven");
    expect(findMention("mail solar expert at me@solar-expert.com", agents)).toBeNull();
    expect(findMention("@Solar Experts are great", agents)).toBeNull();
    expect(findMention("Solar Expert, research the rebate", agents)).toBeNull();
    expect(findMention("@Ann suggested two options", agents)).toBeNull();
  });
});

describe("Rebate research use case", () => {
  it("answers in the Talk with sources and adds points with source links to its knowledge base", async () => {
    const fake = scripted([
      {
        searches: 2,
        content: [
          { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "commercial battery rebate Australia" } } as unknown as Block,
          text("The Cheaper Home Batteries Program gives a discount of about $370 per usable kWh for batteries from 5 to 100 kWh. ", [
            { type: "web_search_result_location", url: REBATE_URL, title: "Cheaper Home Batteries Program", cited_text: "…", encrypted_index: "x" },
          ]),
          text("It is claimed by the installer as STCs, so the customer sees it as a lower price.", [
            { type: "web_search_result_location", url: STC_URL, title: "Small-scale Renewable Energy Scheme", cited_text: "…", encrypted_index: "y" },
          ]),
          toolUse("m1", "remember", {
            points: [
              { point: "Cheaper Home Batteries Program: discount for batteries 5 to 100 kWh usable, applied as STCs.", from: "web research", link: REBATE_URL },
              { point: "The installer claims the rebate as STCs; the customer sees a lower price.", from: "web research", link: STC_URL },
            ],
          }),
        ],
      },
      { content: [] },
    ]);
    const before = (await kb()).length;
    const events = await agentTurn(fake, "@Solar Expert research how the government rebate for commercial batteries works");

    expect(events[0]).toEqual({ type: "speaker", agent: { name: "solar-expert", label: "Solar Domain Expert" } });
    const reply = replyText(events);
    expect(reply).toContain("Cheaper Home Batteries Program");
    expect(reply).toContain(`Sources:`);
    expect(reply).toContain(REBATE_URL);
    expect(reply).toContain(STC_URL);
    expect(events).toContainEqual({ type: "memory", agent: { name: "solar-expert", label: "Solar Domain Expert" }, added: 2, total: before + 2 });
    expect(events.at(-1)).toEqual({ type: "done" });

    const points = await kb();
    expect(points.length).toBe(before + 2);
    expect(points.slice(-2).every((p) => p.link?.startsWith("https://"))).toBe(true);

    // The turn offered web search and only the agent's own tools — no PA write tools.
    const names = (fake.calls[0].tools ?? []).map((t) => t.name);
    expect(names.sort()).toEqual(["list_my_skills", "propose_skill", "remember", "run_skill", "web_search"]);
    // Its system prompt is built from the seven fields.
    const system = JSON.stringify(fake.calls[0].system);
    expect(system).toContain("Owns solar, battery storage");
    expect(system).toContain("Never contacts customers");
  });

  it("a later turn sees the knowledge base in its prompt", async () => {
    const fake = scripted([{ content: [text("From my notes: the discount applies as STCs.")] }]);
    await agentTurn(fake, "@Solar Expert remind me how the rebate is claimed");
    expect(JSON.stringify(fake.calls[0].system)).toContain(REBATE_URL);
  });

  it("refuses a research point without its source link, and stores nothing", async () => {
    const before = (await kb()).length;
    const fake = scripted([
      { content: [toolUse("m1", "remember", { points: [{ point: "Rebates are generous.", from: "web research" }] })] },
      { content: [text("ok")] },
    ]);
    const events = await agentTurn(fake, "@Solar Expert note it");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "remember", ok: false }));
    expect((await kb()).length).toBe(before);
  });

  it("refuses personal data in a point", async () => {
    await expect(
      appendMemory(env.PA_DB, "steven", solarId, [{ point: "Customer mobile 0412 345 678", from: "Steven in the Talk" }]),
    ).rejects.toThrow(/phone number/);
  });

  it("counts web searches in the usage cost", () => {
    const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 3 } };
    expect(costOf(DEFAULT_MODEL, usage as unknown as Anthropic.Usage)).toBe(3 * WEB_SEARCH_MICRO_USD);
  });
});

describe("Approved skills only", () => {
  it("an output format without an approved skill does nothing and files a proposal", async () => {
    const before = (await kb()).length;
    const fake = scripted([
      { content: [toolUse("r1", "run_skill", { skill: "customer-sheet", request: "make a sheet for Acme" })] },
      {
        content: [
          toolUse("p1", "propose_skill", {
            name: "customer-sheet",
            what_it_does: "Keeps one communication sheet per customer",
            inputs: ["chat notes"],
            outputs: ["a customer sheet"],
            boundaries: ["never sends the sheet"],
            example: "Acme: bill, roof, hours",
            missing_note: "Steven asked for a customer sheet in the Talk",
          }),
        ],
      },
      { content: [text("I can't make customer sheets yet; the skill is waiting for Steven's approval.")] },
    ]);
    const events = await agentTurn(fake, "@Solar Expert make a customer sheet for Acme");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "run_skill", ok: false, summary: expect.stringMatching(/Missing skill/) }));
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "propose_skill", ok: true }));
    const waiting = await env.PA_DB.prepare("SELECT skill_name, status FROM skill_proposals WHERE agent_id = ?").bind(solarId).all();
    expect(waiting.results).toContainEqual({ skill_name: "customer-sheet", status: "proposed" });
    expect((await kb()).length).toBe(before);
  });

  it("a switched-off agent does not run", async () => {
    const off = (await loadTalkAgents(env.PA_DB, "steven")).find((a) => a.name === "test-off")!;
    const fake = scripted([]);
    const events = await agentTurn(fake, "@Sleepy Agent hello", { agent: off });
    expect(fake.calls.length).toBe(0);
    expect(replyText(events)).toMatch(/switched off/);
  });
});

describe("Web search off", () => {
  it("still answers without the search tool and says so", async () => {
    const fake = scripted([{ content: [text("Live web search is off, so this is from my notes.")] }]);
    const events = await agentTurn(fake, "@Solar Expert research the rebate", { webSearch: false });
    expect((fake.calls[0].tools ?? []).map((t) => t.name)).not.toContain("web_search");
    expect(JSON.stringify(fake.calls[0].system)).toContain("Live web search is OFF");
    expect(replyText(events)).toMatch(/web search is off/i);
  });
});

describe("Quiet otherwise", () => {
  async function assistant(client: ChatClient, message: string) {
    const events: ChatEvent[] = [];
    await runChat({ db: env.PA_DB, userId: "steven", turns: [{ role: "user", content: message }], client, emit: (e) => void events.push(e) });
    return events;
  }

  it("a message with no @mention and no solar topic: no agent speaks and nothing is stored", async () => {
    const before = (await kb()).length;
    const fake = scripted([{ content: [text("Noted.")] }]);
    const events = await assistant(fake, "Remind me to book the dentist on Friday");
    expect(events.some((e) => e.type === "speaker" || e.type === "memory")).toBe(false);
    expect((await kb()).length).toBe(before);
    // The assistant knows the agents' topics and has the chat-only note tool.
    expect(JSON.stringify(fake.calls[0].system)).toContain("solar-expert (Solar Domain Expert)");
    expect((fake.calls[0].tools ?? []).map((t) => t.name)).toContain("note_for_agent");
  });

  it("a solar fact with no @mention is noted silently in the same call; the agent posts nothing", async () => {
    const before = (await kb()).length;
    const fake = scripted([
      { content: [toolUse("n1", "note_for_agent", { agent: "solar-expert", points: [{ point: "Steven targets C&I sites with bills over $100k a year." }] })] },
      { content: [text("Got it.")] },
    ]);
    const events = await assistant(fake, "For solar we only chase C&I sites with power bills over $100k a year.");
    expect(events.some((e) => e.type === "speaker")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "note_for_agent", ok: true }));
    const points = await kb();
    expect(points.length).toBe(before + 1);
    expect(points.at(-1)!.from).toMatch(/^Steven in the Talk, \d{4}-\d{2}-\d{2}$/);
    expect(fake.calls.length).toBe(2); // the assistant's own loop, no extra agent call
  });

  it("POST /chat routes an @mention to the agent and other messages to the assistant", async () => {
    const fake = scripted([{ content: [text("Agent here.")] }, { content: [text("Assistant here.")] }]);
    setChatClientFactory(() => fake);
    const post = (content: string) =>
      exports.default.fetch(`${ORIGIN}/api/pa/chat`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content }] }),
      });
    const first = await post("@Solar Expert hi");
    if (first.status === 503) return; // ANTHROPIC_API_KEY not set in this environment
    expect(await first.text()).toContain('"type":"speaker"');
    const second = await post("hi");
    expect(await second.text()).not.toContain('"type":"speaker"');
    expect(JSON.stringify(fake.calls[0].system)).toContain("You are Solar Domain Expert");
    expect(JSON.stringify(fake.calls[1].system)).toContain("Agentlytics chat assistant");
  });
});

describe("Knowledge base limits", () => {
  it("skips duplicates and keeps the newest points under the cap", async () => {
    const dup = await appendMemory(env.PA_DB, "steven", solarId, [{ point: (await kb())[0].point, from: "web research", link: REBATE_URL }]);
    expect(dup.added).toBe(0);
    for (let i = 0; i < MAX_MEMORY_POINTS / 10 + 1; i++) {
      await appendMemory(
        env.PA_DB,
        "steven",
        solarId,
        Array.from({ length: 10 }, (_, j) => ({ point: `Filler point ${i}-${j}`, from: "test" })),
      );
    }
    const points = await kb();
    expect(points.length).toBe(MAX_MEMORY_POINTS);
    expect(points.at(-1)!.point).toBe(`Filler point ${MAX_MEMORY_POINTS / 10}-9`);
  });
});
