---
name: feature-orchestrator
description: Plan, execute, verify and complete a range of Agenlytics features one by one, each in a fresh subagent, pausing only for questions and before executing risk:high or production-changing work; skips features of projects that belong to the other machine. Trigger with "run FEA-021 to FEA-028", a list of codes, or "run pipeline work <title>" / "run pipeline PRJ-xxx".
---

# Feature Orchestrator

Use when Steven says something like "run FEA-021 to FEA-028", "run FEA-021, FEA-025", "orchestrate FEA-030 to FEA-033", usually from his phone through Claude Code remote control. One run = one list of features, worked through in the order Steven gave. This session is the orchestrator: it keeps only codes and one-line results, never a plan or code. All planning and execution happens in subagents.

## Start

1. **This machine.** Read `~/.claude/agenlytics-machine.json` → `machine` (`personal` or `work`). Missing or anything else → stop and tell Steven: "This machine is not set. Run the install with `--machine personal` or `--machine work` first."
2. **Expand the list.** A range `FEA-021 to FEA-028` means every code from the first to the last, in that order. A list keeps its order.
   **Pipeline works** (Execution Pipeline, FEA-065): "run pipeline work <title or id>" → call Agenlytics `list_pipeline_works` and pick the one work whose id matches, or whose title matches (case-insensitive, exact first, then contains); "run pipeline PRJ-xxx" → `list_pipeline_works` with `project`, every work in the order returned. No match, or more than one → tell Steven the candidates (id, project, title, label) and stop. Otherwise the list is the work's item codes in order (its `run_command` shows the same), taken once now: later regrouping by the pipeline agent does not change a running list. Name the pipeline work(s) in the start line and in the end-of-run summary. Run id = `run <YYYY-MM-DD HH:MM>` (date and time with dashes and a colon: Agenlytics rejects long plain digit runs as account numbers).
3. Tell Steven in one line: run id, this machine, the features, and "I'll only stop for questions, go-aheads (risk:high or production) and failures".

## For each feature, in order

Keep one **progress note** on each feature: a `context` item with `from: orchestrator`, replaced at every step (`get_node`, then `update_node` with the full `detail_yaml` kept intact and only that item replaced; never touch the `from: execution` item):

```yaml
- point: "Orchestrator <state> <YYYY-MM-DD>: <detail>; run <run id>; agent <subagent id or none>"
  from: orchestrator
```

`<state>`: `planning`, `waiting for answers`, `waiting for go-ahead`, `executing`, `done`, `skipped: <why>`, `stopped: <why>`.

1. **Check.** `get_node`. Not found → skipped ("not found", no note possible). Status `implemented` → skipped ("already done").
   **Machine scope:** `runs_on` (from `get_node`) must equal this machine. `nowhere` (project has no work/personal tag) or the other machine → note `skipped: not this machine (project runs on <runs_on>, this machine is <machine>)` and go to the next feature. **Never plan it** and start no subagent.
2. **Plan in a fresh subagent.** Write the note `planning`. Start a new general-purpose subagent (Agent tool, in the foreground) with only this prompt, nothing from earlier features:

   > You work on Agenlytics feature `<code>` only. You cannot talk to Steven: wherever a skill says to ask Steven, stop and return the question instead. Always call get_node right before every update_node (other writers change the node between your steps). Read `~/.claude/skills/phase-planner/SKILL.md` and follow it in **unattended mode** for `<code>`. Reply with JSON only: `{"code": "...", "plan_link": "...", "readiness": "Ready" | "Draft" | "Waiting", "open_questions": ["..."], "blocked_by": ["..."], "touches_production": true | false, "production_changes": "... or none"}`.

   Note the subagent's id in the progress note.
   **Prerequisites first:** the planner checks them before it plans (see phase-planner, unattended mode). If it returns `readiness: "Waiting"`, nothing was planned: write the note `skipped: waiting for prerequisites <codes>` and go to the next feature. The run goes on; later features that depend on this one wait too. A plan made before the systems it builds on exist would be guesswork.
3. **Questions.** If `open_questions` is not empty: write the note `waiting for answers`, ask Steven in the session (plain chat, numbered, saying which feature) and wait for his reply. Then send his answers to **the same subagent** (SendMessage with its id): "Steven's answers: …. Update the plan doc with them and set it to Ready. Reply with the same JSON." Repeat until `readiness` is Ready.
4. **Go-ahead gate.** Ask Steven before executing when the node's `risk` (from `get_node`; no risk tag counts as `risk:high`) is `risk:high`, **or** the plan says `touches_production: true` (even for a risk:low feature). Write the note `waiting for go-ahead`, then ask: "<code> is <risk:high / risk:low but changes production>: <one-line plan summary>. Production changes: <production_changes>. Execute now?" Anything but a clear yes → note `skipped: <reason>, Steven declined` and go to the next feature. Otherwise go straight on.
5. **Execute in the same subagent.** Write the note `executing`. SendMessage to the same subagent:

   > Now read `~/.claude/skills/phase-executor/SKILL.md` and follow it for `<code>`. Always call get_node right before every update_node. You still cannot talk to Steven: if a step blocks, write the blocked Execution entry and stop. Reply with JSON only: `{"code": "...", "state": "executed" | "partial" | "blocked", "criteria_met": n, "criteria_total": m, "commits": ["..."], "left": "...", "question": "... or null"}`.

6. **Verify.** `get_node` again. Pass = status `implemented` **and** the `from: execution` entry says `Execution executed` with n/n. Then write the note `done` and go to the next feature.
   Anything else = **stop the whole run**: write the note `stopped: <reason>` (use the subagent's `left` / `question`), leave every later feature untouched, and go to the summary.

## End of run

Tell Steven in a short summary (Chinese is fine): run id; **done** (codes); **skipped** (code + why: other machine, waiting for prerequisites, declined go-ahead); **stopped** (code + why, and what he needs to do); **not started** (codes). If a run stopped for a question, say that answering it and saying "continue <run id>" resumes from that feature.

## Starting a run from the phone

1. On the Mac, in `~/Projects`: `claude remote-control --name "Agenlytics Mac" --permission-mode auto`
2. On the phone: Claude app → **Code** → pick **Agenlytics Mac** (green dot = online), or scan the QR code in the terminal.
3. Send `run FEA-021 to FEA-028`.
4. The Mac must stay on with that `claude` process running; if it stops, `claude remote-control --continue`.

## Rules

- Write a progress note only while no subagent is working on that feature (before you send it work, after it replies): two writers replacing the same YAML at once lose one of the writes.
- One subagent per feature; never reuse one subagent for two features, and never pass one feature's plan, code or output to another.
- Questions and go-aheads are the only reasons to wait. Never ask for confirmation of anything else.
- Planning may read anything, including production, to understand it. Changing production only happens in execution, only as listed in the plan's Production impact, and only after Steven's go-ahead.
- Only this machine's projects: a feature whose project is tagged for the other machine, or not tagged, is never planned here.
- Steven gives the list and the order; never add, drop or reorder features (skips are reported, not hidden).
- Everything written to Agenlytics and the docs is in English.
