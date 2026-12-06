# Agenlytics Labs — vite-react-template

## Project Overview

A small full-stack app that demonstrates an AI-powered personal assistant + an agent showcase ("org chart"). Marketing-site landing page + voice/text input → Claude categorises → entries persist in Cloudflare D1.

Branded as **Agenlytics Labs** ("Agent + Analytics"). Tagline: "AI agents powered by your data."

## Tech Stack

- **React 19** + **TypeScript 5.8** + **Vite 6**
- **Hono 4** — ultra-light backend, runs as a Cloudflare Worker
- **Cloudflare Workers** (deployed via wrangler) — edge runtime; `nodejs_compat` enabled
- **Cloudflare D1** — SQLite at the edge; bound as `env.DB`
- **@anthropic-ai/sdk** for Claude (model `claude-haiku-4-5-20251001`)
- **OpenAI Whisper** for audio transcription (via direct REST fetch, no SDK)
- **No CSS framework** — single `App.css` (~1200 lines) of hand-rolled styles
- **No router** — `App.tsx` reads `window.location.pathname` and renders one of three pages

## Directory Structure

```
src/
  react-app/                  # frontend (Vite SPA)
    main.tsx                  # React entry
    App.tsx                   # path-based router (/, /assistant, /agents)
    App.css                   # all app styles
    index.css                 # base styles
    types.ts                  # Entry, EntryCategory, CATEGORIES map (en/zh labels)
    speech.d.ts               # MediaRecorder TS shims
    components/
      LandingPage.tsx         # marketing site at /
      AssistantPage.tsx       # /assistant — wraps VoiceInput + HistoryList
      AgentsPage.tsx          # /agents — hardcoded agent org chart with detail modal
      VoiceInput.tsx          # mic recording → Whisper → POST /api/entries
      HistoryList.tsx         # category filter bar + entry list
      EntryCard.tsx           # single entry card (badge + title + text + feedback)
  worker/
    index.ts                  # Hono app — all backend routes
schema.sql                    # D1 schema (single `entries` table)
wrangler.json                 # Workers config (D1 binding, compatibility flags)
vite.config.ts                # vite + @cloudflare/vite-plugin (no proxy needed)
```

## Routing

**Frontend routing is pathname-based** — no React Router. In `App.tsx`:

```tsx
if (page === "/assistant") return <AssistantPage />;
if (page === "/agents")    return <AgentsPage />;
return <LandingPage />;
```

Navigation uses plain `<a href="...">` (full reload). The `popstate` listener handles back/forward. Wrangler's `not_found_handling: "single-page-application"` (wrangler.json) means any path returns `index.html` so client-side routing works for direct hits.

**To add a new page:** create a component, add a branch in `App.tsx`, link to it with `<a href="/your-path">`.

## API (`src/worker/index.ts`)

All routes are mounted under `/api/`. The Worker `env` bindings: `DB` (D1), `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`.

| Method | Path                       | Purpose |
|--------|----------------------------|---------|
| GET    | `/api/`                    | Health/identity probe |
| POST   | `/api/transcribe`          | Whisper transcription. Body: `multipart/form-data` with `audio` file. Returns `{ text, language }` where language is `en-US` or `zh-CN` (CJK detection on output text). |
| POST   | `/api/entries`             | Categorise + persist. Body: `{ text, language }`. Calls Claude with a strict JSON system prompt, parses `{category, title, feedback}`, inserts into D1, returns the row. |
| GET    | `/api/entries?category=X`  | List entries (newest first); `category=all` or omitted → all. |
| DELETE | `/api/entries/:id`         | Remove an entry. |

## D1 Schema

Single table — see `schema.sql`:

```sql
entries(
  id INTEGER PK,
  text TEXT,
  language TEXT DEFAULT 'en-US',
  category TEXT,
  title TEXT DEFAULT '',
  feedback TEXT,
  created_at TEXT DEFAULT datetime('now')
)
```

Indexed on `category` and `created_at`. Database id and binding are in `wrangler.json` (`assistant-db`, binding `DB`).

**Local dev:** wrangler manages a local D1 SQLite file. Apply the schema to local with:
```bash
npx wrangler d1 execute assistant-db --local --file=schema.sql
```
For prod: drop `--local`.

## Categories

Defined twice — keep them in sync if you add a new one:

1. `src/react-app/types.ts` → `EntryCategory` union + `CATEGORIES` map with `en` / `zh` labels and colours.
2. `src/worker/index.ts` → system prompt for Claude in `/api/entries` lists the allowed categories.

Current set: `feature_request`, `bug_report`, `personal_planning`, `work_task`, `idea_note`.

## Agentlytics Personal Assistant (MCP) — replaces the old /assistant

The old voice assistant (`projects`/`features`/`todos` + `/api/assistant/*`) was removed. The PA is now an agent-first system used from Claude through a remote MCP server. Spec: `docs/overview.md.md` (read first) and `docs/phase-N.md.md`. Ops/runbook: `docs/pa-ops.md`.

- **Phase 1 (done)**: data layer + read-only MCP tools. **Phase 2 (done)**: OAuth 2.1, per-user isolation, write tools. **Phase 2.5 (done)**: Outbox draft tools + wording for the current design. **Phase 3 (built)**: website at `/assistant/*` + `/plans/REQ-xxx` (`src/react-app/pa/`, wouter router, shadcn-style primitives in `pa/ui/`, Tailwind tokens scoped under `.pa` in `index.css`) and the chat assistant. **Phase 4 (built)**: agent platform — `agents.ts` (agent tokens `agt_…`, hash-only; `/agent-mcp` routed in `withOAuth` before the OAuth provider; agent tools `get_my_tasks`/`get_task_context`/`complete_task`/`report_run` + the non-destructive PA tools only), Settings → Agents, shared tool `add_attachment`; laptop container in `agents/` (Node scheduler reads the PA Gmail itself, runs `claude -p --agent pa-inbox`); agent + skill definitions in `.claude/agents/` and `.claude/skills/` (`inbox-triage`).
- **No company integrations**: never connect to Graph / Exchange / SharePoint / OneDrive / Power Automate. Input = chat + the PA Gmail (`schen0678pa@gmail.com`, an input mailbox, not a user). Agentlytics never sends email.
- **Database**: separate D1 `agentlytics`, binding `PA_DB` (not `DB`). Schema + seed are wrangler D1 migrations in `pa/migrations/` → `npm run pa:migrate:local|remote`. Never edit an applied migration; add a new numbered file.
- **Code**: `src/worker/pa/` — `tools.ts` (THE tool registry: zod shape + `run` per tool; `executeTool` validates and runs one — used by MCP, REST and chat; add new tools here), `mcp.ts` (stateless Streamable HTTP, one server per request, registers `PA_TOOLS`), `web.ts` (REST `/api/pa/*`, session-cookie auth, admin `X-PA-View-As` read-only), `session.ts` (`/pa/login` → Google → `pa_sid` HttpOnly cookie in `OAUTH_KV`), `chat.ts` (Claude tool loop, SSE, no confirm step, US$5/month cap for non-admins), `queries.ts` (all reads; always `user_id = ? AND deleted_at IS NULL`), `writes.ts` (all writes; throw `WriteError` with `{field, reason}` list; validate before `nextCode` so rejects don't burn codes), `validate.ts` (YAML → JSON Schema via `@cfworker/json-schema`; Ajv can't run on Workers), `sensitive.ts` (light PII check on every text field), `codes.ts` (atomic UPSERT…RETURNING counter → PRJ/REQ/FEA/ACT-001), `outbox.ts` (pure `buildMailto` / `buildEml`), `oauth.ts` (OAuth provider wrapper, consent page, Google sign-in), `instructions.md` (operating manual served by `get_instructions`).
- **Schemas**: `schemas/*.schema.json`, `additionalProperties: false` everywhere.
- **FTS**: `search_fts` (FTS5) kept in sync by triggers on `nodes`/`actions` — no app code needed on write.
- **Auth**: `src/worker/index.ts` exports `withOAuth(app)` (`@cloudflare/workers-oauth-provider`, KV `OAUTH_KV`). `/mcp` needs an OAuth access token whose props carry `userId`; `/authorize` → consent → Google → `/oauth/google/callback` matches the email against `users`. Only pre-registered users (`npm run pa:add-user`) can sign in. One provider instance per origin, because the resource URL must be absolute. OAuth routes are in `run_worker_first` so the SPA fallback doesn't swallow them.
- **Outbox**: `drafts` (migration 0003) — `action_id` nullable (chat drafts), one live draft per action (partial unique index; `save_draft` upserts and resets to ready), status ready / sent; `mark_draft_sent` also marks the linked action done in one batch. `mailto` is null above ~1,900 chars → `.eml` (phase 3 page).
- **Execution Pipeline** (FEA-062, migration 0012): `pipeline_works` (project, title, summary, label bug / low-risk / large-feature) + `pipeline_work_items` (ordered `node_id` refs, a node in at most one work). `pipeline.ts` only writes these two tables, never `nodes`; the work / personal group is derived from the project's tags on read. Hard deletes (derived grouping). No MCP tools yet.
- **Pipeline regrouping** (FEA-063, migration 0013): container sub agent `pipeline-agent` (`.claude/agents/pipeline-agent.md`, skill `pipeline-grouping`, definition `pa/agents/pipeline-agent.yaml`). Its tasks are due projects (`PIPELINE_DUE` in `pipeline.ts`): any requirement / feature change (updated_at or deleted_at, including nodes its works point at, so moves and deletes re-queue the old project) newer than `pipeline_runs.grouped_at` and quiet for `PIPELINE_QUIET_MINUTES` (5). Agent tools: `get_task_context(project)` → open items + current works + `last_change`; `set_project_pipeline` replaces the project's whole grouping in one batch (refused if `last_change` moved); `complete_task` writes `pipeline_runs` only. No node / action / draft write tools; claude.ai `/mcp` tools unchanged.
- **Pipeline auto-prune** (FEA-064, no migration): `prunePipeline(db, userId)` in `pipeline.ts` deletes work items whose node is soft-deleted or not open (`OPEN_STATUSES`), then works left empty. Runs after `updateNode` with a status, `deleteNode`, `mergeNodes` (in `writes.ts`) and at the start of every pipeline-agent `get_my_tasks`. Moves are not pruned: the old reference is what re-queues the old project for the regroup run.
- **Execution Pipeline page** (FEA-065, no migration): `/assistant/pipeline` (nav "Pipeline", `pa/pages/PipelinePage.tsx`), read-only, from `GET /api/pa/pipeline` (groups work / personal / nowhere -> project -> works). `pipelineOverview` in `pipeline.ts` adds per-item `plan` (ready / draft / none, parsed from the phase-planner `Plan:` link by `planState`), `ready` (all items ready) and `run_command` (`run FEA-x, FEA-y`, the feature-orchestrator command). New read-only MCP tool `list_pipeline_works` (optional `project`, `group`): `tool-defs.test.ts` keeps the original hash for the earlier tools and hashes added tools separately (`ADDED_TOOL_HASHES`). feature-orchestrator accepts "run pipeline work <title|id>" / "run pipeline PRJ-xxx".
- **Install keys** (migration 0014): `/setup/install.sh` is public, `/setup/claude-setup.tgz` needs `Authorization: Bearer ink_…` matching a live `install_keys` row (SHA-256 only; Settings → Install keys issues / revokes; `install-keys.ts`, `/setup/*` in `run_worker_first`). Refusals are plain 404.
- **Rules**: no tool takes `user_id`; another user's row answers "Not found"; lists return title+summary only, YAML only from `get_node`; `detail_yaml` updates replace the whole YAML; soft deletes only; no history (D1 Time Travel is the backup).
- **Tests**: `npm test` (vitest + `@cloudflare/vitest-plugin`, runs in workerd with migrations applied). `test/pa/helpers.ts` issues real OAuth tokens via `getOAuthApi` + `/token`; `phase3.test.ts` makes web sessions with `createSession` and drives `runChat` with a scripted fake client (never the real API).
- **Website CSS**: the legacy reset / `a` / `h1-h4` rules in `index.css` are wrapped in `:where(:not(.pa *))` so they keep their old specificity and skip the PA site — don't change them back to plain `:not()` (it raised specificity and broke landing-page buttons).

## Agent Showcase (`/agents`)

`AgentsPage.tsx` contains a hardcoded `teams: Team[]` array — purely presentational ("meet the team" org chart with click-for-detail modal). The agent personas (Nova, Aria, Sage, Luca, Rex-CRM, Mila, Jason, Rex, Vera, Maya, Zara, Myrtle) are not connected to any backend logic; this page is marketing for the broader Agenlytics Labs concept.

If you want to make agents actually chat, you'd need a new route + Worker endpoint (model would be Claude via the Anthropic SDK already in deps).

## Conventions

- **Bilingual UX**: CJK regex `/[一-鿿㐀-䶿]/` is used in two places (worker `/api/transcribe` and `VoiceInput.detectLanguage`) to decide whether output language is `zh-CN` or `en-US`. Claude is instructed to respond in the same language as the input. Always **Simplified Chinese** — system prompt rejects Traditional.
- **No file generation** — all output is JSON or chat-style text; no PDF/PPT.
- **Whisper prompt** in the worker steers the model toward EN/zh-CN only; the `language` form field is intentionally left blank to allow auto-detection.
- **Claude JSON parsing** uses a `/\{[\s\S]*\}/` regex to extract JSON from the response — defensive against models that wrap JSON in prose.
- **Wrangler tunnels API calls in dev**: the `@cloudflare/vite-plugin` runs the Worker in-process — no separate backend proc, no proxy config. `/api/*` requests from the React app are served by Hono.
- **Single-page-app fallback**: `not_found_handling: "single-page-application"` in wrangler.json ensures direct loads of `/assistant`, `/agents` etc. return `index.html`.

## Running

```bash
npm install           # one-time
npm run dev           # http://localhost:5173 (auto-picks next port if taken)
                      # Worker runs in-process — no separate backend
```

Local dev needs the two API keys. Put them in `.dev.vars` at the repo root (gitignored by wrangler convention):
```
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
```

Apply schema to the local D1:
```bash
npx wrangler d1 execute assistant-db --local --file=schema.sql
```

## Build / Deploy

```bash
npm run build         # tsc -b && vite build → dist/client + worker bundle
npm run check         # build + wrangler deploy --dry-run (CI gate)
npm run deploy        # wrangler deploy → Cloudflare Workers
npx wrangler tail     # live logs from prod
```

Production secrets go via wrangler (not committed):
```bash
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
```

D1 schema in prod (one-time):
```bash
npx wrangler d1 execute assistant-db --remote --file=schema.sql
```

## When Making Changes

- **New page** — component in `components/`, add a branch in `App.tsx`, link with `<a href="/...">`.
- **New API route** — add a handler to `src/worker/index.ts`. `env.DB` for D1, `env.ANTHROPIC_API_KEY` / `env.OPENAI_API_KEY` for upstream calls. Generated types are in `worker-configuration.d.ts` (regenerate with `npm run cf-typegen` after adding bindings to wrangler.json).
- **New table/column** — append to `schema.sql`, re-run `wrangler d1 execute … --local --file=schema.sql`. For prod, write a migration SQL file (don't lose data) and apply with `--remote`.
- **New agent persona** (`/agents` only) — edit the `teams` array in `AgentsPage.tsx`. No backend wiring needed.
- **Styling** — everything lives in `App.css`. There's no Tailwind, no CSS modules.
- **Models** — Claude calls use `claude-haiku-4-5-20251001` (cheapest, fastest). Bump only if reasoning quality matters; this is a categorise+summarise task.
