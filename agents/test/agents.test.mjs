// node --test agents/test — agent discovery (docs/phase-4.md.md Part A §5).

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agentDefined, agentsFromEnv, declaredSkills, unapprovedSkills } from "../lib/agents.mjs";

test("every non-empty PA_TOKEN_<NAME> is one agent", () => {
  const agents = agentsFromEnv({
    PA_TOKEN_PA_INBOX: "agt_a",
    PA_TOKEN_EMAIL_DRAFTER: "agt_b",
    PA_TOKEN_REQ_TIDIER: "",
    PA_URL: "https://agenlytics.ai",
  });
  assert.deepEqual(agents, [
    { name: "pa-inbox", token: "agt_a" },
    { name: "email-drafter", token: "agt_b" },
  ]);
});

test("an agent runs only once its definition exists, checked live", async () => {
  const app = await mkdtemp(path.join(tmpdir(), "agents-"));
  assert.equal(agentDefined(app, "email-drafter"), false);
  await mkdir(path.join(app, ".claude", "agents"), { recursive: true });
  await writeFile(path.join(app, ".claude", "agents", "email-drafter.md"), "---\nname: email-drafter\n---\n");
  assert.equal(agentDefined(app, "email-drafter"), true);
  assert.equal(agentDefined(app, "plan-writer"), false);
});

// FEA-058: an agent whose definition uses a skill Steven has not approved does not run.
test("reads the skills an agent declares, inline or as a list", async () => {
  const app = await mkdtemp(path.join(tmpdir(), "agents-"));
  const dir = path.join(app, ".claude", "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "email-drafter.md"), "---\nname: email-drafter\ntools: Read, Skill\nskills: email-writing\n---\nbody\n");
  await writeFile(path.join(dir, "solar-expert.md"), "---\nname: solar-expert\nskills:\n  - customer-sheet\n  - \"presale-guide\"\n---\n");
  await writeFile(path.join(dir, "plain.md"), "---\nname: plain\n---\n");
  assert.deepEqual(declaredSkills(app, "email-drafter"), ["email-writing"]);
  assert.deepEqual(declaredSkills(app, "solar-expert"), ["customer-sheet", "presale-guide"]);
  assert.deepEqual(declaredSkills(app, "plain"), []);
  assert.deepEqual(declaredSkills(app, "missing"), []);
});

test("a declared skill that is not approved blocks the run; a waiting proposal does not count", () => {
  assert.deepEqual(unapprovedSkills(["email-writing"], [{ name: "email-writing", approved_on: "2026-12-06" }]), []);
  assert.deepEqual(unapprovedSkills(["customer-sheet"], []), ["customer-sheet"]);
  assert.deepEqual(unapprovedSkills(["a", "b"], [{ name: "b", approved_on: "2026-12-06" }]), ["a"]);
  assert.deepEqual(unapprovedSkills([], undefined), []);
});

test("the repo's container agents declare only the skill their definition approves", async () => {
  const repo = path.resolve(import.meta.dirname, "..", "..");
  const approved = { "pa-inbox": "inbox-triage", "email-drafter": "email-writing", "req-tidier": "req-tidy" };
  for (const [name, skill] of Object.entries(approved)) {
    assert.deepEqual(unapprovedSkills(declaredSkills(repo, name), [{ name: skill, approved_on: "2026-12-06" }]), [], name);
  }
});

// FEA-063: pipeline-agent is picked up from PA_TOKEN_PIPELINE_AGENT and declares pipeline-grouping.
test("pipeline-agent is discovered from its token and declares pipeline-grouping", () => {
  assert.deepEqual(agentsFromEnv({ PA_TOKEN_PIPELINE_AGENT: "agt_p" }), [{ name: "pipeline-agent", token: "agt_p" }]);
  const repo = path.resolve(import.meta.dirname, "..", "..");
  assert.equal(agentDefined(repo, "pipeline-agent"), true);
  assert.deepEqual(declaredSkills(repo, "pipeline-agent"), ["pipeline-grouping"]);
  assert.deepEqual(unapprovedSkills(declaredSkills(repo, "pipeline-agent"), []), ["pipeline-grouping"]);
});
