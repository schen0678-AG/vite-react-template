#!/usr/bin/env node
// Publishes claude-setup/ on the site so any machine can install it with one line:
//   curl -fsSL https://agenlytics.ai/setup/install.sh | sh -s -- --machine personal
// Writes dist/client/setup/claude-setup.tgz and install.sh. Runs after `vite build`
// (which empties dist/client). Uses the system `tar`; no dependencies.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "client", "setup");
const origin = process.env.SETUP_ORIGIN ?? "https://agenlytics.ai";

mkdirSync(out, { recursive: true });
execFileSync("tar", ["-czf", join(out, "claude-setup.tgz"), "--exclude", ".DS_Store", "claude-setup"], {
  cwd: root,
  env: { ...process.env, COPYFILE_DISABLE: "1" }, // no macOS ._ files in the archive
});

writeFileSync(
  join(out, "install.sh"),
  `#!/bin/sh
# Installs Steven's Claude Code skills and allow rules (claude-setup/README.md).
set -eu
command -v node >/dev/null 2>&1 || { echo "Node 18 or later is required." >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL ${origin}/setup/claude-setup.tgz | tar -xzf - -C "$tmp"
node "$tmp/claude-setup/install.mjs" "$@"
`,
);

console.log(`claude-setup pack → ${out}`);
