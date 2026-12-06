// Install keys: the skills pack (/setup/claude-setup.tgz) is served only with
// a live install key; install.sh stays public. Keys are issued and revoked
// from the website (session auth), stored hashed, scoped to their owner.

import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { checkInstallKey, issueInstallKey } from "../../src/worker/pa/install-keys";
import { SESSION_COOKIE, createSession } from "../../src/worker/pa/session";
import { ORIGIN, addUser } from "./helpers";

const USER = "install-key-owner";
const OTHER = "install-key-other";
let cookie = "";
let otherCookie = "";

const web = (path: string, init: RequestInit = {}, c = cookie) =>
  exports.default.fetch(
    new Request(`${ORIGIN}/api/pa${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${c}`, ...(init.headers ?? {}) },
    }),
  );
const pack = (key?: string) =>
  exports.default.fetch(new Request(`${ORIGIN}/setup/claude-setup.tgz`, key ? { headers: { Authorization: `Bearer ${key}` } } : {}));

beforeAll(async () => {
  await addUser(USER, `${USER}@example.com`);
  await addUser(OTHER, `${OTHER}@example.com`);
  cookie = await createSession(env as never, USER);
  otherCookie = await createSession(env as never, OTHER);
});

describe("install keys", () => {
  it("refuses the pack without a key, with a bad key and with a wrong prefix", async () => {
    expect((await pack()).status).toBe(404);
    expect((await pack("ink_not-a-real-key")).status).toBe(404);
    expect((await pack("agt_something")).status).toBe(404);
  });

  it("issues a key once, stores only its hash, and accepts it", async () => {
    const res = await web("/install-keys", { method: "POST", body: JSON.stringify({ name: "work laptop" }) });
    expect(res.status).toBe(200);
    const { id, key } = (await res.json()) as { id: number; key: string };
    expect(key).toMatch(/^ink_[A-Za-z0-9_-]{43}$/);
    const row = await env.PA_DB.prepare("SELECT * FROM install_keys WHERE id = ?").bind(id).first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(key);
    expect(await checkInstallKey(env.PA_DB, `Bearer ${key}`)).toBe(true);
    const list = (await (await web("/install-keys")).json()) as { keys: { id: number; last_used_at: string | null }[] };
    expect(list.keys.find((k) => k.id === id)?.last_used_at).not.toBeNull();
    expect(JSON.stringify(list)).not.toContain(key);
  });

  it("stops accepting a revoked key; another user cannot see or revoke it", async () => {
    const { id, key } = await issueInstallKey(env.PA_DB, USER, "old mac");
    const others = (await (await web("/install-keys", {}, otherCookie)).json()) as { keys: unknown[] };
    expect(others.keys).toHaveLength(0);
    expect((await web(`/install-keys/${id}`, { method: "DELETE" }, otherCookie)).status).toBe(404);
    expect(await checkInstallKey(env.PA_DB, `Bearer ${key}`)).toBe(true);
    expect((await web(`/install-keys/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(await checkInstallKey(env.PA_DB, `Bearer ${key}`)).toBe(false);
    expect((await pack(key)).status).toBe(404);
  });

  it("rejects a key without a name and needs a session", async () => {
    expect((await web("/install-keys", { method: "POST", body: JSON.stringify({ name: " " }) })).status).toBe(400);
    expect((await web("/install-keys", { method: "POST", body: "{}" }, "")).status).toBe(401);
  });

  it("does not serve other paths under /setup", async () => {
    expect((await exports.default.fetch(new Request(`${ORIGIN}/setup/claude-setup/install.mjs`))).status).toBe(404);
  });
});
