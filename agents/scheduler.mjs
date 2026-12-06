// Agentlytics agent container scheduler (docs/phase-4.md.md Part A §5).
//
// On start it processes everything pending, then polls every 60 seconds; one
// run at a time. Agents come from the environment: every PA_TOKEN_<NAME> is
// one agent (PA_TOKEN_PA_INBOX → pa-inbox). Each loop, per agent:
//   - heartbeat + enabled check (report_run / get_my_tasks); off → skip
//   - record tasks (agent = this agent, pending) → one Claude run each; the
//     agent calls complete_task itself, a crash is recorded as failed (no retry)
//   - pa-inbox only: the PA Gmail — the scheduler, not Claude, reads Gmail,
//     enforces PA_ALLOWED_SENDERS, saves the email to a run folder, runs
//     Claude on it, then marks it read + labels it done / failed.

import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { agentDefined, agentsFromEnv, declaredSkills, unapprovedSkills } from "./lib/agents.mjs";
import { runClaude, writeMcpConfig } from "./lib/claude.mjs";
import {
  DONE_LABEL,
  FAILED_LABEL,
  Gmail,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  checkSender,
  emailMarkdown,
  gmailLink,
  imageFileName,
  parseAllowed,
  parseMessage,
} from "./lib/gmail.mjs";
import { AgentMcp } from "./lib/mcp-client.mjs";

const POLL_MS = 60_000;
const APP_DIR = process.env.APP_DIR ?? "/app"; // holds .claude/agents + .claude/skills (read-only mount)
const WORK_DIR = process.env.WORK_DIR ?? "/work"; // tmpfs: one folder per run, readable by Claude
const SECRET_DIR = process.env.SECRET_DIR ?? "/run/agentlytics"; // tmpfs: MCP configs, never readable by Claude
const PA_URL = (process.env.PA_URL ?? "https://agenlytics.ai").replace(/\/+$/, "");
const PA_GMAIL = process.env.PA_GMAIL ?? "schen0678pa@gmail.com";
const MODEL = process.env.CLAUDE_MODEL || undefined;

const log = (...args) => console.log(new Date().toISOString(), ...args);

/* ── Setup ─────────────────────────────────────────────────── */

function requireEnv(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`Missing in .env: ${missing.join(", ")}`);
}

async function setup() {
  requireEnv(["CLAUDE_CODE_OAUTH_TOKEN"]);
  const agents = agentsFromEnv(process.env);
  if (!agents.length) throw new Error("No agents: put at least PA_TOKEN_PA_INBOX in .env (Settings → Agents → Add agent)");
  await mkdir(WORK_DIR, { recursive: true });
  await mkdir(SECRET_DIR, { recursive: true, mode: 0o700 });
  for (const a of agents) {
    a.mcp = new AgentMcp({ url: `${PA_URL}/agent-mcp`, token: a.token });
    a.mcpConfig = await writeMcpConfig(SECRET_DIR, a.name, `${PA_URL}/agent-mcp`, a.token);
    if (!agentDefined(APP_DIR, a.name)) log(`[${a.name}] no .claude/agents/${a.name}.md — its tasks wait until it is defined`);
  }
  let gmail = null;
  if (agents.some((a) => a.name === "pa-inbox")) {
    requireEnv(["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN", "PA_ALLOWED_SENDERS"]);
    gmail = new Gmail({
      clientId: process.env.GMAIL_CLIENT_ID,
      clientSecret: process.env.GMAIL_CLIENT_SECRET,
      refreshToken: process.env.GMAIL_REFRESH_TOKEN,
    });
  }
  return { agents, gmail, allowed: parseAllowed(process.env.PA_ALLOWED_SENDERS) };
}

/* ── Runs ──────────────────────────────────────────────────── */

async function withRunDir(label, fn) {
  const dir = path.join(WORK_DIR, `run-${label}-${Date.now()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runRecordTask(agent, task) {
  log(`[${agent.name}] task ${task.code}: ${task.title}`);
  const prompt =
    `Process Agentlytics task ${task.code} ("${task.title}"). Start with get_task_context("${task.code}"), ` +
    `do the work with the agentlytics tools, then call complete_task("${task.code}", result, status). ` +
    `End with the one-line JSON result.`;
  const out = await withRunDir(task.code, (dir) =>
    runClaude({ agent: agent.name, prompt, mcpConfig: agent.mcpConfig, readDir: dir, cwd: APP_DIR, model: MODEL }),
  );
  if (out.ok) {
    log(`[${agent.name}] ${task.code} done: ${out.result}`);
    return;
  }
  log(`[${agent.name}] ${task.code} failed: ${out.error}`);
  // The agent may have marked it failed already; if it is still pending, record the failure.
  const { tasks } = await agent.mcp.call("get_my_tasks", { agent: agent.name });
  if (tasks.some((t) => t.code === task.code)) {
    await agent.mcp.call("complete_task", { id: task.code, result: out.error, status: "failed" });
  }
}

async function processEmail(agent, gmail, id) {
  const msg = parseMessage(await gmail.message(id));
  const link = gmailLink(PA_GMAIL, id);
  log(`[pa-inbox] email ${id} from ${msg.from}: ${msg.subject}`);
  const out = await withRunDir(`mail-${id}`, async (dir) => {
    const names = [];
    for (const [i, img] of msg.images.slice(0, MAX_IMAGES).entries()) {
      if (img.size > MAX_IMAGE_BYTES) continue;
      const name = imageFileName(i, img.filename, img.mimeType);
      await writeFile(path.join(dir, name), await gmail.imageBytes(id, img));
      names.push(name);
    }
    await writeFile(path.join(dir, "email.md"), emailMarkdown(msg, link, names));
    const prompt =
      `File the email Steven forwarded to the PA Gmail. It is saved in ${dir}: read email.md` +
      (names.length ? ` and the screenshots ${names.join(", ")}` : "") +
      `. Gmail message link: ${link}. Follow the inbox-triage skill and end with the one-line JSON result.`;
    return runClaude({ agent: agent.name, prompt, mcpConfig: agent.mcpConfig, readDir: dir, cwd: APP_DIR, model: MODEL });
  });
  // Filed (or failed) once: even if labelling it below fails, don't run it again.
  handled.add(id);
  if (out.ok) {
    await gmail.finish(id, DONE_LABEL);
    await agent.mcp.call("report_run", { agent: agent.name, error: "" });
    log(`[pa-inbox] ${id} done: ${out.result} ${out.items.join(" ")}`);
  } else {
    // No automatic retry: label it failed and show the reason in Settings.
    await gmail.finish(id, FAILED_LABEL);
    await agent.mcp.call("report_run", { agent: agent.name, error: `Email "${msg.subject}" failed: ${out.error}` });
    log(`[pa-inbox] ${id} failed: ${out.error}`);
  }
}

const skipped = new Set(); // ids from senders not allowed: left unread, checked once per container life
const handled = new Set(); // ids already run through Claude in this container life

async function pollInbox(agent, gmail, allowed) {
  for (const id of await gmail.listPending()) {
    if (skipped.has(id) || handled.has(id)) continue;
    const check = checkSender(await gmail.headers(id), allowed);
    if (!check.ok) {
      skipped.add(id);
      log(`[pa-inbox] ignoring ${id} from ${check.from}: ${check.reason}`);
      continue;
    }
    await processEmail(agent, gmail, id);
  }
}

async function tick(state) {
  for (const agent of state.agents) {
    try {
      const { enabled, tasks } = await agent.mcp.call("get_my_tasks", { agent: agent.name });
      if (!enabled || !agentDefined(APP_DIR, agent.name)) continue;
      // Skill approval gate (FEA-058): an agent whose definition uses a skill
      // Steven has not approved does not run at all.
      const { approved } = await agent.mcp.call("get_my_skills", { agent: agent.name });
      const missing = unapprovedSkills(declaredSkills(APP_DIR, agent.name), approved);
      if (missing.length) {
        const reason = `Missing skill: ${missing.join(", ")} not approved`;
        log(`[${agent.name}] ${reason} — not running`);
        for (const task of tasks) await agent.mcp.call("complete_task", { id: task.code, result: reason, status: "failed" });
        // Emails stay unread and are filed once the skill is approved.
        await agent.mcp.call("report_run", { agent: agent.name, error: reason });
        continue;
      }
      for (const task of tasks) await runRecordTask(agent, task);
      if (agent.name === "pa-inbox" && state.gmail) await pollInbox(agent, state.gmail, state.allowed);
    } catch (err) {
      log(`[${agent.name}] ${err.message}`);
      await agent.mcp.call("report_run", { agent: agent.name, error: err.message }).catch(() => {});
    }
  }
}

/* ── Main ──────────────────────────────────────────────────── */

async function main() {
  const state = await setup();
  log(`agentlytics scheduler: ${state.agents.map((a) => a.name).join(", ")} → ${PA_URL}`);
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => (stopping = true));
  while (!stopping) {
    const started = Date.now();
    await tick(state);
    if (process.env.RUN_ONCE) break;
    // Sleep the rest of the minute in short steps so docker stop is quick.
    while (!stopping && Date.now() - started < POLL_MS) await new Promise((r) => setTimeout(r, 1000));
  }
  log("scheduler stopped");
}

main().catch((err) => {
  log(`fatal: ${err.message}`);
  process.exit(1);
});
