// Install keys (migration 0014): the skills pack is private. The page
// /setup/install.sh stays public (it holds no skills), but
// /setup/claude-setup.tgz is served only to a request whose
// `Authorization: Bearer ink_...` matches a live key of an existing user.
// Keys are issued and revoked on Settings -> Install keys; only the SHA-256
// is stored and the plaintext is returned once.

import type { Context } from "hono";
import { hashToken } from "./agents";

export const INSTALL_KEY_PREFIX = "ink_";
export const PACK_PATH = "/setup/claude-setup.tgz";

export interface InstallKey {
  id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function listInstallKeys(db: D1Database, userId: string): Promise<InstallKey[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, created_at, last_used_at, revoked_at FROM install_keys
       WHERE user_id = ? ORDER BY revoked_at IS NOT NULL, id DESC`,
    )
    .bind(userId)
    .all<InstallKey>();
  return results;
}

/** Issues a new key; returns the plaintext (shown once). */
export async function issueInstallKey(db: D1Database, userId: string, name: string): Promise<{ id: number; key: string }> {
  const key = INSTALL_KEY_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const row = await db
    .prepare("INSERT INTO install_keys (user_id, name, key_hash) VALUES (?, ?, ?) RETURNING id")
    .bind(userId, name, await hashToken(key))
    .first<{ id: number }>();
  return { id: row!.id, key };
}

export async function revokeInstallKey(db: D1Database, userId: string, id: number): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE install_keys SET revoked_at = datetime('now')
       WHERE user_id = ? AND id = ? AND revoked_at IS NULL RETURNING id`,
    )
    .bind(userId, id)
    .first();
  return Boolean(row);
}

/** True when the bearer key is live and its owner still exists; records the use. */
export async function checkInstallKey(db: D1Database, authorization: string | undefined): Promise<boolean> {
  const key = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!key?.startsWith(INSTALL_KEY_PREFIX)) return false;
  const row = await db
    .prepare(
      `UPDATE install_keys SET last_used_at = datetime('now')
       WHERE key_hash = ? AND revoked_at IS NULL AND user_id IN (SELECT id FROM users) RETURNING id`,
    )
    .bind(await hashToken(key))
    .first();
  return Boolean(row);
}

/**
 * /setup/*: install.sh is public; the pack needs a live install key. Anything
 * else under /setup is not found. A refused request gets a plain 404 so the
 * pack's existence is not confirmed.
 */
export async function serveSetup(c: Context<{ Bindings: Env }>) {
  const path = c.req.path;
  if (path === PACK_PATH) {
    if (!(await checkInstallKey(c.env.PA_DB, c.req.header("Authorization")))) return c.text("Not found", 404);
  } else if (path !== "/setup/install.sh") {
    return c.text("Not found", 404);
  }
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-store");
  return out;
}
