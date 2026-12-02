# phase-3.md — Website and chat assistant

Read overview.md first. This phase builds the website on the same Worker, using the same OAuth login and the same backend functions as the MCP tools.

## Goal

Steven can browse, search, edit and restructure everything on the web, either by direct editing or by talking to one chat assistant.

## Design system

- Modern, minimal, dark-first, conversation-centred, generous whitespace (style reference: Grok). Not a copy of any product.
- shadcn/ui + Tailwind; one font family, one spacing scale, one radius, neutral palette with a single accent colour.
- One set of components everywhere: card, list row, badge, inline editor. Codes (REQ-001), status and priority always use the same badge styles.
- Never show raw YAML. Every schema field renders as a readable block and edits as a form field.
- Avoid: gradient hero backgrounds, decorative icons and animation, dense dashboards, default template look.

## Pages

| Page | Content |
| --- | --- |
| Home | Chat assistant + short overview: open items per project, proposed requirements awaiting decision, recent updates |
| Projects | Project → requirement → feature, expandable. Detail shows description, test scenarios, context, links, attachment references, implementation doc link. Create / rename / edit context / delete projects |
| Actions | Open actions grouped by priority; one-click done; a failed agent task shows its last\_error on the action |
| Outbox | Ready email drafts (overview section 4 drafts table), newest first. Each draft: recipients, subject, readable body, and buttons **Open in email app** (`mailto:` link), **Download .eml**, **Copy**, **Mark sent** (also marks the linked action done), **Discard** (soft delete, restorable). Sent drafts are collapsed below. The website never sends email and never calls any company system |
| Plan viewer | `/plans/REQ-xxx`: renders the requirement's HTML plan from plan\_docs with a **Download HTML** button; shows "no plan yet" until phase 5 fills it |
| Settings | Contacts and groups, writing style, agents and online status, user management (admin only) |

## Features

1. **Global search** in the header, using the phase-1 FTS index. Results grouped by type with code, status badge and project. Closed items hidden unless "include completed" is ticked.
2. **Inline editing**: click any field to edit; list items (test scenarios, links) can be added, removed and reordered; nodes can be dragged to another project or requirement. Saves go through the same validation as MCP writes.
3. **Chat assistant** (the only agent visible to users):
   - Can create, read, update, delete, restructure and summarise, using the same backend tool functions as MCP.
   - Follows the classification and confirmation rules in overview.md section 6.
   - Model: Claude API. Default Sonnet; switch to Opus for multi-node restructures (merge, split, move many). The switch is invisible to the user.
   - Per-user high monthly usage cap; admin unlimited. API key only in a Worker secret.
4. **Multi-user**:
   - Onboarding: new users pick a template (Work projects / Startup or side business / Personal and family / Blank). Templates create empty projects only.
   - Admin can switch to view any user, read-only by default. Users are told that admin can view their content.

5. **Outbox delivery**: `GET /api/pa/drafts/:id.eml` (web login, own drafts only) returns the draft as `message/rfc822` with `Content-Disposition: attachment; filename="<subject>.eml"`, built by the existing `buildEml` (no From header, `X-Unsent: 1`, so it opens as an unsent draft in the default email client). Open in email app uses the existing `buildMailto`; when it returns null (too long), only the .eml button is shown. Mark sent / Discard / restore use the same backend functions as the MCP draft tools.

## Out of scope

Agents and their containers, automatic email drafting (phase 5), any connection to company systems.

## Test scenarios

- Given Steven types "bot" in search, when results load, then matching projects, requirements, features and actions appear grouped with codes.
- Given a requirement detail, when Steven edits a test scenario and saves, then the YAML is updated and validated without showing YAML.
- Given Steven tells the chat "move FEA-012 under REQ-004", when executed, then the feature moves and keeps its code.
- Given Steven asks the chat to merge two requirements, when the chat proposes the change, then nothing is written until he confirms.
- Given a normal user, when they open Settings, then user management is not visible.
- Given a ready draft in the Outbox, when Steven clicks Download .eml and opens the file, then his email client shows an unsent draft with To, Cc, subject and body filled in and his own account as sender.
- Given a ready draft linked to an action, when Steven clicks Mark sent, then the draft moves to Sent and the action is done.

## Done when

Steven can find any item by search, edit it inline, restructure projects through the chat assistant, and open any Outbox draft in his email client, on desktop and mobile.
