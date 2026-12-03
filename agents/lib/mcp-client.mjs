// Minimal client for Agentlytics /agent-mcp (stateless Streamable HTTP with
// JSON responses), used by the scheduler for get_my_tasks / complete_task /
// report_run. Claude itself connects through its own MCP config.

let rpcId = 0;

export class AgentMcp {
  constructor({ url, token, fetchImpl = fetch }) {
    this.url = url;
    this.token = token;
    this.fetch = fetchImpl;
  }

  /** Calls a tool; returns its parsed JSON result, or throws with the tool's error text. */
  async call(name, args = {}) {
    const res = await this.fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    if (res.status === 401) throw new Error("Agentlytics refused the agent token (revoked or wrong) — issue a new one in Settings → Agents");
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error(`Agentlytics ${name} → HTTP ${res.status}`);
    if (data.error) throw new Error(`Agentlytics ${name}: ${data.error.message}`);
    const text = data.result?.content?.[0]?.text ?? "";
    if (data.result?.isError) throw new Error(`Agentlytics ${name}: ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}
