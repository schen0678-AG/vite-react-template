# phase-1.md — Data layer and read tools

> **Amended by phase-2.5.md.** Implemented as written; phase 2.5 re-verifies and fixes it for the current overview (no company integrations, PA Gmail, Outbox). Where this file and overview.md differ, overview.md wins.

Read overview.md first. This phase builds the database, schema validation and the read-only MCP tools, then connects them to Claude.

## Goal

Claude can connect to Agentlytics as a custom connector and read Steven's projects.

## Scope

1. **D1 tables**: nodes, actions, users, counters, attachments, contacts, drafts, agents, settings — exactly as in overview.md section 4. Every table has user\_id. Add indexes on (user\_id, parent\_id), (user\_id, code), (user\_id, agent, agent\_status).
2. **Full-text search**: an FTS5 virtual table over nodes and actions (code, title, summary, detail\_yaml text), kept in sync on every write.
3. **Code generator**: server-side function that increments counters per (user\_id, type) inside a transaction and returns PRJ / REQ / FEA / ACT codes. Codes are never reused.
4. **Schema validation**: JSON Schemas for project, requirement, feature, action and context, stored in the repo under /schemas. A single validate(type, yaml) function parses YAML and returns field-level errors. Unknown fields are rejected.
5. **Seed data**: one admin user (Steven) and the 10 projects with their context from overview.md section 7.
6. **MCP server** on Cloudflare Workers (remote MCP, Streamable HTTP) with these read tools:

| Tool | Input | Output |
| --- | --- | --- |
| get\_instructions | none | Operating manual (Markdown) maintained in the repo: classification rules, confirmation rules, schema summary, read-summary-first rule |
| get\_context | none | Projects with context; open actions; proposed requirements; 10 most recently updated nodes |
| search | text, type? , include\_closed? | Grouped matches with code, title, summary, status, project |
| get\_node | id or code | All fields; children summaries; attachment references |
| list\_actions | project\_id?, include\_done? | Open actions sorted by priority |

7. **MCP instructions field**: tells Claude to call get\_instructions and get\_context at the start of every conversation and report the state in two or three sentences.
8. **Temporary auth**: a single static bearer token for Steven (replaced by OAuth in phase 2).

## Out of scope

Write tools, OAuth, multi-user, website, agents.

## Rules

- Read tools return title and summary by default; YAML only from get\_node.
- All queries filter by the user\_id resolved from the token; no tool accepts user\_id as input. Enable D1 point-in-time recovery from day one as the backup for overwrite mistakes.

## Test scenarios

- Given the seed data, when Claude calls get\_context, then it lists the 10 projects with their context.
- Given a node with code REQ-001, when get\_node is called with "REQ-001", then the full node is returned.
- Given invalid YAML for a requirement (unknown field), when validate runs, then it returns an error naming the field.
- Given two concurrent code requests, when both complete, then they receive different codes.

## Done when

In Claude, with Agentlytics added as a custom connector, asking "what projects do I have?" returns the 10 projects.
