// node --test agents/test — agent discovery (docs/phase-4.md.md Part A §5).

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agentDefined, agentsFromEnv } from "../lib/agents.mjs";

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
