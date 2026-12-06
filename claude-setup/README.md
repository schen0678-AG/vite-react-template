# Claude Code standard install

Sets up Claude Code on any of Steven's machines so the Agenlytics workflow skills run without permission prompts.

## What it installs

- **Skills** from `claude-setup/skills/` into `~/.claude/skills/`: `phase-planner` and `phase-executor`. This folder is the source of truth; edit the skills here and re-run the install.
- **Allow rules** in `~/.claude/settings.json` → `permissions.allow`:
  - `mcp__claude_ai_Agenlytics`: every tool of the claude.ai Agenlytics connector
  - `mcp__claude_ai_Claude_Docs`: every tool of the claude.ai Claude Docs connector
  - `mcp__agentlytics-local`: the local Agenlytics MCP server, if one is configured

The existing settings are kept. Before the first change, a backup is saved as `settings.json.bak-<date>`.

## Run

```bash
git pull
node claude-setup/install.mjs
```

The script is safe to re-run. A second run prints "Nothing to change". Start a new Claude Code session afterwards.

## Requirements

- Node 18 or later.
- The claude.ai account used by Claude Code has the **Agenlytics** and **Claude Docs** connectors connected. Claude Code picks them up from the account.
- claude.ai chat and voice keep their own per-tool permissions. Set them in claude.ai → Settings → Connectors → each connector → tool permissions → **Always allow**. This script can't change them.
