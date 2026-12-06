// OAuth 2.1 for the Agentlytics MCP server (@cloudflare/workers-oauth-provider).
// This Worker is the authorization server and the resource (/mcp). MCP clients
// (claude.ai connectors, Claude Code) register themselves (DCR), Steven approves
// the client on a consent page, then signs in with Google; the Google email is
// matched against `users` — only pre-registered users get a token
// (scripts/pa-add-user.mjs). The token's props carry the user_id every tool uses.

import {
  AuthorizationError,
  CimdFetchError,
  OAuthProvider,
  authorizationErrorRedirect,
  type ConsentDescription,
  type OAuthHelpers,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import type { Hono } from "hono";
import { verifyGoogleIdToken } from "../auth";
import { AGENT_MCP_PATH, handleAgentMcp } from "./agents";
import { DEFAULT_MODEL, recordUsage, reviewClient } from "./chat";
import { coReview } from "./coreview";
import { handleMcp } from "./mcp";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- extends the global Cloudflare.Env
  namespace Cloudflare {
    interface Env {
      // Injected by OAuthProvider into the default handler's env.
      OAUTH_PROVIDER: OAuthHelpers;
    }
  }
}

/** What an access token carries; handlers read it from ctx.props. */
export interface PaProps {
  userId: string;
}

export const PA_SCOPES = ["pa"];
export const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const CALLBACK_PATH = "/oauth/google/callback";

/* ── Protected resource: /mcp ──────────────────────────────── */

const mcpApiHandler = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { userId } = (ctx as ExecutionContext & { props: PaProps }).props;
    // A user removed after their token was issued loses access immediately.
    const user = await env.PA_DB.prepare("SELECT id FROM users WHERE id = ?").bind(userId).first();
    if (!user) {
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
        { status: 401 },
      );
    }
    return handleMcp(req, env.PA_DB, userId);
  },
};

/* ── Provider (one per origin: the resource URL must be absolute) ── */

type Fetcher = { fetch(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> };

export function providerOptions(origin: string, defaultHandler: Fetcher): OAuthProviderOptions<Env> {
  return {
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler,
    defaultHandler: defaultHandler as OAuthProviderOptions<Env>["defaultHandler"],
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: PA_SCOPES,
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      resource_name: "Agentlytics",
    },
  };
}

/**
 * Wraps the Hono app: /mcp needs an OAuth token; /agent-mcp takes an agent
 * token instead (agents.ts — the laptop container can't run an OAuth flow);
 * everything else reaches the app.
 */
export function withOAuth(app: Fetcher): Fetcher {
  const providers = new Map<string, OAuthProvider<Env>>();
  return {
    fetch(req, env, ctx) {
      const url = new URL(req.url);
      if (url.pathname === AGENT_MCP_PATH) {
        // FEA-061: an agent's solar action or requirement is co-reviewed after the write.
        return handleAgentMcp(req, env, (userId, write) => {
          const client = reviewClient(env);
          if (!client) return;
          ctx.waitUntil(
            coReview({
              db: env.PA_DB,
              userId,
              write,
              client,
              model: DEFAULT_MODEL,
              recordUsage: (model, usage) => recordUsage(env.PA_DB, userId, model, usage),
            }).catch((err) => console.error("co-review failed", err)),
          );
        });
      }
      const origin = url.origin;
      let provider = providers.get(origin);
      if (!provider) {
        provider = new OAuthProvider<Env>(providerOptions(origin, app));
        providers.set(origin, provider);
      }
      return provider.fetch(req, env, ctx);
    },
  };
}

/* ── Pages ─────────────────────────────────────────────────── */

const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --bg:#f7f7f5; --fg:#1b1b1a; --muted:#6b6b66; --card:#fff; --line:#e3e3de; --accent:#2f6f5e; }
  @media (prefers-color-scheme: dark) { :root { --bg:#141413; --fg:#ececea; --muted:#9a9a94; --card:#1d1d1b; --line:#2e2e2b; --accent:#6fb59f; } }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { max-width:420px; margin:12vh auto; padding:0 16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:24px; }
  h1 { font-size:20px; margin:0 0 12px; }
  p { margin:0 0 12px; color:var(--muted); }
  strong { color:var(--fg); }
  .warn { color:var(--fg); }
  .row { display:flex; gap:8px; margin-top:20px; }
  button { font:inherit; padding:8px 16px; border-radius:8px; border:1px solid var(--line); background:transparent; color:var(--fg); cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
</style></head>
<body><main><div class="card">${body}</div></main></body></html>`;
}

function consentPage(d: ConsentDescription, handle: string): string {
  const origin = d.clientDomain
    ? `Published by <strong>${esc(d.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  return page(
    `Authorize ${d.clientName}`,
    `<h1>Allow ${esc(d.clientName)} to use your Agentlytics?</h1>
<p>${origin} Access will be sent to <strong>${esc(d.redirectHost)}</strong>.</p>
${
  d.redirectIsLoopback
    ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>'
    : ""
}
<p>It will be able to read and change your projects, requirements, features, actions and contacts. You sign in with Google next.</p>
<form method="post">
  <input type="hidden" name="handle" value="${esc(handle)}">
  <div class="row"><button class="primary" name="decision" value="approve">Allow</button>
  <button name="decision" value="deny">Deny</button></div>
</form>`,
  );
}

export function messagePage(title: string, message: string, status: number): Response {
  return new Response(page(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/* ── PKCE for the Google hop ───────────────────────────────── */

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...arr)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function s256(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

/* ── Routes ────────────────────────────────────────────────── */

// Errors that must be rendered, never redirected (consent-page.md in the library docs).
function handleAuthError(err: unknown): Response {
  if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
  if (err instanceof AuthorizationError) return messagePage("Can't continue", err.description, 400);
  if (err instanceof CimdFetchError) return messagePage("Can't continue", "This app could not be verified.", 400);
  throw err;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerOAuthRoutes(app: Hono<any>) {
  app.get("/authorize", async (c) => {
    try {
      const oauth = c.env.OAUTH_PROVIDER as OAuthHelpers;
      const request = await oauth.parseAuthRequest(c.req.raw);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    } catch (err) {
      return handleAuthError(err);
    }
  });

  // Consent submitted. Only after approval does the Google redirect start.
  app.post("/authorize", async (c) => {
    try {
      const env = c.env as Env;
      const oauth = env.OAUTH_PROVIDER;
      const form = await c.req.raw.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(c.req.raw, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
        return messagePage("Sign-in unavailable", "Server is missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.", 500);
      }
      const approved = await oauth.approveConsent(c.req.raw, handle, { scope: PA_SCOPES });
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const { state, headers } = await oauth.beginUpstream(approved.request, {
        data: { verifier },
        headers: approved.headers,
      });
      const google = new URL(GOOGLE_AUTHORIZE);
      google.search = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        redirect_uri: new URL(CALLBACK_PATH, c.req.url).toString(),
        response_type: "code",
        scope: "openid email profile",
        state,
        code_challenge: await s256(verifier),
        code_challenge_method: "S256",
        prompt: "select_account",
      }).toString();
      headers.set("Location", google.toString());
      return new Response(null, { status: 302, headers });
    } catch (err) {
      return handleAuthError(err);
    }
  });

  app.get(CALLBACK_PATH, async (c) => {
    try {
      const env = c.env as Env;
      const oauth = env.OAUTH_PROVIDER;
      const { request, data, headers } = await oauth.finishUpstream<{ verifier: string }>(c.req.raw);
      const code = c.req.query("code");
      if (c.req.query("error") || !code) {
        headers.set("Location", authorizationErrorRedirect(request, "access_denied"));
        return new Response(null, { status: 302, headers });
      }

      const tokenRes = await fetch(GOOGLE_TOKEN, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: new URL(CALLBACK_PATH, c.req.url).toString(),
          grant_type: "authorization_code",
          code_verifier: data.verifier,
        }),
      });
      const tokens = (await tokenRes.json().catch(() => ({}))) as { id_token?: string };
      if (!tokenRes.ok || !tokens.id_token) {
        return messagePage("Sign-in failed", "Google did not return an identity. Please try connecting again.", 502);
      }
      const checked = await verifyGoogleIdToken(tokens.id_token, env.GOOGLE_CLIENT_ID);
      if (!checked.ok) return messagePage("Sign-in failed", checked.error, checked.status);

      const user = await env.PA_DB.prepare("SELECT id FROM users WHERE lower(email) = lower(?)")
        .bind(checked.user.email)
        .first<{ id: string }>();
      if (!user) {
        return messagePage(
          "Not authorized",
          `${checked.user.email} doesn't have an Agentlytics account. Ask the admin to add you.`,
          403,
        );
      }

      const { redirectTo } = await oauth.completeAuthorization({
        request,
        userId: user.id,
        metadata: { email: checked.user.email },
        scope: request.scope.length ? request.scope : PA_SCOPES,
        props: { userId: user.id } satisfies PaProps,
      });
      headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers });
    } catch (err) {
      return handleAuthError(err);
    }
  });
}
