# Agentlytics PA — operations

Phase 1: data layer + read tools. Phase 2: OAuth, per-user isolation, write tools. Phase 2.5: Outbox draft tools, PA Gmail wording, no company integrations. Phase 3: website (`/assistant/*`, `/plans/REQ-xxx`) + chat assistant. Phase 4: agent platform (`/agent-mcp`, agent tokens, laptop container) + pa-inbox. See `overview.md.md` and `phase-N.md.md`.

Agentlytics connects to no company system. Input is chat plus the PA Gmail (`schen0678pa@gmail.com`, an input mailbox — not a user; Steven signs in as `schen0678@gmail.com`). Agentlytics never sends email.

## Pieces

| What | Where |
| --- | --- |
| D1 database | `agentlytics` (binding `PA_DB`), id `fa0d142a-25f9-4550-8321-9f591f11667f` |
| Schema + seed | `pa/migrations/0001_init.sql`, `0002_seed.sql`, `0003_outbox.sql` (drafts rebuilt: nullable action_id, status, sent_at, deleted_at), `0004_phase3.sql` (`plan_docs`, `chat_usage`, `users.onboarded_at`), `0005_agents.sql` (agent `last_error`, `created_at`, unique `token_hash`), `0006_tidy.sql`, `0007_tags.sql`, `0008_agent_template.sql` (`agents.definition_yaml`, `agent_memory`), `0009_skill_approval.sql` (`skill_proposals`, `skill_rejections`), `0010_customer_sheets.sql` (`customer_sheets`) — wrangler D1 migrations; never edit an applied one |
| JSON Schemas | `schemas/*.schema.json` |
| Worker code | `src/worker/pa/` — `tools.ts` (the tool registry, shared by MCP and the chat), `mcp.ts` (MCP server over the registry), `web.ts` (website REST API `/api/pa/*`), `session.ts` (website login + cookie), `chat.ts` (chat assistant), `queries.ts` (reads), `writes.ts` (writes), `validate.ts`, `sensitive.ts` (PII check), `codes.ts`, `outbox.ts` (mailto / .eml builders), `oauth.ts` (OAuth + consent + Google sign-in), `instructions.md` (operating manual) |
| OAuth storage | KV namespace bound as `OAUTH_KV` (clients, grants, hashed tokens — managed by `@cloudflare/workers-oauth-provider`) |
| Website | `src/react-app/pa/` — `PaApp.tsx` (shell, routes), `pages/`, `components/` (DetailFields, ChatPanel, SearchBox), `ui/` (shadcn-style primitives); tokens under `.pa` in `src/react-app/index.css` |
| Tests | `test/pa/phase1.test.ts`, `phase2.test.ts`, `phase2_5.test.ts`, `phase3.test.ts` (REST, view-as, .eml, chat loop with a scripted model, cap, onboarding), `phase4.test.ts` (agent tokens, /agent-mcp tool set, tasks, attachments); container: `agents/test/` via `npm run test:agents` — `npm test` (workerd, fresh local D1; tokens issued through the real OAuth code flow) |

## MCP endpoint and sign-in

`https://<worker-host>/mcp` — OAuth 2.1 only (the phase-1 static token is gone).

1. The MCP client (claude.ai connector, Claude Code, Inspector) gets a `401` pointing at `/.well-known/oauth-protected-resource/mcp`, discovers the authorization server and registers itself at `/register` (dynamic client registration).
2. `/authorize` shows a consent page: client name and where the token goes. Allow → Google sign-in (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, PKCE).
3. `/oauth/google/callback` matches the Google email against `users`. **Only registered users get a token**; anyone else sees "Not authorized".
4. The token carries `user_id`; every tool scopes every query and write by it. Another user's data answers "Not found". Deleting a user row cuts access on the next request.

Access tokens last 1 hour, refresh tokens 30 days (library defaults).

### Users

```bash
npm run pa:add-user -- ann@example.com "Ann Lee"            # local dev DB
npm run pa:add-user -- ann@example.com "Ann Lee" --remote   # production
npm run pa:add-user -- ann@example.com "Ann Lee" --admin --remote
```

## Setup

One-time, in the Google Cloud console → the OAuth client used for `GOOGLE_CLIENT_ID` → **Authorized redirect URIs**, add:

- `https://<worker-host>/oauth/google/callback`
- `http://localhost:5173/oauth/google/callback` (local dev; add other ports you use)

```bash
# local
npm run pa:migrate:local        # .dev.vars needs GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET

# production
npx wrangler kv namespace create OAUTH_KV     # once → put the id in wrangler.json kv_namespaces
npm run pa:migrate:remote
npm run deploy
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret delete PA_MCP_TOKEN       # phase-1 token, no longer read
```

Connect:

- **Claude (web / desktop / mobile)**: Settings → Connectors → Add custom connector → URL `https://<worker-host>/mcp` (no token in the URL). Remove the old `/mcp/<token>` connector.
- **Claude Code**: `claude mcp add --transport http agentlytics https://<worker-host>/mcp`, then `/mcp` → authenticate.
- **Inspector**: `npx @modelcontextprotocol/inspector` → Streamable HTTP → `http://localhost:5173/mcp` → it runs the OAuth flow.

To revoke a connection, delete the user row or let the refresh token lapse; grants live in `OAUTH_KV`.

## Go-live checklist (manual, Steven)

1. Google Cloud console → the OAuth client in `GOOGLE_CLIENT_ID` → Authorized redirect URIs: add `https://<worker-host>/oauth/google/callback` and `http://localhost:5173/oauth/google/callback`. If the consent screen is in Testing mode, add `schen0678@gmail.com` as a test user.
2. Local sign-in check: `npm run pa:migrate:local`, `npm run dev`, Inspector → `http://localhost:5173/mcp` → consent → Google → the tool list appears.
3. `npx wrangler kv namespace create OAUTH_KV` → put the id in `wrangler.json` (currently a placeholder of zeros).
4. Prod secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`; delete `PA_MCP_TOKEN`.
5. `npm run pa:migrate:remote` (applies 0001–0003) → `npm run deploy`.
6. Claude → Settings → Connectors: remove the old `/mcp/<token>` connector, add `https://<worker-host>/mcp`, sign in as `schen0678@gmail.com`.
7. Done-when: "draft an email to Ann about the testing delay" → click the mailto link → it opens in the default email client; "I sent it" → `mark_draft_sent`.

## Write checks

- Every `detail_yaml` is validated against `schemas/*.schema.json`; errors name the field (`detail_yaml.context[0].colour: unknown field`).
- Text fields (title, summary, every YAML string, action owner/assignee, contact name/group/role/card) go through `sensitive.ts`: phone, card, ID / passport / TFN / Medicare and bank account numbers are rejected, as are other 9+ digit runs (an ABN or NMI too — by design for a light check). Links, emails, ISO dates and codes are ignored.
- A requirement with more than 5 features returns a warning, not an error.
- Drafts: `to` / `cc` are comma-separated, each address validated (`to[1]`); subject and body required, body ≤ 20,000 characters; sensitive check on subject and body.
- Deletes are soft. `restore_node` restores the node and the children deleted with it (same `deleted_at`); `restore_action` and `restore_draft` likewise.

## Outbox (email drafts)

| Tool | Does |
| --- | --- |
| `save_draft` | Saves a draft (`action_id` optional). With an action, overwrites that action's one live draft and resets it to ready. Returns the draft + `mailto` |
| `list_drafts` | Ready (default) or sent drafts, newest first, with a body preview and `mailto` |
| `get_draft` | Full body + `mailto` |
| `mark_draft_sent` | Draft → sent; linked action → done (one batch) |
| `delete_draft` / `restore_draft` | Soft discard / undo (restore refuses if the action already has a newer live draft) |

`mailto` is null when the link would exceed ~1,900 characters (mail clients truncate) — then use the `.eml` download (Outbox page: `GET /api/pa/drafts/:id.eml`, `message/rfc822`, attachment). `.eml` files carry `X-Unsent: 1` and no From header, so they open as an editable draft in Steven's own account.

## Website (phase 3)

- **Pages**: `/assistant` (chat + overview), `/assistant/projects[/CODE]`, `/assistant/actions`, `/assistant/outbox`, `/assistant/settings`, `/plans/REQ-xxx`. The bundle loads lazily, only on those paths.
- **Login**: `/pa/login?next=…` → Google (PKCE, state in `OAUTH_KV`) → `/pa/login/callback` matches the email against `users` → HttpOnly `pa_sid` cookie (Secure, SameSite=Lax, 30 days; session in `OAUTH_KV` as `pa_session:<id>`). `POST /pa/logout`. Separate from the Google ID-token auth used by `/math` and `/crm` (`googleAuth()` skips `/api/pa/*`).
- **Google redirect URIs** — add to the same OAuth client: `https://<worker-host>/pa/login/callback` and `http://localhost:5173/pa/login/callback` (plus any other dev port).
- **REST** (`/api/pa/*`): thin wrappers over the same tools as MCP (`executeTool` parses with the same zod shapes), so validation is identical. Errors: 400 `{error, errors[{field, reason}]}`, 404 Not found.
- **Admin view-as**: header `X-PA-View-As: <userId>` (set from Settings → Users). GET only; any write or chat returns 403. Users are told on onboarding and in Settings.
- **Onboarding**: a user with `onboarded_at` null picks a template (Work / Startup / Personal / Blank) → empty projects. Users created before 0004 are marked onboarded.
- **Chat**: `POST /api/pa/chat` (SSE). Model `claude-sonnet-5-5`; `claude-opus-5-5` when the message is a restructure (merge / split / move / reorganise, or the Chinese equivalents). The tool loop runs in the Worker. Every tool runs directly, deletes, merges and moves included; there is no Confirm step (FEA-030). Deletes are undone with the restore_* tools. Key: `ANTHROPIC_API_KEY` secret. Cost is recorded per user per month in `chat_usage` (micro-USD); non-admins stop at **US$5/month** (`MONTHLY_CAP_MICRO_USD` in `chat.ts`), admin unlimited. `GET /api/pa/chat/usage` shows the month so far.

### Phase 3 go-live (manual, Steven)

1. Google console → the OAuth client → Authorized redirect URIs: add `https://agenlytics.ai/pa/login/callback` and `http://localhost:5173/pa/login/callback`.
2. `npm run pa:migrate:remote` (applies 0004).
3. `npm run build && npm run deploy` (`/pa/*` is in `run_worker_first`). `ANTHROPIC_API_KEY` is already a prod secret.
4. Done-when: on desktop and phone — search finds an item, edit it inline, ask the chat to move a feature and to merge two requirements (runs directly, no Confirm card), open an Outbox draft in the email app.

## Agent platform + pa-inbox (phase 4)

Sub agents run in a Docker container on the laptop with the laptop's Claude subscription. They never send email and never connect to a company system.

| What | Where |
| --- | --- |
| Registry + tokens | `agents` table (0005 adds `last_error`, `created_at`, unique `token_hash`). Settings → Agents: add, enable/disable, target, issue / replace / revoke token. The token (`agt_…`) is shown once; only its SHA-256 is stored. REST: `POST /api/pa/agents`, `PATCH /agents/:id`, `POST|DELETE /agents/:id/token` |
| Agent endpoint | `POST /agent-mcp` with `Authorization: Bearer agt_…` (`src/worker/pa/agents.ts`; routed in `withOAuth` before the OAuth provider). Every call updates `last_seen` (Settings shows Online for 5 minutes) |
| Agent tool set | `get_my_tasks(agent)`, `get_task_context(id)`, `complete_task(id, result, status)`, `report_run(agent, error?)` + the non-destructive PA tools (`AGENT_PA_TOOLS`). No deletes, merges, moves, restores or `mark_draft_sent` — an email can't make an agent remove anything |
| Failures | `complete_task(failed)` → `last_error` on the record (website shows it); no retry — set `agent` again to re-queue. Runs without a record (an email) → `report_run(error)` → shown under the agent in Settings |
| Definitions | `.claude/agents/<name>.md` (role + trigger) and `.claude/skills/<skill>/SKILL.md` (rules). pa-inbox → skill `inbox-triage` |
| Container | `agents/` — `scheduler.mjs` (loop), `lib/gmail.mjs`, `lib/claude.mjs`, `lib/mcp-client.mjs`, `consent.mjs`, `Dockerfile`, `compose.yaml`, `.env.example`. Tests: `npm run test:agents` |
| New shared tool | `add_attachment(target, file_name, link, summary)` — reference only (MCP, chat and agents) |

### How the scheduler works

- On start it processes everything pending, then every 60 s, one run at a time. Agents = every `PA_TOKEN_<NAME>` in `.env` (`PA_TOKEN_PA_INBOX` → pa-inbox). An agent switched off in Settings is skipped (the server also returns no tasks).
- **Record tasks** (phase 5 agents): each pending record → one `claude -p --agent <name>` run; the agent calls `complete_task`; a crash or timeout (10 min) is recorded as failed.
- **pa-inbox**: the scheduler — not Claude — reads the PA Gmail (`in:inbox is:unread`, minus the done / failed labels, oldest first, so a backlog after the laptop was off is processed in order).
  - Sender must be in `PA_ALLOWED_SENDERS` **and** authenticated by Gmail (DMARC pass, or DKIM / SPF pass for the From domain, read from Gmail's own `Authentication-Results`). Anything else stays unread and unlabelled; nothing is written.
  - The body (plain text, or HTML converted) and image parts (inline or attached — screenshots) go to a run folder in memory as `email.md` + `image-NN.*`. Other attachments are listed by name only and never downloaded.
  - Claude runs with the pa-inbox agent: only the Agentlytics MCP (agent token), built-in tools Read + Skill, Read allowed in the run folder only, `dontAsk` permissions, and an environment without Gmail secrets.
  - Success → mark read + label `agentlytics/done`. Failure → mark read + label `agentlytics/failed` + `report_run(error)`. No retry: to retry, remove the label and mark it unread.
- Logs: `docker compose logs -f` (from `agents/`).

### Phase 4 go-live (manual, Steven)

1. **Gmail API, personal GCP project** (not `agenlytics-labs` — its consent screen is shared by six apps and in Testing mode, where refresh tokens expire after 7 days):
   - console.cloud.google.com → new project (e.g. `agentlytics-pa-gmail`) → APIs & Services → enable **Gmail API**.
   - OAuth consent screen → External → add scope `.../auth/gmail.modify` → **Publish app** (In production; unverified is fine for personal use — Google shows an "unverified app" warning once).
   - Credentials → Create OAuth client → **Desktop app** → copy the client id + secret into `agents/.env` (`cp agents/.env.example agents/.env`).
2. `node agents/consent.mjs` → sign in as **schen0678pa@gmail.com** → it writes `GMAIL_REFRESH_TOKEN` into `agents/.env` (it refuses any other account).
3. `npm run pa:migrate:remote` (applies 0005) → `npm run build && npm run deploy` (`/agent-mcp` is in `run_worker_first`).
4. agenlytics.ai → Settings → Agents → Add agent `pa-inbox`, target `laptop` → copy the token into `PA_TOKEN_PA_INBOX`.
5. `claude setup-token` on the laptop → `CLAUDE_CODE_OAUTH_TOKEN` (subscription, not API billing). Set `PA_ALLOWED_SENDERS` to your own addresses.
6. Docker Desktop running → `cd agents && docker compose up -d --build` → `docker compose logs -f` shows `agentlytics scheduler: pa-inbox → https://agenlytics.ai`. Settings shows pa-inbox Online.
7. Done-when: forward an email ("please submit the report by 3pm") to schen0678pa@gmail.com → within 2 minutes an open action appears under the right project, and the email is read + labelled `agentlytics/done`. Also: a mail from another address stays unread; stop the container, forward two mails, start it → both are filed.

Local test: `npm run dev`, `PA_URL=http://host.docker.internal:5173` in `agents/.env`, an agent token from local Settings.

## Agent template (REQ-006 phase 1, FEA-057)

Every agent is defined by exactly seven fields: `role`, `triggers`, `memory`, `inputs`, `outputs`, `boundaries`, `approved_skills` (`schemas/agent.schema.json`, stored in `agents.definition_yaml`). Any other field is refused; `POST /api/pa/agents` requires `definition_yaml`, and `PATCH` validates it and refuses any change to `approved_skills` (those go through skill approval, below). Each agent has one `agent_memory` row (its domain memory, `points: []` to start), created with the agent. `GET /api/pa/agents/:id` returns the definition and memory; Settings → Agents shows them.

Definitions live in `pa/agents/<name>.yaml` (solar-expert, pa-inbox, email-drafter, req-tidier). To create or back-fill one (idempotent; never overwrites an existing definition, issues no token):

```bash
node scripts/pa-define-agent.mjs pa/agents/solar-expert.yaml --user steven --description "Solar Domain Expert" [--remote]
```

req-tidier is not registered in production yet: when it is, paste `pa/agents/req-tidier.yaml` into the Add agent form (or run the script, then issue its token in Settings).

## Skill approval (REQ-006 phase 2, FEA-058)

A skill joins an agent's `approved_skills` only when Steven approves it. Code: `src/worker/pa/skills.ts`; tables `skill_proposals` and `skill_rejections` (migration 0009); proposal fields in `schemas/skill-proposal.schema.json` (name, what_it_does, inputs, outputs, boundaries, example).

| Step | Who | How |
| --- | --- | --- |
| Propose | Agent | `/agent-mcp` tool `propose_skill` (kind `new`, or `change` for an approved skill; `missing_note` = the request that showed the gap). `get_my_skills` lists approved, waiting and rejected names |
| Approve | Steven | Settings → Agents → Skills → Approve (`POST /api/pa/agents/:id/skills/proposals/:pid/approve`). Adds `{name, approved_on}` (today, Australia/Sydney) to the definition; for a change, replaces the date and the stored spec |
| Reject | Steven | Reject (`…/reject`). Deletes the proposal; the name is blocked for that agent until Allow resubmission (`DELETE /api/pa/agents/:id/skills/rejections/:name`) |
| Remove | Steven | Remove (`DELETE /api/pa/agents/:id/skills/:name`) |

- Agent tokens have no approve, reject or remove tool; admin view-as is read-only; the `/mcp` and chat tool set is unchanged (FEA-030, `test/pa/tool-defs.test.ts`).
- Run-time gate: the container scheduler reads `skills:` from `.claude/agents/<name>.md` and compares it with `get_my_skills`. Any skill not approved → no Claude run; pending tasks are failed with "Missing skill: … not approved", the reason shows under the agent in Settings, and pa-inbox leaves emails unread until the skill is approved. Phase 3 calls `assertSkillApproved` before any in-Worker agent turn.
- An agent asked for work outside its approved skills does nothing else: it calls `propose_skill` with a `missing_note` and ends the task as failed ("Missing skill: <name>, proposal filed").

## @mention in the Talk and the agent knowledge base (REQ-006 phase 3, FEA-059)

- **One Talk.** Agents have no chat window of their own. In the website chat, `@Solar Expert ...` (or `@Solar Domain Expert`, `@solar-expert`) makes that agent answer the turn instead of the assistant (`src/worker/pa/talk.ts`, `runAgentTurn`). Typing `@` lists enabled agents that have a seven-field definition. A switched-off agent replies that it is off.
- **What the agent may do.** Built-in, no skill needed: answer, search the web (`web_search_20260209`, at most 5 searches per turn) and update its knowledge base (`remember`). Output formats (customer sheet, guide) go through `run_skill`, which calls `assertSkillApproved`; when refused the agent does nothing else and files a proposal (`propose_skill`). It gets no PA write tools, no email, no drafts.
- **Knowledge base.** `agent_memory.points_yaml` (`point`, `from`, `link`). Research points must carry their source link; every point passes the sensitive-data check; duplicates are skipped; the newest 300 are kept. Settings -> Agents -> Knowledge base lists them. To clear one agent's base: `npx wrangler d1 execute agentlytics --remote --command "UPDATE agent_memory SET points_yaml = 'points: []' WHERE agent_id = <id>"`.
- **No @mention.** No agent speaks. When Steven states solar facts, the assistant's own Sonnet call adds them silently with the chat-only `note_for_agent` tool (`from: Steven in the Talk, <date>`). The tool is not in `PA_TOOLS`, so the MCP tool definitions stay unchanged.
- **Web search.** On by default. Set the Worker variable `PA_WEB_SEARCH=off` to turn it off; the agent also drops the tool by itself if the API rejects it. Without search, research answers say that live search is off.
- **Cost.** Agent turns use the paid API (Sonnet) and count toward the chat usage figure, web searches at US$10 per 1,000.

## Customer communication sheet (REQ-006 phase 4, FEA-060)

Skill 1 of the Solar Domain Expert: `customer-sheet`. Code `src/worker/pa/sheets.ts`; table `customer_sheets` (migration 0010, one live sheet per user + agent + normalised customer name, soft delete); fields in `schemas/customer-sheet.schema.json` (8 sections of items `{topic, point?, status confirmed|unknown, question?, from, date}` + `open_questions`).

- **Approval.** File the proposal once (idempotent, never approves): `node scripts/pa-propose-customer-sheet.mjs --user steven [--remote]`. Steven approves it in Settings -> Agents -> Solar Domain Expert -> Skills. Until then every agent write is refused with "Missing skill" (`assertSkillApproved` in `applySheetUpdate`).
- **Inputs.** Website chat without @mention: the assistant calls the chat-only tool `update_customer_sheet` (listed in its prompt only once the skill is approved) and says nothing about it; no agent speaks. `@Solar Expert ...`: the agent records facts with `run_skill` (skill `customer-sheet`, `sheet`). PA Gmail: pa-inbox calls the `/agent-mcp` tool `update_customer_sheet` with `source` email or call summary (`inbox-triage` rule 7). The `/mcp` tool set is unchanged.
- **Merge.** Items match by section + topic; newer input replaces, unknown becomes confirmed when the fact arrives, an agent never turns a confirmed item back to unknown. Every text passes the sensitive-data check; email addresses are refused (decision makers are roles).
- **Website.** Customers (`/assistant/customers`): list, sheet detail, Edit (items Steven changes are marked "Steven (edited)"), Delete, and the open-questions questionnaire with Copy and Create Outbox draft (Steven enters the customer's address; the draft waits in the Outbox, never sent). REST: `GET /api/pa/sheets`, `GET|PUT|DELETE /api/pa/sheets/:id`, `POST /api/pa/sheets/:id/draft`.

## Pre-sale guide and co-review (REQ-006 phase 5, FEA-061)

Skill 2 of the Solar Domain Expert: `presale-guide`. Code `src/worker/pa/guides.ts`; table `presale_guides` (migration 0011, one live guide per customer sheet, regenerating replaces it, soft delete); fields in `schemas/presale-guide.schema.json` (`customer, format web|word, situation, scenario, solution, benefits[{area savings|backup|peak-demand|sustainability|other, point, basis sheet|memory|steven|assumption}], assumptions, questions_to_confirm, sources, date`).

- **Approval.** File the proposal once (idempotent, never approves): `node scripts/pa-propose-presale-guide.mjs --user steven [--remote]`. Steven approves it in Settings -> Agents -> Solar Domain Expert -> Skills. The guide needs a customer sheet, so `customer-sheet` must be approved too.
- **How Steven asks.** `@Solar Expert prepare the pre-sale guide for <customer> as a web page` (or `as Word`). The agent calls `get_guide_inputs` (sheet, questionnaire, knowledge base) and then `run_skill` with `guide`; both are gated. Without an @mention the assistant replies with that message for Steven to send and never writes a guide itself.
- **Guard.** `checkGuideFigures`: prices, per-kWh rates, payback, saving percentages and contract terms (warranty / PPA / lease years) are refused unless Steven gave that exact figure in his message (benefit basis `steven`); money amounts and percentages may also repeat a confirmed fact from the customer's own sheet. A benefit with basis `assumption` needs the assumptions list. Every text passes the sensitive-data check. Unknown sheet items are appended to `questions_to_confirm`.
- **Website.** `/assistant/customers/:id/guide` (`:id` = the sheet): the guide with a basis badge per benefit (assumptions amber), a "Draft for Steven, not sent" line, Download Word (built in the browser with `docx`, nothing uploaded) and Delete. REST: `GET /api/pa/guides`, `GET|DELETE /api/pa/guides/:id`, `GET /api/pa/sheets/:id/guide`. There is no send or draft route.

**Co-review** (`src/worker/pa/coreview.ts`, table `review_flags`). When an agent token (`/agent-mcp`, e.g. pa-inbox) creates an action or a requirement, or changes one's title, summary or detail, `withOAuth` schedules `coReview` with `ctx.waitUntil` after the write has succeeded. It skips items that are not about solar (keyword prefilter plus customer-sheet names), skips when solar-expert is missing, off, or has no knowledge-base points from Steven, and otherwise makes one Claude call (`DEFAULT_MODEL`, max 1,000 tokens, recorded in `chat_usage`). A conflict with an earlier decision is stored as an open flag (reason + the decision quoted), shown with `get_node` / `list_actions` (`review_flags`) and on the Actions page and requirement page in amber. The item itself is never changed. Only Steven dismisses a flag (`POST /api/pa/flags/:id/dismiss`; `GET /api/pa/flags?status=open|dismissed|all`). Steven's own writes (chat, `/mcp`, website) are not reviewed. No API key configured = no review.

## Backup = D1 Time Travel (point-in-time recovery)

Time Travel is always on for D1 (30 days on the paid plan, 7 on free). There is no change log — use this to undo an overwrite mistake.

```bash
npx wrangler d1 time-travel info agentlytics                       # current bookmark
npx wrangler d1 time-travel restore agentlytics --timestamp=2026-11-30T09:00:00+10:00
```

A restore rewinds the **whole** database. Note: `wrangler d1 export` does not support databases with virtual tables (the FTS5 `search_fts` table), so Time Travel is the backup.

## Retiring the old assistant tables

The old voice assistant stored `projects`, `features`, `todos` in the `pa` database. To remove them:

```bash
mkdir -p backups
for t in projects features todos; do
  npx wrangler d1 export pa --remote --table=$t --output=backups/old-assistant-$t.sql
done
npx wrangler d1 execute pa --remote --file=migrations/drop-old-assistant.sql
```

`backups/` is gitignored.
