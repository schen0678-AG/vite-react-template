// FEA-058 (REQ-006 phase 2): the skill approval rule. Agents propose skills
// through /agent-mcp; only Steven (website session) approves, rejects or
// removes; nothing unapproved can run.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { assertSkillApproved, isSkillApproved, sydneyDate } from "../../src/worker/pa/skills";
import { ORIGIN, addUser, agentDefinition, mcpRequest, type ToolResult } from "./helpers";
import solarYaml from "../../pa/agents/solar-expert.yaml?raw";

type Web = <T = Record<string, unknown>>(method: string, path: string, body?: unknown, status?: number) => Promise<T>;

async function web(userId: string, viewAs?: string): Promise<Web> {
  const cookie = `${SESSION_COOKIE}=${await createSession(env, userId)}`;
  return async <T,>(method: string, path: string, body?: unknown, status = 200) => {
    const res = await exports.default.fetch(`${ORIGIN}/api/pa${path}`, {
      method,
      headers: {
        Cookie: cookie,
        ...(viewAs ? { "X-PA-View-As": viewAs } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(status);
    return (await res.json()) as T;
  };
}

function agent(token: string) {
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

const sheet = {
  agent: "solar-expert",
  name: "customer-sheet",
  what_it_does: "Keeps one communication sheet per customer, filled from chat notes",
  inputs: ["chat notes about the customer"],
  outputs: ["a per-customer sheet"],
  boundaries: ["never sends the sheet to the customer"],
  example: "Steven notes a bill size; the sheet's energy use row is updated",
};

interface Skills {
  approved: { name: string; approved_on: string; spec: Record<string, unknown> | null }[];
  proposals: { id: number; name: string; kind: string; missing_note: string | null; what_it_does: string }[];
  rejected: { name: string; rejected_on: string }[];
}
interface Definition {
  approved_skills: { name: string; approved_on: string }[];
  role: string;
}

let steven: Web;
let solarId: number;
let solar: ReturnType<typeof agent>;
const today = sydneyDate();

beforeAll(async () => {
  await addUser("steven", "steven@example.com", "admin");
  await addUser("bob", "bob@example.com");
  steven = await web("steven");
  const res = await steven<{ id: number; token: string }>("POST", "/agents", {
    name: "solar-expert",
    description: "Solar Domain Expert",
    definition_yaml: solarYaml,
  });
  solarId = res.id;
  solar = agent(res.token);
});

const skills = () => steven<Skills>("GET", `/agents/${solarId}/skills`);
const definition = async () => (await steven<{ agent: { definition: Definition } }>("GET", `/agents/${solarId}`)).agent.definition;

describe("Agents propose; nothing unapproved runs", () => {
  it("an agent asked for work outside its list files a proposal and changes nothing else", async () => {
    const mine = await solar.json<{ approved: unknown[] }>("get_my_skills", { agent: "solar-expert" });
    expect(mine.approved).toEqual([]);
    const before = await env.PA_DB.prepare("SELECT count(*) AS n FROM nodes").first<{ n: number }>();
    const filed = await solar.json<{ status: string; skill: string }>("propose_skill", {
      ...sheet,
      missing_note: "Steven asked for a customer sheet for Acme",
    });
    expect(filed).toMatchObject({ status: "proposed", skill: "customer-sheet" });
    const after = await env.PA_DB.prepare("SELECT count(*) AS n FROM nodes").first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    const { proposals, approved } = await skills();
    expect(approved).toEqual([]);
    expect(proposals).toEqual([
      expect.objectContaining({ name: "customer-sheet", kind: "new", missing_note: "Steven asked for a customer sheet for Acme" }),
    ]);
    const { agents } = await steven<{ agents: { name: string; proposals_waiting: number }[] }>("GET", "/agents");
    expect(agents.find((a) => a.name === "solar-expert")!.proposals_waiting).toBe(1);
  });

  it("a waiting proposal cannot run", async () => {
    expect(await isSkillApproved(env.PA_DB, "steven", "solar-expert", "customer-sheet")).toBe(false);
    await expect(assertSkillApproved(env.PA_DB, "steven", "solar-expert", "customer-sheet")).rejects.toThrow(/Missing skill/);
    expect((await definition()).approved_skills).toEqual([]);
    const mine = await solar.json<{ waiting: { name: string }[]; approved: unknown[] }>("get_my_skills", { agent: "solar-expert" });
    expect(mine).toMatchObject({ approved: [], waiting: [{ name: "customer-sheet" }] });
  });

  it("refuses a duplicate, an invalid or a sensitive proposal", async () => {
    expect(await solar.error("propose_skill", sheet)).toMatch(/already waiting/);
    expect(await solar.error("propose_skill", { ...sheet, name: "Bad Name" })).toMatch(/name/);
    expect(await solar.error("propose_skill", { ...sheet, name: "phone-skill", example: "call 0412 345 678" })).toMatch(/phone/);
    expect(await solar.error("propose_skill", { ...sheet, agent: "pa-inbox" })).toMatch(/belongs to solar-expert/);
  });
});

describe("Only Steven decides", () => {
  it("agent tokens get propose and read tools only", async () => {
    const names = await solar.names();
    expect(names).toEqual(expect.arrayContaining(["get_my_skills", "propose_skill"]));
    for (const n of names) expect(n).not.toMatch(/approve|reject|remove_skill|allow/);
  });

  it("view-as can read but not decide; another user's agent is not found", async () => {
    const { proposals } = await skills();
    const viewer = await web("steven", "bob");
    await viewer("POST", `/agents/${solarId}/skills/proposals/${proposals[0].id}/approve`, undefined, 403);
    const bob = await web("bob");
    await bob("GET", `/agents/${solarId}/skills`, undefined, 404);
    await bob("POST", `/agents/${solarId}/skills/proposals/${proposals[0].id}/approve`, undefined, 404);
    expect((await definition()).approved_skills).toEqual([]);
  });

  it("approve puts the skill on the list with the approval date", async () => {
    const { proposals } = await skills();
    await steven("POST", `/agents/${solarId}/skills/proposals/${proposals[0].id}/approve`);
    const def = await definition();
    expect(def.approved_skills).toEqual([{ name: "customer-sheet", approved_on: today }]);
    expect(def.role).toMatch(/solar/);
    const after = await skills();
    expect(after.proposals).toEqual([]);
    expect(after.approved[0].spec).toMatchObject({ what_it_does: sheet.what_it_does });
    expect(await isSkillApproved(env.PA_DB, "steven", "solar-expert", "customer-sheet")).toBe(true);
    const mine = await solar.json<{ approved: unknown[] }>("get_my_skills", { agent: "solar-expert" });
    expect(mine.approved).toEqual([{ name: "customer-sheet", approved_on: today }]);
    // The stored definition keeps its comment header.
    const row = await env.PA_DB.prepare("SELECT definition_yaml FROM agents WHERE id = ?").bind(solarId).first<{ definition_yaml: string }>();
    expect(row!.definition_yaml).toMatch(/^# Solar Domain Expert/);
  });

  it("a change goes through approval again; an edit can't do it", async () => {
    expect(await solar.error("propose_skill", sheet)).toMatch(/already approved/);
    await solar.json("propose_skill", { ...sheet, kind: "change", outputs: ["a per-customer sheet", "a questionnaire"] });
    // Until approved, the old version and date stay.
    await env.PA_DB.prepare("UPDATE agents SET definition_yaml = replace(definition_yaml, ?, '2026-01-01') WHERE id = ?")
      .bind(today, solarId)
      .run();
    expect((await definition()).approved_skills).toEqual([{ name: "customer-sheet", approved_on: "2026-01-01" }]);
    const { proposals, approved } = await skills();
    expect(proposals[0].kind).toBe("change");
    expect(approved[0].spec).toMatchObject({ outputs: ["a per-customer sheet"] });

    const edited = solarYaml.replace("approved_skills: []", 'approved_skills:\n  - name: customer-sheet\n    approved_on: "2026-12-31"');
    const refused = await steven<{ errors: { field: string; reason: string }[] }>("PATCH", `/agents/${solarId}`, { definition_yaml: edited }, 400);
    expect(refused.errors[0]).toMatchObject({ field: "approved_skills", reason: expect.stringMatching(/approval/) });

    await steven("POST", `/agents/${solarId}/skills/proposals/${proposals[0].id}/approve`);
    expect((await definition()).approved_skills).toEqual([{ name: "customer-sheet", approved_on: today }]);
    const now = await skills();
    expect(now.proposals).toEqual([]);
    expect(now.approved[0].spec).toMatchObject({ outputs: ["a per-customer sheet", "a questionnaire"] });
    expect(await solar.error("propose_skill", { ...sheet, name: "never-approved", kind: "change" })).toMatch(/not an approved skill/);
  });

  it("reject deletes the proposal and blocks resubmission until Steven allows it", async () => {
    await solar.json("propose_skill", { ...sheet, name: "market-report" });
    const { proposals } = await skills();
    const id = proposals.find((p) => p.name === "market-report")!.id;
    await steven("POST", `/agents/${solarId}/skills/proposals/${id}/reject`);
    const after = await skills();
    expect(after.proposals).toEqual([]);
    expect(after.rejected).toEqual([{ name: "market-report", rejected_on: today }]);
    const row = await env.PA_DB.prepare("SELECT count(*) AS n FROM skill_proposals WHERE id = ?").bind(id).first<{ n: number }>();
    expect(row!.n).toBe(0);
    expect(await solar.error("propose_skill", { ...sheet, name: "market-report" })).toMatch(/rejected/);
    await steven("DELETE", `/agents/${solarId}/skills/rejections/market-report`);
    await solar.json("propose_skill", { ...sheet, name: "market-report" });
    expect((await skills()).proposals.map((p) => p.name)).toEqual(["market-report"]);
  });

  it("only Steven removes a skill", async () => {
    await steven("DELETE", `/agents/${solarId}/skills/customer-sheet`);
    expect((await definition()).approved_skills).toEqual([]);
    expect(await isSkillApproved(env.PA_DB, "steven", "solar-expert", "customer-sheet")).toBe(false);
    await steven("DELETE", `/agents/${solarId}/skills/customer-sheet`, undefined, 404);
  });

  it("an agent without a valid definition can't have a skill approved", async () => {
    await env.PA_DB.prepare("INSERT INTO agents (user_id, name) VALUES ('steven', 'legacy-skill')").run();
    const legacy = await env.PA_DB.prepare("SELECT id FROM agents WHERE name = 'legacy-skill'").first<{ id: number }>();
    await env.PA_DB.prepare(
      "INSERT INTO skill_proposals (user_id, agent_id, skill_name, proposal_yaml) VALUES ('steven', ?, 'x-skill', 'name: x-skill')",
    )
      .bind(legacy!.id)
      .run();
    const p = await env.PA_DB.prepare("SELECT id FROM skill_proposals WHERE skill_name = 'x-skill'").first<{ id: number }>();
    await steven("POST", `/agents/${legacy!.id}/skills/proposals/${p!.id}/approve`, undefined, 409);
  });

  it("approval works on a definition from the seven-field helper too", async () => {
    const { id, token } = await steven<{ id: number; token: string }>("POST", "/agents", { name: "helper-agent", definition_yaml: agentDefinition() });
    await agent(token).json("propose_skill", { ...sheet, agent: "helper-agent", name: "helper-skill" });
    const { proposals } = await steven<Skills>("GET", `/agents/${id}/skills`);
    await steven("POST", `/agents/${id}/skills/proposals/${proposals[0].id}/approve`);
    const { agent: a } = await steven<{ agent: { definition: Definition } }>("GET", `/agents/${id}`);
    expect(a.definition.approved_skills).toEqual([{ name: "helper-skill", approved_on: today }]);
  });
});
