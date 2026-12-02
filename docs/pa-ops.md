# Agentlytics PA — operations

Phase 1: data layer + read tools. Phase 2: OAuth, per-user isolation, write tools. Phase 2.5: Outbox draft tools, PA Gmail wording, no company integrations. Phase 3: website (`/assistant/*`, `/plans/REQ-xxx`) + chat assistant. See `overview.md.md` and `phase-N.md.md`.

Agentlytics connects to no company system. Input is chat plus the PA Gmail (`schen0678pa@gmail.com`, an input mailbox — not a user; Steven signs in as `schen0678@gmail.com`). Agentlytics never sends email.

## Pieces

| What | Where |
| --- | --- |
| D1 database | `agentlytics` (binding `PA_DB`), id `fa0d142a-25f9-4550-8321-9f591f11667f` |
| Schema + seed | `pa/migrations/0001_init.sql`, `0002_seed.sql`, `0003_outbox.sql` (drafts rebuilt: nullable action_id, status, sent_at, deleted_at), `0004_phase3.sql` (`plan_docs`, `chat_usage`, `users.onboarded_at`) — wrangler D1 migrations; never edit an applied one |
| JSON Schemas | `schemas/*.schema.json` |
| Worker code | `src/worker/pa/` — `tools.ts` (the tool registry, shared by MCP and the chat), `mcp.ts` (MCP server over the registry), `web.ts` (website REST API `/api/pa/*`), `session.ts` (website login + cookie), `chat.ts` (chat assistant), `queries.ts` (reads), `writes.ts` (writes), `validate.ts`, `sensitive.ts` (PII check), `codes.ts`, `outbox.ts` (mailto / .eml builders), `oauth.ts` (OAuth + consent + Google sign-in), `instructions.md` (operating manual) |
| OAuth storage | KV namespace bound as `OAUTH_KV` (clients, grants, hashed tokens — managed by `@cloudflare/workers-oauth-provider`) |
| Website | `src/react-app/pa/` — `PaApp.tsx` (shell, routes), `pages/`, `components/` (DetailFields, ChatPanel, SearchBox), `ui/` (shadcn-style primitives); tokens under `.pa` in `src/react-app/index.css` |
| Tests | `test/pa/phase1.test.ts`, `phase2.test.ts`, `phase2_5.test.ts`, `phase3.test.ts` (REST, view-as, .eml, chat loop with a scripted model, cap, onboarding) — `npm test` (workerd, fresh local D1; tokens issued through the real OAuth code flow) |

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
- **Chat**: `POST /api/pa/chat` (SSE). Model `claude-sonnet-5-5`; `claude-opus-5-5` when the message is a restructure (merge / split / move / reorganise, or the Chinese equivalents). The tool loop runs in the Worker. `delete_*`, `merge_nodes` and more than 2 moves in one turn are **not run**; the page shows Confirm, which calls `POST /api/pa/chat/confirm`. Key: `ANTHROPIC_API_KEY` secret. Cost is recorded per user per month in `chat_usage` (micro-USD); non-admins stop at **US$5/month** (`MONTHLY_CAP_MICRO_USD` in `chat.ts`), admin unlimited. `GET /api/pa/chat/usage` shows the month so far.

### Phase 3 go-live (manual, Steven)

1. Google console → the OAuth client → Authorized redirect URIs: add `https://agenlytics.ai/pa/login/callback` and `http://localhost:5173/pa/login/callback`.
2. `npm run pa:migrate:remote` (applies 0004).
3. `npm run build && npm run deploy` (`/pa/*` is in `run_worker_first`). `ANTHROPIC_API_KEY` is already a prod secret.
4. Done-when: on desktop and phone — search finds an item, edit it inline, ask the chat to move a feature and to merge two requirements (Confirm card), open an Outbox draft in the email app.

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
