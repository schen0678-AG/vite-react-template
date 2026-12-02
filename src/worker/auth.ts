import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { MiddlewareHandler } from "hono";

const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

// Cached at module scope. createRemoteJWKSet handles its own internal caching
// of fetched keys with a sensible TTL, and the Workers runtime keeps modules
// warm between requests on the same isolate.
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
function getJwks() {
  if (!jwks) jwks = createRemoteJWKSet(new URL(JWKS_URL));
  return jwks;
}

export interface GoogleUser {
  sub: string;
  email: string;
  name: string;
  picture?: string;
}

export type AuthedVars = { user: GoogleUser };

// Routes that should remain public (no Authorization header required).
function isPublic(path: string): boolean {
  if (path === "/api/" || path === "/api") return true; // health probe
  if (path.startsWith("/api/pa/")) return true; // Agentlytics website: own session-cookie auth (pa/web.ts)
  return false;
}

// Comma-separated allowlist. Empty/unset → any signed-in Google user is allowed.
// Domain entries (e.g. "@yourco.com") allowlist a whole Workspace/Gmail domain.
function isEmailAllowed(email: string, allowedEmails: string | undefined): boolean {
  const list = (allowedEmails ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return true;
  const e = email.toLowerCase();
  return list.some((entry) =>
    entry.startsWith("@") ? e.endsWith(entry) : e === entry,
  );
}

export type IdTokenCheck =
  | { ok: true; user: GoogleUser }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Verify a Google ID token (signature, issuer, audience) and require a
 * Google-verified email. Shared by the /api/* middleware and the PA OAuth
 * callback (worker/pa/oauth.ts).
 */
export async function verifyGoogleIdToken(idToken: string, clientId: string): Promise<IdTokenCheck> {
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(idToken, getJwks(), {
      issuer: ISSUERS,
      audience: clientId,
    });
    payload = verified.payload;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "invalid token";
    return { ok: false, status: 401, error: `Auth failed: ${msg}` };
  }

  if (!payload.sub) return { ok: false, status: 401, error: "Token missing sub" };

  // Require Google to have verified the email (otherwise anyone could claim
  // someone else's address via a custom OIDC payload).
  if ((payload as { email_verified?: boolean }).email_verified !== true) {
    return { ok: false, status: 403, error: "Email not verified with Google" };
  }

  return {
    ok: true,
    user: {
      sub: payload.sub,
      email: (payload as { email?: string }).email ?? "",
      name: (payload as { name?: string }).name ?? "",
      picture: (payload as { picture?: string }).picture,
    },
  };
}

export function googleAuth(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AuthedVars;
}> {
  return async (c, next) => {
    if (!c.req.path.startsWith("/api/")) return next();
    if (isPublic(c.req.path)) return next();

    const clientId = c.env.GOOGLE_CLIENT_ID;
    if (!clientId) {
      return c.json(
        { error: "Server missing GOOGLE_CLIENT_ID — set it in .dev.vars or via wrangler secret put" },
        500,
      );
    }

    const header = c.req.header("Authorization") || "";
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) {
      return c.json({ error: "Missing bearer token" }, 401);
    }

    const checked = await verifyGoogleIdToken(m[1], clientId);
    if (!checked.ok) return c.json({ error: checked.error }, checked.status);
    const { user } = checked;

    if (!isEmailAllowed(user.email, c.env.ALLOWED_EMAILS)) {
      return c.json(
        { error: `Account ${user.email} is not authorized to access this app.` },
        403,
      );
    }

    c.set("user", user);
    await next();
  };
}
