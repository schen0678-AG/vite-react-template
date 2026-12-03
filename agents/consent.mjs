// One-off: get the PA Gmail refresh token (docs/pa-ops.md "Phase 4 go-live").
// Run on the laptop (not in Docker): node agents/consent.mjs
// Reads GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET from agents/.env (a Desktop-app
// OAuth client in Steven's personal GCP project), opens Google consent for
// scope gmail.modify, checks the signed-in account is the PA Gmail, and writes
// GMAIL_REFRESH_TOKEN into agents/.env. Nothing leaves this machine except the
// calls to Google.

import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENV_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), ".env");
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";

function readEnv() {
  const env = {};
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}

function setEnv(key, value) {
  const text = readFileSync(ENV_FILE, "utf8");
  const re = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(ENV_FILE, re.test(text) ? text.replace(re, `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`);
}

const env = readEnv();
const account = env.PA_GMAIL || "schen0678pa@gmail.com";
if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
  console.error(`Put GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in ${ENV_FILE} first.`);
  process.exit(1);
}

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("hex");

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname !== "/") return res.writeHead(404).end();
  const done = (msg, code = 0) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end(msg);
    console.log(msg);
    server.close();
    process.exitCode = code;
  };
  if (url.searchParams.get("state") !== state) return done("State mismatch — run the script again.", 1);
  const code = url.searchParams.get("code");
  if (!code) return done(`Google returned: ${url.searchParams.get("error") ?? "no code"}`, 1);

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GMAIL_CLIENT_ID,
      client_secret: env.GMAIL_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }),
  });
  const tokens = await tokenRes.json();
  if (!tokenRes.ok) return done(`Token exchange failed: ${tokens.error} ${tokens.error_description ?? ""}`, 1);
  if (!tokens.refresh_token) return done("No refresh token returned — remove the app's access at myaccount.google.com/permissions and retry.", 1);

  const profile = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  }).then((r) => r.json());
  if (profile.emailAddress?.toLowerCase() !== account.toLowerCase()) {
    return done(`Signed in as ${profile.emailAddress}, not ${account}. Nothing saved — run again and pick ${account}.`, 1);
  }
  setEnv("GMAIL_REFRESH_TOKEN", tokens.refresh_token);
  done(`Saved GMAIL_REFRESH_TOKEN for ${account} to ${ENV_FILE}. You can close this tab.`);
});

let redirectUri = "";
server.listen(0, "127.0.0.1", () => {
  redirectUri = `http://127.0.0.1:${server.address().port}`;
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.search = new URLSearchParams({
    client_id: env.GMAIL_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    login_hint: account,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  console.log(`Sign in as ${account} (opening the browser):\n${auth}\n`);
  execFile(process.platform === "darwin" ? "open" : "xdg-open", [auth.toString()], () => {});
});
