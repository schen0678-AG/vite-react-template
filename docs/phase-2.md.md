# phase-2.md — Auth, isolation and write tools

> **Amended by phase-2.5.md.** Implemented as written; phase 2.5 re-verifies and fixes it for the current overview (no company integrations, PA Gmail, Outbox). Where this file and overview.md differ, overview.md wins.

Read overview.md first. This phase replaces the temporary token with OAuth, enforces per-user isolation and adds all write tools, so Agentlytics is fully usable from Claude.

## Goal

Steven can create, update, move and delete requirements, features, actions and contacts by talking to Claude.

## Scope

1. **OAuth 2.1** for the remote MCP server (Cloudflare workers-oauth-provider). The same login is reused by the website in phase 3. users.role = admin or user.
2. **Isolation**: every tool resolves user\_id from the token and adds it to every query and write. No tool accepts user\_id. Cross-user access returns not found.
3. **Write tools**:

| Tool | Input | Behaviour |
| --- | --- | --- |
| create\_node | parent\_id, type, title, summary, detail\_yaml, status?, impl? | Validates schema, assigns code, returns node |
| update\_node | id or code, fields to change | Validates, overwrites; no history |
| move\_node | id, new\_parent\_id | Code unchanged; parent type must be valid (feature under requirement, requirement under project) |
| delete\_node | id | Soft delete: sets deleted\_at on the node and its children; codes stay retired; restore\_node(id) clears the flag |
| merge\_nodes | source\_ids, target\_id, summary, detail\_yaml | Writes merged content to target, soft-deletes sources |
| create\_action / update\_action / delete\_action | action fields | Validates action schema; default owner "me", priority normal; delete is soft, restore\_action(id) undoes it |
| get\_contacts / upsert\_contact | name, email, group, role, default\_field, card | card limited to \~300 characters |

4. **Write-time checks**:
   - Schema validation on every write; errors name the field and reason.
   - A requirement with more than 5 features returns a warning (not an error).
   - A light sensitive-data check on text fields (phone numbers, ID numbers, account numbers): reject with a clear error.
5. **Operating manual update**: get\_instructions now includes the write rules: classification rules, overwrite instead of history, confirm only deletes and restructures.

## Out of scope

Website, chat assistant, agents.

## Test scenarios

- Given Steven says "add a requirement to UP Power to generate a website per customer", when Claude calls create\_node, then a REQ code is assigned under UP Power.
- Given a feature, when move\_node targets a project directly, then the move is rejected.
- Given a user B token, when B calls get\_node with Steven's REQ-001, then it returns not found.
- Given an action update without priority, when saved, then priority stays normal.
- Given detail\_yaml containing a phone number, when written, then the write is rejected.

## Done when

One sentence in Claude creates a correctly placed requirement, and a second user cannot see it.
