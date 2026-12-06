#!/usr/bin/env node
// Publishes claude-setup/ on the site so any machine can install it with one line:
//   curl -fsSL https://agenlytics.ai/setup/install.sh | sh -s -- --key <install key> --machine personal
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

// install.sh is public; the pack it downloads needs an install key
// (Settings -> Install keys on the site). The key comes from --key, else
// AGENLYTICS_INSTALL_KEY, else the one saved by an earlier run.
writeFileSync(
  join(out, "install.sh"),
  `#!/bin/sh
# Installs Steven's Claude Code skills and allow rules (claude-setup/README.md).
# Needs an install key: Settings -> Install keys on ${origin}.
set -eu
command -v node >/dev/null 2>&1 || { echo "Node 18 or later is required." >&2; exit 1; }
keyfile="$HOME/.claude/agenlytics-install-key"
key="\${AGENLYTICS_INSTALL_KEY:-}"
n=$#
i=0
while [ "$i" -lt "$n" ]; do
  a=$1; shift; i=$((i + 1))
  if [ "$a" = "--key" ] && [ "$i" -lt "$n" ]; then key=$1; shift; i=$((i + 1)); continue; fi
  set -- "$@" "$a"
done
[ -z "$key" ] && [ -f "$keyfile" ] && key=$(cat "$keyfile")
[ -n "$key" ] || { echo "An install key is required: create one on ${origin} (Settings -> Install keys), then add --key <key>." >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if ! curl -fsSL -H "Authorization: Bearer $key" ${origin}/setup/claude-setup.tgz -o "$tmp/pack.tgz"; then
  echo "Download refused: the install key is wrong or revoked." >&2
  exit 1
fi
tar -xzf "$tmp/pack.tgz" -C "$tmp"
mkdir -p "$HOME/.claude"
(umask 077 && printf '%s\\n' "$key" > "$keyfile")
node "$tmp/claude-setup/install.mjs" "$@"
`,
);

console.log(`claude-setup pack → ${out}`);
