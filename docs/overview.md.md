# overview.md — Agentlytics Personal Assistant

Read this file at the start of every phase. It defines the principles, data model, schemas and naming that all phases must follow. It is a reference, not a task list.

## 1. Product

Agentlytics is an agent-first personal assistant. It stores structured data, exposes MCP tools and serves a simple website. Understanding, classifying and drafting are done by Claude (subscription) and a few local sub agents.

Two input channels only:

1. Conversation in Claude (web / mobile / voice), reading and writing through MCP.
2. Emails or screenshots that Steven forwards to the **PA Gmail** (`schen0678pa@gmail.com`, a personal Google account), processed by the pa-inbox agent.

The only paid API usage is the website's built-in chat assistant (Claude API).

## 2. Principles

- **Simple**: two data lines only — Project → Requirement → Feature, and Actions. New capabilities are added as new sub agents, never by changing the core.
- **No history**: no change log. Updates overwrite with the latest version. D1 point-in-time recovery is enabled as a backup (a backup, not a change log).
- **Strict structure**: every YAML field is validated server-side against a JSON Schema.
- **No interruptions**: no push notifications, reminders or calendar integration.
- **No company integrations**: Agentlytics, its website and its agents never connect to any company system — no Power Automate, Microsoft Graph, Entra app registrations, Exchange mailboxes or SharePoint / OneDrive uploads. Company content enters only when Steven forwards it to the PA Gmail or pastes it into a chat, and only distilled points and links (as plain text) are stored — never confidential data or PII. Steven forwards only what company policy allows.
- **Drafts only**: agents never send emails or implement code. Every email draft goes to the **Outbox** (a website page): Steven opens it in his own default email client (a `mailto:` link or a downloaded `.eml` that opens as an unsent draft), sends it himself, then marks it sent. Agents are sandboxed: they can reach only Agentlytics MCP and the services their task needs (for pa-inbox, the PA Gmail), never other files or databases on the host machine.
- **Output language**: all code, docs and outgoing emails are in English. User input may be Chinese or mixed.

## 3. Architecture

| Component | Runs on | Role |
| --- | --- | --- |
| MCP server + website | Cloudflare Workers | Tools, web UI, OAuth |
| Database | Cloudflare D1 | All structured data |
| Agent container | Docker (Linux) on the work laptop | Runs sub agents with the laptop's Claude subscription |
| PA Gmail | Personal Google account `schen0678pa@gmail.com` | Second input channel; read by pa-inbox through the Gmail API. Forwarded attachments stay here |
| Outbox | Website page | Ready email drafts; open in the default email client or download as .eml; Steven sends them himself |
| Plan viewer | Website page `/plans/REQ-xxx` | HTML review docs from plan-writer, with download |

## 4. Data model

### nodes (project / requirement / feature)

| Field | Notes |
| --- | --- |
| id, user\_id | Primary key, owner |
| code | Permanent: PRJ-001 / REQ-001 / FEA-001 |
| parent\_id | Null for projects |
| type | project / requirement / feature |
| title, summary | Summary is 1–2 sentences, used for browsing, search, classification |
| detail\_yaml | Validated by schema |
| status | requirement/feature: proposed / active / implemented; project: active / parked |
| impl | requirement/feature: new / change |
| agent | Sub agent to handle it; null = no trigger |
| agent\_status | pending / done / failed; last\_error holds a one-line reason on failure |
| tidied\_hash | Content hash after req-tidier ran |
| sort\_order, updated\_at |  |

### actions

| Field | Notes |
| --- | --- |
| id, user\_id, code | code = ACT-001 |
| title, summary |  |
| owner | Default "me" |
| assignee | Nullable |
| priority | high / normal / low, default normal |
| status | open / done |
| related\_node\_id | Nullable link to a requirement or feature |
| detail\_yaml | notes, source\_link, recipients, trigger |
| agent, agent\_status, updated\_at | Same as nodes |

### Other tables

| Table | Fields |
| --- | --- |
| users | id, email, name, role (admin / user) |
| counters | user\_id, type, next\_number |
| attachments | id, user\_id, node\_id or action\_id, file\_name, link (Gmail message link or a link Steven pasted), summary (reference only; contents never read or copied) |
| contacts | id, user\_id, name, email, group, role, default\_field (to / cc / none), card (≤ \~300 chars) |
| drafts (the Outbox) | id, user\_id, action\_id (nullable: a chat draft needs no action), to, cc, subject, body, status (ready / sent), created\_at, updated\_at, sent\_at, deleted\_at. One live draft per action, latest text only |
| plan\_docs | id, user\_id, node\_id (requirement), md, html, updated\_at (latest only; created in phase 5) |
| agents | id, user\_id, name, target, description, enabled, token\_hash, last\_seen |
| settings | user\_id, writing\_style |

### Rules

- Codes are generated by the server, unique per user, never reused or renumbered; moving a node keeps its code. All deletes are soft deletes: set deleted\_at, never remove rows; every query excludes deleted rows by default; restore clears the flag. Applies to nodes, actions, contacts and attachment references.
- A requirement maps to one implementation document and holds 3–5 features.
- proposed = someone else's idea awaiting Steven's decision (accept → active, reject → delete). implemented = closed, hidden by default.
- context entries attach to the most specific relevant node, max \~5 per node; outdated entries are rewritten or deleted.
- Attachments are never stored or read: they stay in the PA Gmail (or wherever Steven keeps them); Agentlytics stores references only.
- Drafts: marking a draft sent also marks its linked action done. Agentlytics never sends email.

## 5. YAML schemas

| Schema | Fields |
| --- | --- |
| project | context, repo |
| requirement | description, test\_scenarios, context, links, proposal (proposed\_by, options, preference — only when proposed) |
| feature | description, test\_scenarios, context, links |
| action | notes, source\_link, recipients, trigger |
| context (shared) | point, from, link |

test\_scenarios is a list of {given, when, then}. Unknown fields are rejected. Validation errors name the field and the reason.

## 6. Classification rules (all channels)

1. Read the project list with each project's context; pick the best fit, or create a new project with a context if none fits (no confirmation).
2. A clear request to do something → action.
3. Someone's idea or options → requirement with status proposed.
4. Background information → context on the most relevant node.
5. Existing related content: add if no conflict; overwrite with the latest if it conflicts.
6. Needs an email reply → action with agent = email-drafter. Key points discussed with a person (e.g. an account mapping discussion) → a one- or two-sentence update to that contact's card, used only as a reference of past exchanges. Cards come only from chat and PA Gmail input, never from drafts or sent mail.

Confirmation: none. Everything writes directly, deletes, merges and restructures included (changed by FEA-030, Dec 2026). Deletes are soft and undone with restore_*; merges cannot be undone automatically. Sub agents never ask.

## 7. Initial projects

| Project | Context |
| --- | --- |
| UP Power | C&I solar + battery business |
| Smart Home | Personal smart home project |
| Data Migration Toolkit | Multi-agent data migration testing |
| Self-serve Data Analytics | Automated data presentation |
| Data Integration Proof of Concept | Everything related to CBS project integration |
| Finance Data Mapping Tool | Translating between new and old entities |
| Personal Assistant | This product |
| Multi-agent Supply Chain Management | Agent portal: a dozen agents, each linked to its own work |
| Nebulas Energy | Zoho-related sales, procurement and cost |
| Marketing Agent | Agent-driven marketing |

## 8. Phases

| Phase | Scope | Done when |
| --- | --- | --- |
| 1 | Data layer + read tools | Claude can list the 10 projects through MCP |
| 2 | Auth + write tools | One sentence in Claude creates a requirement |
| 2.5 | Re-verify and fix phases 1–2 for this design: no company integrations, PA Gmail, Outbox tools | "Draft an email to …" in Claude puts a draft in the Outbox with a link that opens it in the email client |
| 3 | Website + chat assistant | Steven can find, edit and restructure everything on the web |
| 4 | Agent platform + pa-inbox | An email forwarded to the PA Gmail becomes an action or requirement |
| 5 | email-drafter, req-tidier, plan-writer | A draft appears in the Outbox and opens in the email client; a requirement gets tidied; an MD + HTML plan is generated |

Start a phase only after the previous one passes its done-when check. Each phase is built in a fresh session that reads only this file and that phase's file, so every phase file is self-contained.
