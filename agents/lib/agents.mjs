// Agent discovery for the scheduler: every PA_TOKEN_<NAME> in the environment
// is one agent, and it runs only once .claude/agents/<name>.md exists.

import { existsSync } from "node:fs";
import path from "node:path";

/** PA_TOKEN_EMAIL_DRAFTER=… → { name: "email-drafter", token }. Empty values are skipped. */
export function agentsFromEnv(env) {
  return Object.entries(env)
    .filter(([k, v]) => k.startsWith("PA_TOKEN_") && v)
    .map(([k, token]) => ({ name: k.slice("PA_TOKEN_".length).toLowerCase().replace(/_/g, "-"), token }));
}

/** Checked every loop, so a definition added after start is picked up without a restart. */
export function agentDefined(appDir, name) {
  return existsSync(path.join(appDir, ".claude", "agents", `${name}.md`));
}
