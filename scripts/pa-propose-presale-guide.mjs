#!/usr/bin/env node
// Files the presale-guide skill proposal for solar-expert (REQ-006 phase 5,
// FEA-061). Usage:
//   node scripts/pa-propose-presale-guide.mjs --user <user id> [--remote] [--dry-run]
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
  console.error("Usage: node scripts/pa-propose-presale-guide.mjs --user <user id> [--remote] [--dry-run]");
  process.exit(1);
}

const AGENT = "solar-expert";
const proposal = {
  name: "presale-guide",
  what_it_does:
    "Before a customer meeting, drafts a tailored pre-sale benefit and solution guide for one customer: it matches the " +
    "customer's situation (from the customer communication sheet) to an industry scenario and a solution, and explains " +
    "the benefits in the customer's own terms: savings, backup, peak demand and sustainability goals. Every benefit names " +
    "its basis, and every assumption is listed.",
  inputs: [
    "The customer's communication sheet (confirmed and unknown items)",
    "The customer's industry scenario",
    "The Solar Domain Expert's knowledge base (domain memory)",
    "Steven's request in the Talk, including any figures he supplies",
  ],
  outputs: [
    "A pre-sale guide shown as a web page on the Customers page",
    "The same guide downloaded as a Word document from that page, as Steven chooses per customer",
  ],
  boundaries: [
    "No prices, contract terms or committed figures unless Steven supplies them in his request",
    "Marks assumptions clearly; anything resting on an unknown sheet item is an assumption",
    "Never sends the guide to anyone; Steven reviews and shares it himself",
    "No personal or account data",
  ],
  example:
    "Steven writes '@Solar Expert prepare the pre-sale guide for Acme Cold Storage as a web page'. The guide explains how " +
    "rooftop solar with a battery can cut Acme's daytime refrigeration costs and keep cold rooms running in an outage, " +
    "marks the unknown operating hours as an assumption, and lists the questions to confirm in the meeting, with no price.",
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
SELECT ${sql(userId)}, a.id, ${sql(proposal.name)}, 'new', ${sql(yamlText)}, 'FEA-061: second approved skill of the Solar Domain Expert'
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
