---
name: phase-planner
description: Plan one phase of a multi-phase project: read its Agenlytics feature and the linked design doc (Overview + that phase only), make the plan, save it and link it back.
---

# Phase Planner

Use when Steven says something like "plan FEA-001", "做 FEA-003 的 planning", "plan Phase 2" or just gives a feature / requirement code (FEA-xxx, REQ-xxx). One run = one phase. Never plan more than the phase asked for.

## Steps

1. **Read the node.** Call the Agenlytics `get_node` tool with the code Steven gave. If he named a phase but no code, use Agenlytics `search` to find the matching feature or requirement and confirm the code with him in one line.
2. **Find the design doc.** The node's `detail_yaml` description holds the design doc link and the direct link to this phase's tab. Open it with the Claude Docs tools (load the docs skill or the Docs guide first). Read only:
   - the **Overview** tab
   - the **tab for this phase**
   Do not read other phase tabs. This keeps each phase's planning free of the other phases' context.
   **No design doc** (small items such as a bug fix): plan from the node's own `description` and `test_scenarios`; they are the scope and the acceptance criteria.
3. **Enter plan mode** and write an implementation plan for this phase only:
   - follow the phase tab's scope / out of scope / prerequisites / deliverables / acceptance criteria (范围 / 不在范围 / 前置条件 / 交付物 / 验收标准) exactly
   - respect the Overview's conventions
   - list concrete steps, files to create, commands to run, and how each acceptance criterion will be checked
   - list what Steven must do himself (credentials, approvals, running scripts with his own account)
   - a **Production impact** line: `none`, or exactly what the plan would change, delete or deploy in production (live sites, production databases and data, cloud resources). Agenlytics bookkeeping (plan links, progress notes, Execution entries) is not production. phase-executor will refuse any production change not listed here.
   - anything unclear, conflicting or missing: ask Steven before finalising. Ask one question at a time; he is often on his phone.
4. **Save the plan** once Steven approves it, as a new Claude Docs doc titled `<code> <phase name> Implementation Plan` (e.g. `FEA-001 Phase 1 Sandbox Infrastructure Implementation Plan`), written in English. Include at the top: the node code, links to the design doc and phase tab, the date, and a Readiness line: `Ready for execution` or `Draft - n open questions`.
5. **Link it back.** Read the node again with `get_node`, then `update_node` with the full `detail_yaml` kept intact plus one entry in `links`:
   ```yaml
   links:
     - "Plan: <plan doc link> (phase-planner, <date>, Ready|Draft)"
   ```
   Replace an older `Plan:` entry for the same node instead of adding a second one. Do not change status unless Steven asks.
6. **Report** in one or two lines: the plan's title, the link, and what Steven needs to do next.
7. **Offer execution.** Check the saved plan's Readiness line:
   - `Ready for execution`: ask Steven one short question, "Start execution of <code> now?", as a plain chat question (not AskUserQuestion; he is often on his phone or remote).
     - Yes: invoke the `phase-executor` skill with the same code (Skill tool, args = the code) in this session. phase-executor then runs its own gate and steps exactly as written.
     - No, or anything other than a clear yes: stop, as before.
   - `Draft - n open questions`: do not offer execution. List the open questions, numbered, and stop.
   Approving the plan in plan mode is not a yes to execution; always ask this question separately.

## Unattended mode

When run by feature-orchestrator in a subagent ("unattended mode"), nobody can approve a plan or answer in chat, so:

- **Prerequisites before planning.** After steps 1–2, check what this feature builds on:
  - features or requirements named as dependencies in the node's description, the phase tab (prerequisites / "Depends on") or the Overview's "Depends on" list;
  - earlier phases of the same requirement (sibling features titled "Phase N" with a lower N).
  A feature counts as done when its status is `implemented`; a requirement when all its features are. If any is not done, do not plan: reply with `readiness: "Waiting"` and `blocked_by` listing each code and why (e.g. "FEA-031 active"). Planning on top of something not yet built gives a wrong plan.
- Otherwise do steps 1–2 as usual. In step 3 do not enter plan mode and do not wait for approval; write the plan directly.
- Anything unclear, conflicting or missing becomes an open question in the plan; do not guess.
- Step 4: save the plan straight away, `Ready for execution` when there are no open questions, otherwise `Draft - n open questions` with the questions listed in the doc. Step 5 as usual.
- Skip steps 6 and 7. Reply with the JSON the orchestrator asked for (plan link, readiness, open questions, and `touches_production` / `production_changes` taken from the plan's Production impact line).
- Call `get_node` right before every `update_node`, never reuse an earlier read: the orchestrator writes progress notes on the same node between your steps.
- When the orchestrator sends Steven's answers: work them into the plan doc, set its Readiness line to `Ready for execution`, update the `Plan:` link entry to Ready, and reply with the same JSON.

## Rules

- Planning only: phase-planner itself writes no code, deploys nothing and changes no cloud resources. Execution happens only through phase-executor, after Steven says yes in step 7.
- One phase per run. If the plan seems to need work from another phase, note it as a dependency question; do not plan it.
- The phase tab's acceptance criteria are the definition of done; every plan step should trace to one of them.
- **Language:** every formal document is in English only: the plan doc, the plan file, and anything the plan says to produce (design docs, code, comments, diagrams, HTML, README, commit messages). This holds even when the source design doc or Steven's messages are in Chinese. Use another language only where a deliverable explicitly requires it, and state that requirement in the plan.
- Chat replies to Steven may be in Chinese, briefly.
