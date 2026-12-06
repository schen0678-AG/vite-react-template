---
name: phase-executor
description: Execute the plan of one Agenlytics feature or requirement; refuses to start unless a ready plan doc from phase-planner is linked to it.
---

# Phase Executor

Use when Steven says something like "execute FEA-001", "执行 FEA-003", "run Phase 2" or gives a feature / requirement code to carry out. One run = one plan. Works the same in a local or a remote session, for any project.

## Gate: no ready plan, no execution

1. Call the Agenlytics `get_node` tool with the code. If Steven named a phase but no code, find it with Agenlytics `search` and confirm the code with him in one line.
2. Look in the node's `detail_yaml` `links` for the entry written by phase-planner: `Plan: <plan doc link> (phase-planner, <date>, Ready|Draft)`.
3. Open that plan doc with the Claude Docs tools (load the docs skill or Docs guide first).
4. **Refuse to execute** and stop, telling Steven in one or two lines why, if:
   - there is no plan link on the node, or
   - the plan doc cannot be opened, or
   - the plan is not ready: the links entry says Draft, or the plan doc's Readiness line is not `Ready for execution`.
   Suggest running phase-planner first.

## Execute

5. Follow the plan step by step, exactly as written. Do only what the plan lists; anything the plan does not cover goes to Steven as a question, not into the work.
6. If something blocks a step, or the plan turns out to be wrong, stop and ask Steven. Ask one short question at a time; he is often on his phone.
7. When done, check each acceptance criterion the plan names and note the evidence.

**Language:** everything produced is in English only: design docs, code, comments, diagrams, HTML, README, commit messages, and the execution note written back to the node. This holds even when the source design doc, the plan or Steven's messages are in Chinese; translate, do not copy. Use another language only where a deliverable explicitly requires it. Before reporting back, scan the deliverables for CJK characters (regex `[一-鿿　-〿＀-￯]`) and fix any hits.

## Report back

8. Read the node again with `get_node`, then `update_node` with the full `detail_yaml` kept intact plus one `context` entry:
   ```yaml
   - point: "Execution finished: <n of m acceptance criteria met>; notes: <short summary or link>"
     from: execution
   ```
   If the schema rejects it, append the same line to the node's `summary`. Set status to `implemented` only when Steven agrees.
9. Tell Steven in chat (Chinese is fine), in two or three lines: what was done, which criteria passed, and anything left for him.
