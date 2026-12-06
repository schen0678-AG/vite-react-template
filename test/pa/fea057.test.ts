// FEA-057 (REQ-006 phase 1): the seven-field agent template and the Solar
// Domain Expert. Definitions are validated against schemas/agent.schema.json;
// every agent gets an empty domain memory row when it is created.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { AGENT_FIELDS, parseAgentDefinition } from "../../src/worker/pa/agents";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser, agentDefinition } from "./helpers";
import solarYaml from "../../pa/agents/solar-expert.yaml?raw";
import inboxYaml from "../../pa/agents/pa-inbox.yaml?raw";
import drafterYaml from "../../pa/agents/email-drafter.yaml?raw";
import tidierYaml from "../../pa/agents/req-tidier.yaml?raw";

type Errors = { error: string; errors: { field: string; reason: string }[] };
interface AgentView {
  id: number;
  name: string;
  definition: Record<string, unknown> | null;
  memory: { points: unknown[] } | null;
}

let web: <T = Record<string, unknown>>(method: string, path: string, body?: unknown, status?: number) => Promise<T>;

beforeAll(async () => {
  await addUser("steven", "steven@example.com", "admin");
  const cookie = `${SESSION_COOKIE}=${await createSession(env, "steven")}`;
  web = async <T,>(method: string, path: string, body?: unknown, status = 200) => {
    const res = await exports.default.fetch(`${ORIGIN}/api/pa${path}`, {
      method,
      headers: { Cookie: cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    expect(res.status).toBe(status);
    return (await res.json()) as T;
  };
});

const count = async (name: string) =>
  (await env.PA_DB.prepare("SELECT count(*) AS n FROM agents WHERE user_id = 'steven' AND name = ?").bind(name).first<{ n: number }>())!.n;

describe("Agent template", () => {
  it("rejects a definition with a field outside the seven, and writes nothing", async () => {
    const res = await web<Errors>("POST", "/agents", { name: "extra-field", definition_yaml: `${agentDefinition()}tools: [Bash]\n` }, 400);
    expect(res.errors).toContainEqual({ field: "tools", reason: "not one of the seven template fields" });
    expect(await count("extra-field")).toBe(0);
  });

  it("rejects a definition with a missing or empty field", async () => {
    const missing = await web<Errors>("POST", "/agents", { name: "no-role", definition_yaml: agentDefinition().replace(/^role:.*\n/, "") }, 400);
    expect(missing.errors).toContainEqual({ field: "role", reason: "required field missing" });
    const empty = await web<Errors>("POST", "/agents", { name: "no-triggers", definition_yaml: agentDefinition().replace(/triggers:.*\n/, "triggers: []\n") }, 400);
    expect(empty.errors.map((e) => e.field)).toContain("triggers");
    expect(await count("no-role")).toBe(0);
  });

  it("requires a definition for every new agent", async () => {
    const res = await web<Errors>("POST", "/agents", { name: "bare-agent" }, 400);
    expect(res.errors.map((e) => e.field)).toContain("definition_yaml");
  });

  it("names exactly the seven fields", () => {
    expect([...AGENT_FIELDS]).toEqual(["role", "triggers", "memory", "inputs", "outputs", "boundaries", "approved_skills"]);
  });

  it("refuses an edit that adds a field or changes the approved skills; other edits pass", async () => {
    const { id } = await web<{ id: number }>("POST", "/agents", { name: "edit-me", definition_yaml: agentDefinition() });
    const extra = await web<Errors>("PATCH", `/agents/${id}`, { definition_yaml: `${agentDefinition()}schedule: daily\n` }, 400);
    expect(extra.errors).toContainEqual({ field: "schedule", reason: "not one of the seven template fields" });
    const skill = await web<Errors>(
      "PATCH",
      `/agents/${id}`,
      { definition_yaml: agentDefinition("Test agent", [{ name: "anything", approved_on: "2026-12-06" }]) },
      400,
    );
    expect(skill.errors[0].field).toBe("approved_skills");
    await web("PATCH", `/agents/${id}`, { definition_yaml: agentDefinition("A sharper role") });
    const { agent } = await web<{ agent: AgentView }>("GET", `/agents/${id}`);
    expect(agent.definition!.role).toBe("A sharper role");
    expect(agent.definition!.approved_skills).toEqual([]);
  });

  it("an agent without a definition gets one (and its memory) by edit", async () => {
    await env.PA_DB.prepare("INSERT INTO agents (user_id, name) VALUES ('steven', 'legacy-agent')").run();
    const { agents } = await web<{ agents: { id: number; name: string; has_definition: boolean }[] }>("GET", "/agents");
    const legacy = agents.find((a) => a.name === "legacy-agent")!;
    expect(legacy.has_definition).toBe(false);
    await web("PATCH", `/agents/${legacy.id}`, { definition_yaml: agentDefinition() });
    const { agent } = await web<{ agent: AgentView }>("GET", `/agents/${legacy.id}`);
    expect(agent.definition).not.toBeNull();
    expect(agent.memory).toEqual({ points: [] });
  });

  it("the repo's definition files are all valid; the three container agents keep their skill approved", () => {
    for (const yaml of [solarYaml, inboxYaml, drafterYaml, tidierYaml]) expect(parseAgentDefinition(yaml).ok).toBe(true);
    const skill = (yaml: string) => {
      const r = parseAgentDefinition(yaml);
      return r.ok ? r.data.approved_skills.map((s) => s.name) : null;
    };
    expect(skill(inboxYaml)).toEqual(["inbox-triage"]);
    expect(skill(drafterYaml)).toEqual(["email-writing"]);
    expect(skill(tidierYaml)).toEqual(["req-tidy"]);
  });
});

describe("Solar Domain Expert", () => {
  let id: number;

  beforeAll(async () => {
    ({ id } = await web<{ id: number }>("POST", "/agents", { name: "solar-expert", description: "Solar Domain Expert", definition_yaml: solarYaml }));
  });

  it("has all seven fields filled, its domain memory and an empty approved-skill list", async () => {
    const { agent } = await web<{ agent: AgentView }>("GET", `/agents/${id}`);
    const def = agent.definition!;
    expect(Object.keys(def).sort()).toEqual([...AGENT_FIELDS].sort());
    expect(typeof def.role === "string" && def.role.length > 0).toBe(true);
    for (const f of ["triggers", "memory", "inputs", "outputs", "boundaries"]) {
      expect((def[f] as string[]).length).toBeGreaterThan(0);
    }
    expect(def.approved_skills).toEqual([]);
    expect(agent.memory).toEqual({ points: [] });
    const row = await env.PA_DB.prepare("SELECT points_yaml FROM agent_memory WHERE agent_id = ?").bind(id).first<{ points_yaml: string }>();
    expect(row!.points_yaml).toBe("points: []");
  });

  it("shows in the agent list as defined, with memory", async () => {
    const { agents } = await web<{ agents: Record<string, unknown>[] }>("GET", "/agents");
    expect(agents.find((a) => a.name === "solar-expert")).toMatchObject({ has_definition: true, has_memory: true, memory_points: 0 });
  });

  it("cannot gain a skill by edit", async () => {
    const withSkill = solarYaml.replace("approved_skills: []", 'approved_skills:\n  - name: customer-sheet\n    approved_on: "2026-12-06"');
    await web("PATCH", `/agents/${id}`, { definition_yaml: withSkill }, 400);
  });
});
