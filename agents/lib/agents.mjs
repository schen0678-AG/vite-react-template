// Agent discovery for the scheduler: every PA_TOKEN_<NAME> in the environment
// is one agent, and it runs only once .claude/agents/<name>.md exists.

import { existsSync, readFileSync } from "node:fs";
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

/**
 * The skills an agent's definition declares: the `skills:` line of the
 * frontmatter in .claude/agents/<name>.md ("skills: a, b" or a YAML list).
 */
export function declaredSkills(appDir, name) {
  const file = path.join(appDir, ".claude", "agents", `${name}.md`);
  if (!existsSync(file)) return [];
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"));
  if (!front) return [];
  const lines = front[1].split(/\r?\n/);
  const i = lines.findIndex((l) => /^skills:/.test(l));
  if (i < 0) return [];
  const inline = lines[i].slice("skills:".length).trim();
  const items = inline
    ? inline.replace(/^\[|\]$/g, "").split(",")
    : lines.slice(i + 1).filter((l) => /^\s+-\s+/.test(l)).map((l) => l.replace(/^\s+-\s+/, ""));
  return items.map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

/**
 * Skill approval gate (FEA-058): the declared skills that are not on the
 * agent's approved list (from get_my_skills). Non-empty → the agent must not run.
 */
export function unapprovedSkills(declared, approved) {
  const ok = new Set((approved ?? []).map((s) => s.name));
  return declared.filter((s) => !ok.has(s));
}
