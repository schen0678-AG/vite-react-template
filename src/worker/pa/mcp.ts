// Agentlytics remote MCP server (Streamable HTTP, stateless). A fresh server +
// transport is built per request; the user_id comes from the token, never from
// tool input. The tools themselves live in tools.ts (shared with the website
// chat assistant). Agentlytics never sends email.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { PA_TOOLS, ToolError, type PaTool } from "./tools";
import { WriteError } from "./writes";

export const SERVER_INSTRUCTIONS =
  "Agentlytics is Steven's personal assistant (projects → requirements → features, plus actions). " +
  "At the start of every conversation, call get_instructions and then get_context, and report the " +
  "current state to Steven in two or three sentences. Read summaries first; call get_node only when " +
  "you need one item's full detail. Write directly (create / update / move); confirm with Steven " +
  "first only before deletes and restructures (delete_*, merge_nodes, moving many nodes). " +
  "Agentlytics never sends email and connects to no company system. \"Draft an email\" → resolve " +
  "recipients with get_contacts → save_draft (English; no prices, contract terms, figures or personal " +
  "data) → show Steven the returned mailto link as a clickable link. When Steven says he sent it → " +
  "mark_draft_sent.";

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

// Runs a tool; validation problems come back as a tool error naming each
// field and reason, so Claude can fix the input and retry.
async function runTool(tool: PaTool, db: D1Database, userId: string, args: unknown) {
  try {
    const value = await tool.run(db, userId, args ?? {});
    return tool.text ? { content: [{ type: "text" as const, text: String(value) }] } : json(value);
  } catch (err) {
    if (err instanceof WriteError) {
      return fail(JSON.stringify(err.errors ? { error: err.message, errors: err.errors } : { error: err.message }, null, 2));
    }
    if (err instanceof ToolError) return fail(err.message);
    throw err;
  }
}

export function buildServer(db: D1Database, userId: string, tools: PaTool[] = PA_TOOLS): McpServer {
  const server = new McpServer(
    { name: "agentlytics", title: "Agentlytics", version: "0.4.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  for (const tool of tools) {
    const config = { title: tool.title, description: tool.description, annotations: tool.annotations };
    if (tool.shape) {
      server.registerTool(tool.name, { ...config, inputSchema: tool.shape }, (args) => runTool(tool, db, userId, args));
    } else {
      server.registerTool(tool.name, config, () => runTool(tool, db, userId, {}));
    }
  }
  return server;
}

/** Serves one MCP request. `tools` defaults to the full set (OAuth users); agent tokens get a narrower one. */
export async function handleMcp(req: Request, db: D1Database, userId: string, tools?: PaTool[]): Promise<Response> {
  const server = buildServer(db, userId, tools);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // Response bodies are fully buffered in JSON mode, so it's safe to close.
    await server.close();
  }
}
