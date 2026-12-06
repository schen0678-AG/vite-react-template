#!/usr/bin/env node
// Standard Claude Code install for Steven's machines (FEA-030).
// 1. Copies every skill in claude-setup/skills/ into ~/.claude/skills/.
// 2. Adds allow rules for the Agenlytics and Claude Docs MCP tools to
//    ~/.claude/settings.json, so Claude Code never prompts for them.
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

const here = dirname(fileURLToPath(import.meta.url));
const claudeDir = join(homedir(), ".claude");
const changes = [];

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

console.log(changes.length ? `Changed:\n  ${changes.join("\n  ")}` : "Nothing to change — already installed.");
