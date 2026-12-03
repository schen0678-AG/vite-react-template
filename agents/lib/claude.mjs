// Runs one headless Claude Code session for a sub agent. Sandbox:
// - the only MCP server is Agentlytics (--strict-mcp-config), via the agent's token
// - built-in tools: Read and Skill only; Read is allowed in the run folder only
// - permission mode dontAsk: anything not allowed is denied, never prompted
// - the child gets a minimal environment: no Gmail secrets, no agent tokens
//   (the token lives in the MCP config file, outside the readable folder)

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const TIMEOUT_MS = 10 * 60 * 1000;

/** Writes the MCP config for one agent (mode 600, outside any folder Claude may read). */
export async function writeMcpConfig(dir, agent, url, token) {
  const file = path.join(dir, `mcp-${agent}.json`);
  const config = { mcpServers: { agentlytics: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } };
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  return file;
}

export function claudeArgs({ agent, prompt, mcpConfig, readDir, model }) {
  const args = [
    "-p",
    prompt,
    "--agent",
    agent,
    "--mcp-config",
    mcpConfig,
    "--strict-mcp-config",
    "--setting-sources",
    "project",
    "--tools",
    "Read,Skill",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    "mcp__agentlytics",
    "Skill",
    ...(readDir ? [`Read(/${readDir}/**)`, "--add-dir", readDir] : []),
    "--output-format",
    "json",
  ];
  if (model) args.push("--model", model);
  return args;
}

/** The last line of the reply that parses as a JSON object. */
export function lastJsonLine(text) {
  const lines = String(text ?? "").trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const s = line.trim().replace(/^`+|`+$/g, "");
    if (!s.startsWith("{")) continue;
    try {
      const v = JSON.parse(s);
      if (v && typeof v === "object") return v;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/**
 * Runs Claude and resolves { ok, result?, items?, error? }. Never rejects:
 * crashes, timeouts and missing result lines all come back as ok: false.
 */
export function runClaude({ agent, prompt, mcpConfig, readDir, cwd, model, bin = "claude", timeoutMs = TIMEOUT_MS }) {
  // USER / LOGNAME / TMPDIR only matter on a Mac (Keychain login) for local test runs.
  const env = { DISABLE_AUTOUPDATER: "1" };
  for (const k of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return new Promise((resolve) => {
    const child = spawn(bin, claudeArgs({ agent, prompt, mcpConfig, readDir, model }), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `could not start claude: ${e.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) return resolve({ ok: false, error: `claude stopped (${signal}) after ${Math.round(timeoutMs / 1000)}s limit` });
      let envelope = null;
      try {
        envelope = JSON.parse(out);
      } catch {
        /* not JSON */
      }
      if (code !== 0 || !envelope || envelope.is_error) {
        const why = envelope?.result || err.trim().split("\n").pop() || `exit code ${code}`;
        return resolve({ ok: false, error: `claude failed: ${String(why).slice(0, 200)}` });
      }
      const final = lastJsonLine(envelope.result);
      if (!final) return resolve({ ok: false, error: "no result line in the agent's reply" });
      if (final.error) return resolve({ ok: false, error: String(final.error) });
      resolve({ ok: true, result: String(final.result ?? ""), items: Array.isArray(final.items) ? final.items : [] });
    });
  });
}
