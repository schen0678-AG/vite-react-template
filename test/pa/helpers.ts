// Shared MCP test helpers. Tokens are real OAuth access tokens issued by the
// provider: the test completes an authorization directly through the library's
// helpers (skipping the consent page and Google, which can't run here) and
// exchanges the code at /token like any MCP client would.

import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { PA_SCOPES, providerOptions } from "../../src/worker/pa/oauth";

export const ORIGIN = "https://agentlytics.test";
const REDIRECT = "https://client.test/callback";

function b64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function addUser(id: string, email: string, role: "admin" | "user" = "user") {
  await env.PA_DB.prepare("INSERT OR IGNORE INTO users (id, email, name, role) VALUES (?, ?, ?, ?)")
    .bind(id, email, id, role)
    .run();
}

/** Issue an access token for `userId` through the real authorization-code + PKCE flow. */
export async function tokenFor(userId: string): Promise<string> {
  const oauth = getOAuthApi(providerOptions(ORIGIN, { fetch: () => new Response(null, { status: 404 }) }), env);
  const client = await oauth.createClient({
    redirectUris: [REDIRECT],
    clientName: "test client",
    tokenEndpointAuthMethod: "none",
  });
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const { redirectTo } = await oauth.completeAuthorization({
    request: {
      responseType: "code",
      clientId: client.clientId,
      redirectUri: REDIRECT,
      scope: PA_SCOPES,
      state: "s",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      resource: `${ORIGIN}/mcp`,
    },
    userId,
    metadata: {},
    scope: PA_SCOPES,
    props: { userId },
  });
  const code = new URL(redirectTo).searchParams.get("code")!;
  const res = await exports.default.fetch(`${ORIGIN}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: client.clientId,
      code_verifier: verifier,
    }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

let rpcId = 0;

/** Raw JSON-RPC POST to an MCP path. `token` null sends no Authorization header. */
export async function mcpRequest(method: string, params: unknown, token: string | null, path = "/mcp") {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
}

export interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

/** An MCP client bound to one user's token. */
export function client(token: string) {
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const res = await mcpRequest("tools/call", { name, arguments: args }, token);
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: ToolResult }).result;
  };
  return {
    request: (method: string, params: unknown = {}) => mcpRequest(method, params, token),
    call,
    async json<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await call(name, args);
      if (result.isError) throw new Error(`${name} failed: ${result.content[0].text}`);
      return JSON.parse(result.content[0].text) as T;
    },
    /** Calls a tool that must fail; returns the parsed error body (or the raw text). */
    async error(name: string, args: Record<string, unknown> = {}) {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      try {
        return JSON.parse(text) as { error: string; errors?: { field: string; reason: string }[] };
      } catch {
        return { error: text };
      }
    },
  };
}

/** A valid seven-field agent definition (FEA-057), for tests that register agents. */
export function agentDefinition(role = "Test agent", approved: { name: string; approved_on: string }[] = []): string {
  const skills = approved.length
    ? `approved_skills:\n${approved.map((s) => `  - name: ${s.name}\n    approved_on: "${s.approved_on}"`).join("\n")}\n`
    : "approved_skills: []\n";
  return (
    `role: ${role}\ntriggers: [a test trigger]\nmemory: [test decisions]\ninputs: [test input]\n` +
    `outputs: [test output]\nboundaries: [never sends anything]\n${skills}`
  );
}
