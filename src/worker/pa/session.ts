// Website login for Agentlytics (phase 3). Same identity rule as the MCP OAuth
// flow: sign in with Google, the email must match a row in `users`. The result
// is an HttpOnly session cookie (pa_sid) backed by KV — the website never sees
// a token. Separate from the /api/* Google ID-token auth used by /math and /crm.

import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { verifyGoogleIdToken } from "../auth";
import { GOOGLE_AUTHORIZE, GOOGLE_TOKEN, messagePage, s256 } from "./oauth";

export const SESSION_COOKIE = "pa_sid";
const SESSION_TTL = 60 * 60 * 24 * 30; // 30 days
const LOGIN_TTL = 60 * 10;
const CALLBACK_PATH = "/pa/login/callback";

const sessionKey = (sid: string) => `pa_session:${sid}`;
const loginKey = (state: string) => `pa_login:${state}`;

interface SessionData {
  userId: string;
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Only same-site paths, so the login can't be used as an open redirect. */
function safeNext(next: string | undefined): string {
  return next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/assistant";
}

export async function createSession(env: Env, userId: string): Promise<string> {
  const sid = randomId();
  await env.OAUTH_KV.put(sessionKey(sid), JSON.stringify({ userId } satisfies SessionData), {
    expirationTtl: SESSION_TTL,
  });
  return sid;
}

/** The signed-in PA user id, or null. A deleted user's session stops working at once. */
export async function sessionUser(c: Context<{ Bindings: Env }>): Promise<{ id: string; role: string } | null> {
  const sid = getCookie(c, SESSION_COOKIE);
  if (!sid) return null;
  const data = await c.env.OAUTH_KV.get<SessionData>(sessionKey(sid), "json");
  if (!data) return null;
  return c.env.PA_DB.prepare("SELECT id, role FROM users WHERE id = ?")
    .bind(data.userId)
    .first<{ id: string; role: string }>();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerSessionRoutes(app: Hono<any>) {
  app.get("/pa/login", async (c) => {
    const env = c.env as Env;
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return messagePage("Sign-in unavailable", "Server is missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.", 500);
    }
    const state = randomId();
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    await env.OAUTH_KV.put(loginKey(state), JSON.stringify({ verifier, next: safeNext(c.req.query("next")) }), {
      expirationTtl: LOGIN_TTL,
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
    return c.redirect(google.toString(), 302);
  });

  app.get(CALLBACK_PATH, async (c) => {
    const env = c.env as Env;
    const state = c.req.query("state") ?? "";
    const pending = state ? await env.OAUTH_KV.get<{ verifier: string; next: string }>(loginKey(state), "json") : null;
    if (!pending) return messagePage("Sign-in expired", "Please start signing in again.", 400);
    await env.OAUTH_KV.delete(loginKey(state));
    const code = c.req.query("code");
    if (c.req.query("error") || !code) return messagePage("Sign-in cancelled", "Google sign-in was not completed.", 400);

    const tokenRes = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: new URL(CALLBACK_PATH, c.req.url).toString(),
        grant_type: "authorization_code",
        code_verifier: pending.verifier,
      }),
    });
    const tokens = (await tokenRes.json().catch(() => ({}))) as { id_token?: string };
    if (!tokenRes.ok || !tokens.id_token) {
      return messagePage("Sign-in failed", "Google did not return an identity. Please try again.", 502);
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

    setCookie(c, SESSION_COOKIE, await createSession(env, user.id), {
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_TTL,
    });
    return c.redirect(pending.next, 302);
  });

  app.post("/pa/logout", async (c) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) await (c.env as Env).OAUTH_KV.delete(sessionKey(sid));
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
    return c.json({ ok: true });
  });
}
