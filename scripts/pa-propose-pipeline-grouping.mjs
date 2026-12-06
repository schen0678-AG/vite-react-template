#!/usr/bin/env node
// Files the pipeline-grouping skill proposal for pipeline-agent (REQ-022,
// FEA-063). Usage:
//   node scripts/pa-propose-pipeline-grouping.mjs --user <user id> [--remote] [--dry-run]
// The skill joins the approved list only when Steven approves the proposal in
// Settings -> Agents -> pipeline-agent -> Skills; this script never
// approves. Idempotent: nothing is filed when the skill is already waiting,
// approved, or was rejected. Without --remote it writes to the local dev D1.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Validator } from "@cfworker/json-schema";
import { stringify } from "yaml";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const userId = opt("--user");
const target = args.includes("--remote") ? "--remote" : "--local";
const dryRun = args.includes("--dry-run");
if (!userId) {
  console.error("Usage: node scripts/pa-propose-pipeline-grouping.mjs --user <user id> [--remote] [--dry-run]");
  process.exit(1);
}

const AGENT = "pipeline-agent";
const proposal = {
  name: "pipeline-grouping",
  what_it_does:
    "Regroups one project's open requirements and features into ordered pipeline works for the Execution Pipeline: " +
    "related features together in dependency order, bugs and small low-risk fixes as their own quick works, each with " +
    "a label (bug, low-risk or large-feature) and a one-line summary.",
  inputs: [
    "The project's open requirements and features: titles, summaries, descriptions with dependencies, and tags",
    "The project's current pipeline works",
  ],
  outputs: ["The project's pipeline works, saved with set_project_pipeline"],
  boundaries: [
    "Only groups; never changes requirement or feature content, status or tags",
    "Never deletes requirements or features and never sends anything",
    "Runs unattended and never interrupts Steven",
  ],
  example:
    "After Steven adds FEA-062 to FEA-065 under REQ-022, one run puts them into a single large-feature work " +
    "'Execution Pipeline' in that order, and keeps a separate bug fix in the same project as its own bug work.",
};

const root = path.dirname(new URL(import.meta.url).pathname);
const schema = JSON.parse(readFileSync(path.join(root, "..", "schemas", "skill-proposal.schema.json"), "utf8"));
const result = new Validator(schema, "2020-12", false).validate(proposal);
if (!result.valid) {
  console.error("The proposal does not match schemas/skill-proposal.schema.json:", result.errors.map((e) => e.error));
  process.exit(1);
}

const sql = (s) => `'${String(s).replace(/'/g, "''")}'`;
const yamlText = stringify(proposal);
const agentSel = `SELECT id FROM agents WHERE user_id = ${sql(userId)} AND name = ${sql(AGENT)}`;
const statement = `
INSERT INTO skill_proposals (user_id, agent_id, skill_name, kind, proposal_yaml, missing_note)
SELECT ${sql(userId)}, a.id, ${sql(proposal.name)}, 'new', ${sql(yamlText)}, 'FEA-063: the only skill of the pipeline-agent'
FROM agents a
WHERE a.user_id = ${sql(userId)} AND a.name = ${sql(AGENT)}
  AND NOT EXISTS (SELECT 1 FROM skill_proposals p WHERE p.agent_id = a.id AND p.skill_name = ${sql(proposal.name)})
  AND NOT EXISTS (SELECT 1 FROM skill_rejections r WHERE r.agent_id = a.id AND r.skill_name = ${sql(proposal.name)})
  AND COALESCE(a.definition_yaml, '') NOT LIKE '%name: ${proposal.name}%';
`;

if (dryRun) {
  console.log(statement);
  process.exit(0);
}

function d1(extra) {
  return execFileSync("npx", ["wrangler", "d1", "execute", "agentlytics", target, ...extra], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

if (!JSON.parse(d1(["--json", "--command", agentSel]))[0]?.results?.length) {
  console.error(`No agent ${AGENT} for user "${userId}" in the ${target.slice(2)} D1`);
  process.exit(1);
}
const sqlFile = path.join(mkdtempSync(path.join(tmpdir(), "pa-skill-")), "propose.sql");
writeFileSync(sqlFile, statement);
d1(["--yes", `--file=${sqlFile}`]);

const rows = JSON.parse(
  d1([
    "--json",
    "--command",
    `SELECT p.id, p.status FROM skill_proposals p JOIN agents a ON a.id = p.agent_id
     WHERE a.user_id = ${sql(userId)} AND a.name = ${sql(AGENT)} AND p.skill_name = ${sql(proposal.name)}`,
  ]),
)[0]?.results ?? [];
console.log(
  `${proposal.name} for ${AGENT} (${target.slice(2)}): ${rows.length ? rows.map((r) => `proposal ${r.id} ${r.status}`).join(", ") : "not filed (rejected or already approved)"}. Steven approves it in Settings -> Agents.`,
);
