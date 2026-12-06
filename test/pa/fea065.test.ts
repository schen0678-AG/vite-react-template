// FEA-065 (REQ-022): Execution Pipeline page and orchestrator hand-off.
// GET /api/pa/pipeline groups works work / personal / nowhere -> project ->
// works with label, summary, ordered items, plan state, ready flag and the
// feature-orchestrator command; list_pipeline_works serves the same over MCP.
// Everything is read-only: no YAML in the payloads, nodes never change.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createPipelineWork, planState } from "../../src/worker/pa/pipeline";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { createNode } from "../../src/worker/pa/writes";
import { ORIGIN, addUser, client, tokenFor } from "./helpers";

const USER = "pipeline-viewer";
const OTHER = "pipeline-viewer-other";
const db = () => env.PA_DB;

const plan = (r: string) => `links:\n  - "Plan: https://claude.ai/artifact/x (phase-planner, 2026-12-06, ${r})"\n`;

async function node(type: "project" | "requirement" | "feature", title: string, parent?: string, yaml = "", user = USER) {
  const res = await createNode(db(), user, { type, title, ...(parent ? { parent_id: parent } : {}), ...(yaml ? { detail_yaml: yaml } : {}) });
  return res.node!.code as string;
}

async function snapshot() {
  return (await db().prepare("SELECT * FROM nodes ORDER BY id").all()).results;
}

interface Work {
  id: number;
  project: { code: string; title: string };
  group: string;
  title: string;
  summary: string;
  label: string;
  items: { code: string; title: string; status: string; plan: string }[];
  ready: boolean;
  run_command: string;
}
interface Overview {
  groups: { group: string; projects: { code: string; title: string; works: Work[] }[] }[];
}

async function rest(userId = USER): Promise<{ status: number; text: string }> {
  const cookie = `${SESSION_COOKIE}=${await createSession(env, userId)}`;
  const res = await exports.default.fetch(`${ORIGIN}/api/pa/pipeline`, { headers: { Cookie: cookie } });
  return { status: res.status, text: await res.text() };
}

let workProj: string, personalProj: string, untagged: string;
let wf1: string, wf2: string, wf3: string, pf1: string, pf2: string, uf1: string;
let steven: ReturnType<typeof client>;

beforeAll(async () => {
  await addUser(USER, "pipeline-viewer@test.local");
  await addUser(OTHER, "pipeline-viewer-other@test.local");
  workProj = await node("project", "Work project", undefined, "tags: [work]\n");
  personalProj = await node("project", "Personal project", undefined, "tags: [personal]\n");
  untagged = await node("project", "Untagged project");
  const wr = await node("requirement", "Work req", workProj);
  wf1 = await node("feature", "Work one", wr, plan("Ready"));
  wf2 = await node("feature", "Work two", wr, plan("Ready"));
  wf3 = await node("feature", "Work bug", wr, plan("Draft"));
  const pr = await node("requirement", "Personal req", personalProj);
  pf1 = await node("feature", "Personal one", pr, plan("Ready"));
  pf2 = await node("feature", "Personal two", pr);
  const ur = await node("requirement", "Untagged req", untagged);
  uf1 = await node("feature", "Untagged one", ur);

  await createPipelineWork(db(), USER, { project: workProj, title: "Big piece", summary: "Two steps.", label: "large-feature", codes: [wf2, wf1] });
  await createPipelineWork(db(), USER, { project: workProj, title: "Fix", summary: "A quick bug.", label: "bug", codes: [wf3], sort_order: 1 });
  await createPipelineWork(db(), USER, { project: personalProj, title: "Personal pair", label: "low-risk", codes: [pf1, pf2] });
  await createPipelineWork(db(), USER, { project: untagged, title: "Loose", label: "low-risk", codes: [uf1] });

  const op = await node("project", "Other project", undefined, "tags: [work]\n", OTHER);
  const orq = await node("requirement", "Other req", op, "", OTHER);
  const of1 = await node("feature", "Other feature", orq, "", OTHER);
  await createPipelineWork(db(), OTHER, { project: op, title: "Not yours", label: "bug", codes: [of1] });

  steven = client(await tokenFor(USER));
});

describe("planState", () => {
  it("reads the phase-planner Plan link", () => {
    expect(planState(plan("Ready"))).toBe("ready");
    expect(planState(plan("Draft"))).toBe("draft");
    expect(planState(`links:\n  - "Plan: x (phase-planner, 2026-12-06, Executed 2026-12-07)"\n`)).toBe("ready");
    expect(planState(`links:\n  - "REQ-014 feature orchestrator"\n`)).toBe("none");
    expect(planState("")).toBe("none");
    expect(planState("links: [unclosed")).toBe("none");
  });
});

describe("GET /api/pa/pipeline", () => {
  it("groups works Work, Personal, Not tagged -> project -> works in order", async () => {
    const res = await rest();
    expect(res.status).toBe(200);
    const data = JSON.parse(res.text) as Overview;
    expect(data.groups.map((g) => g.group)).toEqual(["work", "personal", "nowhere"]);
    const [work, personal, nowhere] = data.groups;
    expect(work.projects.map((p) => p.code)).toEqual([workProj]);
    expect(work.projects[0].works.map((w) => w.title)).toEqual(["Big piece", "Fix"]);
    expect(personal.projects.map((p) => p.code)).toEqual([personalProj]);
    expect(nowhere.projects.map((p) => p.code)).toEqual([untagged]);
  });

  it("shows label, summary, ordered codes, plan state, ready flag and the run command", async () => {
    const data = JSON.parse((await rest()).text) as Overview;
    const [big, fix] = data.groups[0].projects[0].works;
    expect(big.label).toBe("large-feature");
    expect(big.summary).toBe("Two steps.");
    expect(big.items.map((i) => [i.code, i.plan, i.status])).toEqual([
      [wf2, "ready", "active"],
      [wf1, "ready", "active"],
    ]);
    expect(big.ready).toBe(true);
    expect(big.run_command).toBe(`run ${wf2}, ${wf1}`);
    expect(fix.label).toBe("bug");
    expect(fix.ready).toBe(false);
    expect(fix.run_command).toBe(`run ${wf3}`);
    const pair = data.groups[1].projects[0].works[0];
    expect(pair.items.map((i) => i.plan)).toEqual(["ready", "none"]);
    expect(pair.ready).toBe(false);
  });

  it("returns no YAML and nothing of another user", async () => {
    const res = await rest();
    expect(res.text).not.toContain("detail_yaml");
    expect(res.text).not.toContain("phase-planner");
    expect(res.text).not.toContain("Not yours");
    const other = JSON.parse((await rest(OTHER)).text) as Overview;
    const titles = other.groups.flatMap((g) => g.projects.flatMap((p) => p.works.map((w) => w.title)));
    expect(titles).toEqual(["Not yours"]);
  });
});

describe("list_pipeline_works (MCP)", () => {
  it("lists every work with run_command, optionally by project or group", async () => {
    const all = await steven.json<{ works: Work[] }>("list_pipeline_works");
    expect(all.works.map((w) => w.title)).toEqual(["Big piece", "Fix", "Personal pair", "Loose"]);
    expect(all.works[0].run_command).toBe(`run ${wf2}, ${wf1}`);

    const byProject = await steven.json<{ works: Work[] }>("list_pipeline_works", { project: personalProj });
    expect(byProject.works.map((w) => w.title)).toEqual(["Personal pair"]);

    const byGroup = await steven.json<{ works: Work[] }>("list_pipeline_works", { group: "work" });
    expect(byGroup.works.map((w) => w.title)).toEqual(["Big piece", "Fix"]);
    expect(byGroup.works.every((w) => w.group === "work")).toBe(true);
  });

  it("answers Not found for an unknown or another user's project, and sends no YAML", async () => {
    const res = await steven.call("list_pipeline_works", { project: "PRJ-999" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Not found");
    const all = await steven.call("list_pipeline_works");
    expect(all.content[0].text).not.toContain("detail_yaml");
  });
});

it("never changes nodes", async () => {
  const before = await snapshot();
  await rest();
  await steven.json("list_pipeline_works");
  await steven.json("list_pipeline_works", { group: "personal" });
  expect(await snapshot()).toEqual(before);
});
