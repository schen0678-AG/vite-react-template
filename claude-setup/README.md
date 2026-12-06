# Claude Code standard install

Sets up Claude Code on any of Steven's machines so the Agenlytics workflow skills run without permission prompts.

## What it installs

- **Skills** from `claude-setup/skills/` into `~/.claude/skills/`: `phase-planner`, `phase-executor` and `feature-orchestrator`.
- **Machine config** `~/.claude/agenlytics-machine.json` (with `--machine`): `personal` or `work`. This folder is the source of truth; edit the skills here and re-run the install.
- **Allow rules** in `~/.claude/settings.json` → `permissions.allow`:
  - `mcp__claude_ai_Agenlytics`: every tool of the claude.ai Agenlytics connector
  - `mcp__claude_ai_Claude_Docs`: every tool of the claude.ai Claude Docs connector
  - `mcp__agentlytics-local`: the local Agenlytics MCP server, if one is configured

The existing settings are kept. Before the first change, a backup is saved as `settings.json.bak-<date>`.

## Run

On any machine, no repo needed. The pack is private: first create an install key on agenlytics.ai, **Settings → Install keys** (one per machine; the dialog shows the full command once):

```bash
curl -fsSL https://agenlytics.ai/setup/install.sh | sh -s -- --key <install key> --machine personal   # the Mac
curl -fsSL https://agenlytics.ai/setup/install.sh | sh -s -- --key <install key> --machine work       # the work computer
```

`install.sh` itself is public; it downloads `claude-setup.tgz` with `Authorization: Bearer <key>`, and without a live key the pack answers 404. The key is saved to `~/.claude/agenlytics-install-key` (mode 600), so later runs on that machine can leave out `--key`. Revoking a key on the Settings page stops that machine downloading; skills already installed there stay.

`--machine` writes `~/.claude/agenlytics-machine.json`. feature-orchestrator only runs features whose project is tagged with this machine (`personal` or `work`) and refuses to start without it. Leave the flag out on later runs to keep the current value.

Or from a checkout of this repo:

```bash
git pull
node claude-setup/install.mjs
```

`npm run build` packs this folder into `dist/client/setup/` (`claude-setup.tgz` + `install.sh`, by `scripts/build-setup-pack.mjs`), so every deploy publishes the current skills. After editing a skill here: build, deploy, then re-run the install on each machine.

The script is safe to re-run. A second run prints "Nothing to change". Start a new Claude Code session afterwards.

## Starting a run from the phone

1. On the Mac, in `~/Projects`: `claude remote-control --name "Agenlytics Mac" --permission-mode auto`
2. On the phone: Claude app → **Code** → pick **Agenlytics Mac** (green dot = online), or scan the QR code shown in the terminal.
3. Send: `run FEA-021 to FEA-028` (a range or a list of codes).
4. The Mac must stay on with that `claude` process running. If it stops, restart with `claude remote-control --continue`.

The run only stops to ask a question from a plan, before executing anything risk:high or anything that would change production, and when a verification fails.

## Requirements

- Node 18 or later.
- The claude.ai account used by Claude Code has the **Agenlytics** and **Claude Docs** connectors connected. Claude Code picks them up from the account.
- claude.ai chat and voice keep their own per-tool permissions. Set them in claude.ai → Settings → Connectors → each connector → tool permissions → **Always allow**. This script can't change them.
