#!/usr/bin/env node
// Register an Agentlytics PA user (only registered emails can sign in through
// OAuth). Usage:
//   npm run pa:add-user -- <email> "<name>" [--admin] [--remote]
// Without --remote it writes to the local dev D1. The user id is a slug of the
// email's local part (ann.lee@x.com → ann-lee), suffixed if already taken.

import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [email, name = ""] = args.filter((a) => !a.startsWith("--"));

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Usage: npm run pa:add-user -- <email> "<name>" [--admin] [--remote]');
  process.exit(1);
}

const target = flags.has("--remote") ? "--remote" : "--local";
const role = flags.has("--admin") ? "admin" : "user";
const sql = (s) => `'${String(s).replace(/'/g, "''")}'`;

function d1(command) {
  const out = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "agentlytics", target, "--json", "--command", command],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  return JSON.parse(out)[0]?.results ?? [];
}

const existing = d1(`SELECT id, role FROM users WHERE lower(email) = lower(${sql(email)})`);
if (existing.length) {
  console.log(`${email} is already registered as "${existing[0].id}" (${existing[0].role}).`);
  process.exit(0);
}

const base =
  email
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "user";
const taken = new Set(d1(`SELECT id FROM users WHERE id = ${sql(base)} OR id LIKE ${sql(`${base}-%`)}`).map((r) => r.id));
let id = base;
for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;

d1(
  `INSERT INTO users (id, email, name, role) VALUES (${sql(id)}, ${sql(email)}, ${sql(name)}, ${sql(role)});
   INSERT OR IGNORE INTO settings (user_id, writing_style) VALUES (${sql(id)}, '');`,
);
console.log(`Added ${email} as "${id}" (${role}) to the ${target.slice(2)} database. They can now connect via OAuth.`);
