// Skill approval rule (REQ-006 phase 2, FEA-058). A skill becomes an agent's
// own only after Steven approves it:
//   propose → (Steven) approve | reject; change = a new proposal; remove = Steven only.
// The approved list stays in agents.definition_yaml (approved_skills) and is
// written here only, by Steven's approve / remove routes; agents reach
// proposeSkill and listSkills through /agent-mcp, never the others.
// At run time an agent asked for work outside its list does nothing and files
// a proposal with a missing note; assertSkillApproved is the server-side gate.

import { parse, parseDocument } from "yaml";
import { ToolError } from "./tools";
import { parseAgentDefinition, type ApprovedSkill } from "./agents";
import { checkSensitive } from "./sensitive";
import { validateData, type FieldError } from "./validate";

const MAX_NOTE = 500;

/** A skill rule refusal; `status` is the HTTP status the website gets. */
export class SkillError extends ToolError {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly errors: FieldError[] = [],
  ) {
    super(message);
  }
}

export interface SkillProposalInput {
  name: string;
  what_it_does: string;
  inputs: string[];
  outputs: string[];
  boundaries: string[];
  example: string;
  kind?: "new" | "change";
  missing_note?: string;
}

interface AgentRow {
  id: number;
  name: string;
  enabled: number;
  definition_yaml: string | null;
}

interface ProposalRow {
  id: number;
  agent_id: number;
  skill_name: string;
  kind: "new" | "change";
  replaces_id: number | null;
  proposal_yaml: string;
  missing_note: string | null;
  status: "proposed" | "approved";
  created_at: string;
  decided_at: string | null;
}

/** Today in Steven's timezone, YYYY-MM-DD (the approval date). */
export function sydneyDate(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(now);
}

async function loadAgent(db: D1Database, userId: string, by: { id: number } | { name: string }): Promise<AgentRow> {
  const row =
    "id" in by
      ? await db
          .prepare("SELECT id, name, enabled, definition_yaml FROM agents WHERE user_id = ? AND id = ?")
          .bind(userId, by.id)
          .first<AgentRow>()
      : await db
          .prepare("SELECT id, name, enabled, definition_yaml FROM agents WHERE user_id = ? AND name = ?")
          .bind(userId, by.name)
          .first<AgentRow>();
  if (!row) throw new SkillError("Not found: agent", 404);
  return row;
}

function approvedOf(agent: AgentRow): ApprovedSkill[] {
  const def = parseAgentDefinition(agent.definition_yaml);
  return def.ok ? def.data.approved_skills : [];
}

function specOf(row: ProposalRow) {
  const data = parse(row.proposal_yaml) as Record<string, unknown>;
  return {
    id: row.id,
    name: row.skill_name,
    kind: row.kind,
    ...data,
    missing_note: row.missing_note,
    created_at: row.created_at,
  };
}

async function proposalRows(db: D1Database, userId: string, agentId: number) {
  return (
    await db
      .prepare("SELECT * FROM skill_proposals WHERE user_id = ? AND agent_id = ? ORDER BY created_at, id")
      .bind(userId, agentId)
      .all<ProposalRow>()
  ).results;
}

/** The agent's approved skills (with their spec when one was approved here), pending proposals and rejected names. */
export async function listSkills(db: D1Database, userId: string, by: { id: number } | { name: string }) {
  const agent = await loadAgent(db, userId, by);
  const rows = await proposalRows(db, userId, agent.id);
  const rejections = (
    await db
      .prepare("SELECT skill_name AS name, rejected_on FROM skill_rejections WHERE user_id = ? AND agent_id = ? ORDER BY skill_name")
      .bind(userId, agent.id)
      .all<{ name: string; rejected_on: string }>()
  ).results;
  const approvedSpec = new Map(rows.filter((r) => r.status === "approved").map((r) => [r.skill_name, r]));
  return {
    agent: agent.name,
    approved: approvedOf(agent).map((s) => {
      const spec = approvedSpec.get(s.name);
      return { ...s, spec: spec ? specOf(spec) : null };
    }),
    proposals: rows.filter((r) => r.status === "proposed").map(specOf),
    rejected: rejections,
  };
}

/** True when `skill` is on the agent's approved list. A pending proposal never counts. */
export async function isSkillApproved(db: D1Database, userId: string, agentName: string, skill: string): Promise<boolean> {
  const agent = await db
    .prepare("SELECT id, name, enabled, definition_yaml FROM agents WHERE user_id = ? AND name = ?")
    .bind(userId, agentName)
    .first<AgentRow>();
  return Boolean(agent && approvedOf(agent).some((s) => s.name === skill));
}

/** The run-time gate: throws "Missing skill" unless the skill is approved for the agent. */
export async function assertSkillApproved(db: D1Database, userId: string, agentName: string, skill: string): Promise<void> {
  if (!(await isSkillApproved(db, userId, agentName, skill))) {
    throw new SkillError(`Missing skill: ${skill} is not approved for ${agentName}`, 409);
  }
}

/** An agent files a skill proposal. Nothing runs until Steven approves it. */
export async function proposeSkill(
  db: D1Database,
  userId: string,
  agentName: string,
  input: SkillProposalInput,
) {
  const agent = await loadAgent(db, userId, { name: agentName });
  if (!agent.enabled) throw new SkillError(`${agent.name} is switched off`, 409);
  const { kind = "new", missing_note, ...proposal } = input;
  const valid = validateData("skill_proposal", proposal);
  const errors = valid.ok ? [] : valid.errors;
  checkSensitive("proposal", proposal, errors);
  if (missing_note !== undefined) checkSensitive("missing_note", missing_note, errors);
  if (errors.length) {
    throw new SkillError(`Validation failed: ${errors.map((e) => `${e.field}: ${e.reason}`).join("; ")}`, 400, errors);
  }

  const name = proposal.name;
  const rejected = await db
    .prepare("SELECT rejected_on FROM skill_rejections WHERE agent_id = ? AND skill_name = ?")
    .bind(agent.id, name)
    .first<{ rejected_on: string }>();
  if (rejected) {
    throw new SkillError(`Steven rejected ${name} on ${rejected.rejected_on}; it can't be proposed again unless he allows it`, 409);
  }
  const rows = await proposalRows(db, userId, agent.id);
  if (rows.some((r) => r.status === "proposed" && r.skill_name === name)) {
    throw new SkillError(`A proposal for ${name} is already waiting for Steven`, 409);
  }
  const isApproved = approvedOf(agent).some((s) => s.name === name);
  if (kind === "new" && isApproved) throw new SkillError(`${name} is already approved; propose a change with kind "change"`, 409);
  if (kind === "change" && !isApproved) throw new SkillError(`${name} is not an approved skill; propose it with kind "new"`, 409);
  const replaces = rows.find((r) => r.status === "approved" && r.skill_name === name)?.id ?? null;

  const note = missing_note?.trim() ? missing_note.trim().slice(0, MAX_NOTE) : null;
  const yaml = parseDocument("").createNode(proposal).toString();
  const row = await db
    .prepare(
      `INSERT INTO skill_proposals (user_id, agent_id, skill_name, kind, replaces_id, proposal_yaml, missing_note)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(userId, agent.id, name, kind, replaces, yaml, note)
    .first<{ id: number }>();
  return { proposal_id: row!.id, agent: agent.name, skill: name, kind, status: "proposed" };
}

async function loadProposal(db: D1Database, userId: string, agentId: number, proposalId: number) {
  const row = await db
    .prepare("SELECT * FROM skill_proposals WHERE user_id = ? AND agent_id = ? AND id = ? AND status = 'proposed'")
    .bind(userId, agentId, proposalId)
    .first<ProposalRow>();
  if (!row) throw new SkillError("Not found: proposal", 404);
  return row;
}

/** Rewrites approved_skills in the definition, keeping the rest of the YAML (and its comments). */
function withApproved(agent: AgentRow, list: ApprovedSkill[]): string {
  if (!parseAgentDefinition(agent.definition_yaml).ok) {
    throw new SkillError(`${agent.name} has no valid seven-field definition yet`, 409);
  }
  const doc = parseDocument(agent.definition_yaml!);
  doc.set("approved_skills", doc.createNode(list.map((s) => ({ name: s.name, approved_on: s.approved_on }))));
  const text = doc.toString();
  const check = parseAgentDefinition(text);
  if (!check.ok) throw new SkillError("The approved list would break the definition", 400, check.errors);
  return text;
}

// The statements after saveDefinition in a batch run only when it wrote the new text.
const SAVED = "EXISTS (SELECT 1 FROM agents WHERE id = ? AND definition_yaml = ?)";

/** Writes the definition only if nobody changed it since it was read. */
function saveDefinition(db: D1Database, userId: string, agent: AgentRow, text: string) {
  return db
    .prepare("UPDATE agents SET definition_yaml = ? WHERE user_id = ? AND id = ? AND definition_yaml IS ?")
    .bind(text, userId, agent.id, agent.definition_yaml);
}

/** Steven approves: the skill joins (or, for a change, stays on) the list with today's date. */
export async function approveProposal(db: D1Database, userId: string, agentId: number, proposalId: number, today = sydneyDate()) {
  const agent = await loadAgent(db, userId, { id: agentId });
  const p = await loadProposal(db, userId, agent.id, proposalId);
  const current = approvedOf(agent);
  const entry = { name: p.skill_name, approved_on: today };
  const list = current.some((s) => s.name === p.skill_name)
    ? current.map((s) => (s.name === p.skill_name ? entry : s))
    : [...current, entry];
  const text = withApproved(agent, list);
  const [saved] = await db.batch([
    saveDefinition(db, userId, agent, text),
    db
      .prepare(`DELETE FROM skill_proposals WHERE agent_id = ? AND skill_name = ? AND status = 'approved' AND ${SAVED}`)
      .bind(agent.id, p.skill_name, agent.id, text),
    db
      .prepare(`UPDATE skill_proposals SET status = 'approved', decided_at = datetime('now') WHERE id = ? AND ${SAVED}`)
      .bind(p.id, agent.id, text),
  ]);
  if (!saved.meta.changes) throw new SkillError(`${agent.name} changed meanwhile — try again`, 409);
  return { agent: agent.name, approved: entry };
}

/** Steven rejects: the proposal is deleted and the name is blocked until he allows it again. */
export async function rejectProposal(db: D1Database, userId: string, agentId: number, proposalId: number, today = sydneyDate()) {
  const agent = await loadAgent(db, userId, { id: agentId });
  const p = await loadProposal(db, userId, agent.id, proposalId);
  await db.batch([
    db.prepare("DELETE FROM skill_proposals WHERE id = ?").bind(p.id),
    db
      .prepare(
        `INSERT INTO skill_rejections (agent_id, user_id, skill_name, rejected_on) VALUES (?, ?, ?, ?)
         ON CONFLICT (agent_id, skill_name) DO UPDATE SET rejected_on = excluded.rejected_on`,
      )
      .bind(agent.id, userId, p.skill_name, today),
  ]);
  return { agent: agent.name, rejected: p.skill_name };
}

/** Steven allows a rejected skill to be proposed again. */
export async function allowResubmit(db: D1Database, userId: string, agentId: number, skill: string) {
  const agent = await loadAgent(db, userId, { id: agentId });
  const res = await db
    .prepare("DELETE FROM skill_rejections WHERE user_id = ? AND agent_id = ? AND skill_name = ?")
    .bind(userId, agent.id, skill)
    .run();
  if (!res.meta.changes) throw new SkillError(`Not found: rejection of ${skill}`, 404);
  return { agent: agent.name, allowed: skill };
}

/** Steven removes a skill from the list (with its spec and any waiting change). */
export async function removeSkill(db: D1Database, userId: string, agentId: number, skill: string) {
  const agent = await loadAgent(db, userId, { id: agentId });
  const current = approvedOf(agent);
  if (!current.some((s) => s.name === skill)) throw new SkillError(`Not found: approved skill ${skill}`, 404);
  const text = withApproved(agent, current.filter((s) => s.name !== skill));
  const [saved] = await db.batch([
    saveDefinition(db, userId, agent, text),
    db
      .prepare(`DELETE FROM skill_proposals WHERE agent_id = ? AND skill_name = ? AND ${SAVED}`)
      .bind(agent.id, skill, agent.id, text),
  ]);
  if (!saved.meta.changes) throw new SkillError(`${agent.name} changed meanwhile — try again`, 409);
  return { agent: agent.name, removed: skill };
}
