# phase-5.md — email-drafter, req-tidier, plan-writer

Read overview.md and phase-4.md first. Each agent below uses the phase-4 platform unchanged. Build and verify them one at a time, in this order. No agent connects to any company system (overview section 2): drafts go to the Outbox, plans go to the repo and the plan viewer.

## 1. email-drafter (skill: email-writing)

**Trigger**: an action with agent = email-drafter.

1. Call get\_task\_context: action, linked requirement summary and context, attachment references, related contact cards, writing style.
2. Resolve recipients from contacts: "CBS" = the CBS group's default set (To / CC by default\_field); "CBS Sponsor" = To is that role's members.
3. Write the draft in **English only** (input may be Chinese or mixed). Missing facts become placeholders such as \[TBC: quote\]; never invent.
4. Confidentiality check before saving: no prices, contract terms, client internal data, financial figures, phone numbers, addresses, ID or account numbers, or private matters. Recipient names and emails are allowed in To / CC.
5. save\_draft with the action id: the draft lands in the Outbox (overview section 4). Nothing else — no email is sent and no other system is called. Steven opens it from the Outbox in his own email client, sends it, and marks it sent.
6. Success: agent\_status done; the action stays open until Steven marks the draft sent (that marks the action done). Failure: agent\_status failed with last\_error on the action; no draft is saved.
7. Do not update contact cards from drafts or sent mail; the final sent version is unknown to the system.

**Never**: send email, change other records.

## 2. req-tidier (skill: req-tidy)

**Trigger**: a requirement or feature whose current content hash differs from tidied\_hash.

- Fix typos, smooth wording, resolve contradictions, merge duplicates; use context and sibling features to resolve references.
- Split a requirement with more than \~5 features into smaller requirements by theme.
- Write a few test\_scenarios (given / when / then) for each requirement and feature.
- Leave unclear parts unchanged. No questions, no notifications.
- Save tidied\_hash after writing so it never re-processes its own output.

**Never**: add new requirements of its own, change status.

## 3. plan-writer (skill: plan-doc)

**Trigger**: Steven asks "generate the implementation doc for REQ-xxx", or sets the requirement's agent to plan-writer.

- Input: requirement, its features, test\_scenarios, context, impl (new / change), attachment links, project repo.
- Output two files with identical content, regenerated and overwritten on change:
  - **MD** for Claude Code Planning Mode: docs/plans/REQ-xxx.md in the project's repo. Sections: goal, features, test scenarios, constraints, impl type, out of scope.
  - **HTML** for Steven's review: one block per feature, attachments and sources as clickable links; saved in the plan\_docs table (create it with a new migration as defined in overview section 4), viewable at `/plans/REQ-xxx` on the website with a download button; that link is stored in the requirement's links.

**Never**: implement code, open pull requests. Implementation stays manual: Steven reviews, then pastes the MD into Claude Code.

## Test scenarios

- Given an action "reply to CBS Sponsor: testing moves one week", when email-drafter runs, then an English draft addressed to the Sponsor members appears in the Outbox, opens in Steven's email client from the Outbox, and the action is done once he marks it sent.
- Given Chinese notes with a price in them, when the draft is written, then the price becomes a placeholder.
- Given a messy requirement with 8 features, when req-tidier runs, then it is split into two requirements with test scenarios, and a second run changes nothing.
- Given REQ-012, when plan-writer runs, then docs/plans/REQ-012.md is in the repo, the HTML opens at /plans/REQ-012, and that link is on the requirement.

## Done when

All three scenarios above pass end to end on the work laptop.

## Not in this version

Automatic hand-off between agents, implementation agents, calendar and notifications, sending email, any company-system integration.
