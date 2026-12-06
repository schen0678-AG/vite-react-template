# Agentlytics agent container

Runs Agentlytics sub agents (pa-inbox now; email-drafter, req-tidier and plan-writer in phase 5; pipeline-agent from FEA-063 via `PA_TOKEN_PIPELINE_AGENT`) on the laptop with headless Claude Code and the laptop's Claude subscription.

- Setup and go-live: `docs/pa-ops.md` → "Agent platform + pa-inbox (phase 4)".
- Secrets live only in `agents/.env` (gitignored; template `.env.example`).
- Agent and skill definitions come from the repo's `.claude/` (mounted read-only).

```bash
cp .env.example .env           # fill in
node consent.mjs               # once: PA Gmail refresh token → .env
docker compose up -d --build   # start / redeploy (after git pull)
docker compose logs -f
npm run test:agents            # from the repo root
```
