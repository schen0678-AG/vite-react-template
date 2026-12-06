#!/usr/bin/env node
// Files the customer-sheet skill proposal for solar-expert (REQ-006 phase 4,
// FEA-060). Usage:
//   node scripts/pa-propose-customer-sheet.mjs --user <user id> [--remote] [--dry-run]
// The skill joins the approved list only when Steven approves the proposal in
// Settings -> Agents -> Solar Domain Expert -> Skills; this script never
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
  console.error("Usage: node scripts/pa-propose-customer-sheet.mjs --user <user id> [--remote] [--dry-run]");
  process.exit(1);
}

const AGENT = "solar-expert";
const proposal = {
  name: "customer-sheet",
  what_it_does:
    "Keeps one communication sheet per customer, built up from Steven's chat notes, PA Gmail emails and call summaries. " +
    "After each new input that mentions a customer it fills or updates that customer's sheet and marks each item " +
    "confirmed or still unknown. The unknown items and extra open questions become the customer questionnaire.",
  inputs: ["Chat notes in the Agenlytics Talk that mention a customer", "PA Gmail emails that mention a customer", "Call summaries Steven pastes or forwards"],
  outputs: [
    "A per-customer sheet: site and industry, energy use and bill, roof and space, operating hours, goals, concerns, decision makers, stage, open questions",
    "The customer questionnaire (unknown items plus open questions), shown to Steven on the Customers page",
  ],
  boundaries: [
    "Never sends the sheet or the questionnaire to anyone; Steven reviews, edits and sends it himself",
    "Stores distilled points only; no personal or account data; decision makers as roles, not names or contact details",
    "Works silently; posts nothing in the Talk for a routed note",
  ],
  example:
    "Steven writes 'Acme Cold Storage: bill about $9k a month, roof roughly 2,000 m2'. The Acme Cold Storage sheet gets a " +
    "confirmed monthly bill and roof area, and its open questions still ask for operating hours and who signs off.",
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
SELECT ${sql(userId)}, a.id, ${sql(proposal.name)}, 'new', ${sql(yamlText)}, 'FEA-060: first approved skill of the Solar Domain Expert'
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
