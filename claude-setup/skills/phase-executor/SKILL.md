---
name: phase-executor
description: Execute the plan of one Agenlytics feature or requirement; refuses to start unless a ready plan doc from phase-planner is linked to it.
---

# Phase Executor

Use when Steven says something like "execute FEA-001", "执行 FEA-003", "run Phase 2" or gives a feature / requirement code to carry out. One run = one plan. Works the same in a local or a remote session, for any project, and for features and requirements alike.

## The Execution entry

Every node keeps **one** Execution entry: a `context` item with `from: execution` and `link` set to the plan doc. Each write replaces it (and any older `from: execution` item); there is never a second one. Always `get_node` first, then `update_node` with the full `detail_yaml` kept intact and only that item replaced.

```yaml
- point: "Execution <state> <YYYY-MM-DD>: <n>/<m> criteria met; branch <name>; commits <short hashes>; files <short list>; left: <what remains, or nothing>"
  from: execution
  link: "<plan doc link>"
```

`<state>` is `in progress`, `partial`, `executed` or `blocked`. A field that does not apply reads `none`. If the schema rejects the item, append the same line to the node's `summary` instead.

## Gate: no ready plan, no execution

1. Call the Agenlytics `get_node` tool with the code. If Steven named a phase but no code, find it with Agenlytics `search` and confirm the code with him in one line.
2. Look in the node's `detail_yaml` `links` for the entry written by phase-planner: `Plan: <plan doc link> (phase-planner, <date>, Ready|Draft)`.
3. Open that plan doc with the Claude Docs tools (load the docs skill or Docs guide first).
4. **Refuse to execute** and stop, telling Steven in one or two lines why, if:
   - there is no plan link on the node, or
   - the plan doc cannot be opened, or
   - the plan is not ready: the links entry says Draft, or the plan doc's Readiness line is none of `Ready for execution`, `Executed …` or `Partially executed …` (the last two mean a re-run of a plan already executed).
   Suggest running phase-planner first.

## Execute

5. **Mark in progress.** Write the Execution entry with state `in progress`, `0/<m>` (m = the number of acceptance criteria in the plan), so a run that stops early still shows on the node.
6. Follow the plan step by step, exactly as written. **Production:** never change, delete or deploy anything in production (live sites, production databases and data, cloud resources) unless the plan's Production impact line lists it; anything unlisted that would touch production is a block (step 7), even inside a risk:low feature. Do only what the plan lists; anything the plan does not cover goes to Steven as a question, not into the work. Note the branch, commit hashes and files changed as you go.
7. If something blocks a step, or the plan turns out to be wrong: first write the Execution entry with state `blocked`, what was done so far and what is left; then stop and ask Steven. Ask one short question at a time; he is often on his phone.
8. When done, check each acceptance criterion the plan names and note the evidence.

**Language:** everything produced is in English only: design docs, code, comments, diagrams, HTML, README, commit messages, and the execution notes written back to the node and the plan doc. This holds even when the source design doc, the plan or Steven's messages are in Chinese; translate, do not copy. Use another language only where a deliverable explicitly requires it. Before reporting back, scan the deliverables for CJK characters (regex `[一-鿿　-〿＀-￯]`) and fix any hits.

## Report back

9. **Node.** Write the final Execution entry: state `executed` when all m criteria pass, otherwise `partial` (or `blocked`), with branch, commits, files and what is left.
10. **Status.** When all m criteria pass, set the node's status to `implemented` (`update_node` with `status`), without asking. Otherwise leave the status as it is; never downgrade it.
11. **Plan doc.** Replace its Readiness line with `Executed <YYYY-MM-DD> - n of m criteria met` (all pass) or `Partially executed <YYYY-MM-DD> - n of m criteria met`. Add a `## Execution result` section at the end of the plan doc, or replace the one already there: state, each criterion with its evidence, branch, commits, files changed, what is left.
12. Tell Steven in chat (Chinese is fine), in two or three lines: what was done, which criteria passed, the status change (or why there was none), and anything left for him.
