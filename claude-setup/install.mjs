#!/usr/bin/env node
// Standard Claude Code install for Steven's machines (FEA-030).
// 1. Copies every skill in claude-setup/skills/ into ~/.claude/skills/.
// 2. Adds allow rules for the Agenlytics and Claude Docs MCP tools to
//    ~/.claude/settings.json, so Claude Code never prompts for them.
// 3. `--machine personal|work` writes ~/.claude/agenlytics-machine.json, which
//    tells feature-orchestrator which projects this machine may run (FEA-033).
//    Without the flag an existing config is kept.
// Safe to re-run: a second run changes nothing. No dependencies.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW_RULES = [
  "mcp__claude_ai_Agenlytics", // claude.ai connector "Agenlytics" (all tools)
  "mcp__claude_ai_Claude_Docs", // claude.ai connector "Claude Docs" (all tools)
  "mcp__agentlytics-local", // local MCP server entry, when configured
];

const MACHINES = ["personal", "work"]; // the project tags of FEA-031

const here = dirname(fileURLToPath(import.meta.url));
const claudeDir = join(homedir(), ".claude");
const changes = [];
const warnings = [];

const flag = process.argv.indexOf("--machine");
const machine = flag >= 0 ? process.argv[flag + 1] : undefined;
if (flag >= 0 && !MACHINES.includes(machine)) {
  console.error(`--machine must be one of: ${MACHINES.join(", ")}`);
  process.exit(1);
}

/* ── Skills ────────────────────────────────────────────────── */

function syncDir(from, to, label) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dest = join(to, name);
    if (statSync(src).isDirectory()) {
      syncDir(src, dest, `${label}/${name}`);
    } else if (!existsSync(dest) || !readFileSync(src).equals(readFileSync(dest))) {
      copyFileSync(src, dest);
      changes.push(`skill file ${label}/${name}`);
    }
  }
}

const skillsSrc = join(here, "skills");
for (const skill of readdirSync(skillsSrc)) {
  if (statSync(join(skillsSrc, skill)).isDirectory()) {
    syncDir(join(skillsSrc, skill), join(claudeDir, "skills", skill), skill);
  }
}

/* ── Permissions ───────────────────────────────────────────── */

const settingsPath = join(claudeDir, "settings.json");
const raw = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : "{}";
const settings = JSON.parse(raw);
settings.permissions ??= {};
settings.permissions.allow ??= [];
const missing = ALLOW_RULES.filter((r) => !settings.permissions.allow.includes(r));
if (missing.length) {
  if (existsSync(settingsPath)) {
    const backup = `${settingsPath}.bak-${new Date().toISOString().slice(0, 10)}`;
    if (!existsSync(backup)) writeFileSync(backup, raw);
    changes.push(`backup ${backup}`);
  }
  settings.permissions.allow.push(...missing);
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  for (const r of missing) changes.push(`allow rule ${r}`);
}

/* ── Machine config ────────────────────────────────────────── */

const machinePath = join(claudeDir, "agenlytics-machine.json");
const current = existsSync(machinePath) ? JSON.parse(readFileSync(machinePath, "utf8")).machine : undefined;
if (machine && machine !== current) {
  writeFileSync(machinePath, JSON.stringify({ machine }, null, 2) + "\n");
  changes.push(`machine config: ${machine}`);
} else if (!machine && !MACHINES.includes(current)) {
  warnings.push("Machine not set: feature-orchestrator will refuse to run. Re-run with --machine personal (Mac) or --machine work.");
}

console.log(changes.length ? `Changed:\n  ${changes.join("\n  ")}` : "Nothing to change — already installed.");
for (const w of warnings) console.log(`Warning: ${w}`);
