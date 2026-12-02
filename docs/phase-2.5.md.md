# phase-2.5.md — Re-verify and fix phases 1–2 for the current design

Read overview.md first. Phases 1 and 2 are already implemented (code in `src/worker/pa/`, migrations in `pa/migrations/`, tests in `test/pa/`). The design has since changed: **no company integrations**, the second input channel is the **PA Gmail** (`schen0678pa@gmail.com`), and email drafts go to an **Outbox** that Steven sends from his own email client. This phase audits the phase 1–2 code against the current overview, fixes every gap, and adds the Outbox data and MCP tools.

## Goal

The phase 1–2 system matches overview.md exactly, and Steven can say "draft an email to …" in Claude and get a draft in the Outbox with a link that opens it in his default email client.

## Part A — Verify (check each item; fix anything that differs)

| Area | Expected |
| --- | --- |
| Schema | Every table and field in overview.md section 4 exists, including the new drafts fields (action\_id nullable, status, created\_at, sent\_at, deleted\_at). Indexes on (user\_id, parent\_id), (user\_id, code), (user\_id, agent, agent\_status) |
| Isolation | No tool accepts user\_id; every query and write filters by the token's user; another user's id or code answers "Not found" |
| Soft deletes | Deletes set deleted\_at; reads exclude deleted rows; restore tools exist for nodes, actions and (new) drafts |
| Auth | OAuth only (no static token); only pre-registered users in `users` can sign in. The PA Gmail is an input mailbox, **not** a user — Steven still signs in as `schen0678@gmail.com` |
| Write checks | Schema validation with field-named errors; >5 features warning; sensitive-data check on every text field |
| Wording | The operating manual (`instructions.md`), `SERVER_INSTRUCTIONS`, tool descriptions and error messages never mention Steven PA, Exchange, Outlook drafts, OneDrive, SharePoint, Graph or Power Automate, except to say Agentlytics doesn't connect to them |

## Part B — Fix and add

1. **Migration `pa/migrations/0003_outbox.sql`** (never edit an applied migration). SQLite can't drop NOT NULL, so rebuild drafts: create `drafts_new` with id, user\_id, action\_id (nullable), to, cc, subject, body, status (`ready` / `sent`, CHECK, default ready), created\_at, updated\_at, sent\_at, deleted\_at; copy existing rows; drop and rename; add a partial unique index on (user\_id, action\_id) WHERE action\_id IS NOT NULL AND deleted\_at IS NULL, and an index on (user\_id, status).
2. **`src/worker/pa/outbox.ts`** (pure functions, no I/O):
   - `buildMailto(draft)`: `mailto:` + comma-joined To + `?cc=&subject=&body=` with `encodeURIComponent`, line breaks as `%0D%0A`. Return null when longer than \~1,900 characters (Outlook truncates long mailto links); the caller then points to the .eml download.
   - `buildEml(draft)`: RFC 5322 text with CRLF line endings: `To`, `Cc`, `Subject` (RFC 2047 UTF-8 encoded when not ASCII), `X-Unsent: 1` (opens as an editable unsent draft in Outlook / Apple Mail), `MIME-Version: 1.0`, `Content-Type: text/plain; charset=utf-8`, `Content-Transfer-Encoding: base64`. **No From header** — the email client fills in Steven's own account.
3. **Draft writes** in `writes.ts` (reuse `WriteError`, `findAction`, the text/sensitive checks and `now()`):
   - `saveDraft({action_id?, to, cc?, subject, body})`: to / cc are comma-separated email addresses, each validated (errors name `to[1]`, `cc[0]`); subject and body required; body ≤ 20,000 characters; sensitive check on subject and body. With action\_id: the action must be the user's; upsert the one live draft for that action (latest text only) and reset status to ready. Without action\_id: insert a new chat draft.
   - `markDraftSent(id)`: status sent, sent\_at now; if linked, the action's status becomes done in the same `db.batch`.
   - `deleteDraft(id)` (discard, soft) and `restoreDraft(id)`.
4. **Draft reads** in `queries.ts`: `listDrafts(status?)` newest first with to, subject, a short body preview and `mailto`; `getDraft(id)` with the full body and `mailto`.
5. **MCP tools** in `mcp.ts`:

| Tool | Input | Behaviour |
| --- | --- | --- |
| save\_draft | action\_id?, to, cc?, subject, body | Validates, saves to the Outbox, returns the draft and its mailto link (Claude shows it as a clickable link) |
| list\_drafts | status? (ready / sent, default ready) | Outbox list |
| get\_draft | id | Full draft + mailto |
| mark\_draft\_sent | id | Draft sent; linked action done |
| delete\_draft / restore\_draft | id | Soft delete / undo |

   Annotations follow the existing WRITE / OVERWRITE / DESTRUCTIVE constants. Server version 0.2.5. `SERVER_INSTRUCTIONS` gains the draft rules.
6. **Wording fixes**:
   - `instructions.md`: replace "Steven PA" with "PA Gmail (schen0678pa@gmail.com)"; links are "links Steven pastes or Gmail message links", not OneDrive / SharePoint; add a **No company integrations** rule; add an **Outbox** section — Agentlytics never sends; "draft an email" → resolve recipients with get\_contacts → `save_draft` (English only, no prices, contract terms, figures or PII) → show the mailto link; when Steven says he sent it → `mark_draft_sent`.
   - `upsert_contact` description: cards come "from chat or PA Gmail input, never from drafts or sent mail".
   - `sensitive.ts` rejection reason: "… keep it in your own mailbox or files and store a distilled point or link instead" (no Outlook / OneDrive).
7. **Docs**: update `docs/pa-ops.md` (Outbox tools, migration 0003) and the PA section of `CLAUDE.md`.

## Out of scope

Website pages (the Outbox page and `.eml` download endpoint are phase 3), agents, Gmail API access (phase 4).

## Test scenarios

- Given an action, when save\_draft is called with it, then list\_drafts shows one ready draft whose mailto starts with `mailto:` and the To address; saving again for the same action overwrites it (still one draft).
- Given no action, when save\_draft is called, then a standalone chat draft is created.
- Given to = "not-an-email", when save\_draft runs, then it is rejected naming `to[0]`.
- Given a body containing a phone number, when save\_draft runs, then it is rejected naming `body`.
- Given a ready draft linked to an action, when mark\_draft\_sent runs, then the draft is sent and the action is done.
- Given a deleted draft, when restore\_draft runs, then it is back in the Outbox.
- Given user B, when B calls list\_drafts or mark\_draft\_sent on Steven's draft, then B sees nothing / gets not found.
- Given a Chinese subject, when buildEml runs, then lines end in CRLF, `X-Unsent: 1` is present, there is no From header, the subject is RFC 2047 encoded and the body decodes back to the original.
- Given a very long body, when buildMailto runs, then it returns null.
- Given the existing phase 1 and 2 tests, when run, then they all still pass.

## Done when

All phase 1 and 2 done-when checks still pass; in Claude, "draft an email to Ann about the testing delay" creates a draft in the Outbox and returns a link that opens it in the default email client; and a search of `src/worker/pa` and `docs` finds no company-integration references other than the "no company integrations" rule.
