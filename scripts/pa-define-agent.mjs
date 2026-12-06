#!/usr/bin/env node
// Define (or back-fill) an Agentlytics agent from a seven-field YAML file
// (FEA-057). Usage:
//   node scripts/pa-define-agent.mjs <definition.yaml> --user <user id> [--description "<text>"] [--remote] [--dry-run]
// The agent name is the file name (pa/agents/solar-expert.yaml → solar-expert).
// The YAML is validated against schemas/agent.schema.json before D1 is
// touched. Idempotent: a new agent is inserted (enabled, no token); an existing
// agent only gets its definition when it has none yet; its empty domain memory
// row is created if missing. Without --remote it writes to the local dev D1.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Validator } from "@cfworker/json-schema";
import { parse } from "yaml";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = args.find((a, i) => !a.startsWith("--") && !["--user", "--description"].includes(args[i - 1]));
const userId = opt("--user");
const description = opt("--description") ?? "";
const target = args.includes("--remote") ? "--remote" : "--local";
const dryRun = args.includes("--dry-run");

if (!file || !userId) {
  console.error('Usage: node scripts/pa-define-agent.mjs <definition.yaml> --user <user id> [--description "<text>"] [--remote] [--dry-run]');
  process.exit(1);
}

const name = path.basename(file).replace(/\.ya?ml$/, "");
if (!/^[a-z][a-z0-9-]{1,39}$/.test(name)) {
  console.error(`Bad agent name "${name}": lowercase letters, digits and dashes`);
  process.exit(1);
}

const yamlText = readFileSync(file, "utf8");
const root = path.dirname(new URL(import.meta.url).pathname);
const schema = JSON.parse(readFileSync(path.join(root, "..", "schemas", "agent.schema.json"), "utf8"));
const result = new Validator(schema, "2020-12", false).validate(parse(yamlText) ?? {});
if (!result.valid) {
  console.error(`${file} is not a valid agent definition:`);
  for (const e of result.errors) {
    if (["properties", "items", "additionalProperties", "$ref"].includes(e.keyword)) continue;
    const field = e.instanceLocation.replace(/^#\/?/, "") || "(root)";
    console.error(`  ${field}: ${e.keyword === "false" ? "not one of the seven template fields" : e.error}`);
  }
  process.exit(1);
}

const sql = (s) => `'${String(s).replace(/'/g, "''")}'`;
const statements = `
INSERT INTO agents (user_id, name, target, description, definition_yaml, created_at)
VALUES (${sql(userId)}, ${sql(name)}, '', ${sql(description)}, ${sql(yamlText)}, datetime('now'))
ON CONFLICT (user_id, name) DO UPDATE SET definition_yaml = excluded.definition_yaml
WHERE agents.definition_yaml IS NULL;
INSERT OR IGNORE INTO agent_memory (agent_id, user_id)
SELECT id, user_id FROM agents WHERE user_id = ${sql(userId)} AND name = ${sql(name)};
`;

if (dryRun) {
  console.log(statements);
  process.exit(0);
}

function d1(extra) {
  return execFileSync("npx", ["wrangler", "d1", "execute", "agentlytics", target, ...extra], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

if (!JSON.parse(d1(["--json", "--command", `SELECT id FROM users WHERE id = ${sql(userId)}`]))[0]?.results?.length) {
  console.error(`No user "${userId}" in the ${target.slice(2)} D1`);
  process.exit(1);
}

const sqlFile = path.join(mkdtempSync(path.join(tmpdir(), "pa-agent-")), `${name}.sql`);
writeFileSync(sqlFile, statements);
d1(["--yes", `--file=${sqlFile}`]);

const row = JSON.parse(
  d1([
    "--json",
    "--command",
    `SELECT a.id, a.name, a.definition_yaml = ${sql(yamlText)} AS same_definition, m.points_yaml
     FROM agents a LEFT JOIN agent_memory m ON m.agent_id = a.id
     WHERE a.user_id = ${sql(userId)} AND a.name = ${sql(name)}`,
  ]),
)[0]?.results?.[0];
console.log(
  `${name} (${target.slice(2)}): id ${row.id}; definition ${row.same_definition ? "matches the file" : "kept (already defined, differs from the file)"}; memory ${row.points_yaml === null ? "MISSING" : "present"}`,
);
