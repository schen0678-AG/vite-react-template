// node --test agents/test — scheduler helpers (phase-4.md test scenarios that
// don't need Gmail or Claude: sender filter, attachment handling, links).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addressOf,
  checkSender,
  emailMarkdown,
  gmailLink,
  htmlToText,
  imageFileName,
  inboxQuery,
  parseAllowed,
  parseMessage,
} from "../lib/gmail.mjs";
import { claudeArgs, lastJsonLine } from "../lib/claude.mjs";

const b64 = (s) => Buffer.from(s).toString("base64url");
const GMAIL_AUTH = {
  name: "Authentication-Results",
  value:
    "mx.google.com; dkim=pass header.i=@gmail.com header.s=20230601 header.b=abc; spf=pass (google.com: domain of schen0678@gmail.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=schen0678@gmail.com; dmarc=pass (p=NONE sp=QUARANTINE dis=NONE) header.from=gmail.com",
};
const allowed = parseAllowed("schen0678@gmail.com, steven@work.example");

test("allowlist parsing and addresses", () => {
  assert.deepEqual([...allowed], ["schen0678@gmail.com", "steven@work.example"]);
  assert.equal(addressOf("Steven Chen <SChen0678@Gmail.com>"), "schen0678@gmail.com");
  assert.equal(addressOf("plain@x.com"), "plain@x.com");
});

test("an allowed, authenticated sender is processed", () => {
  const r = checkSender([{ name: "From", value: "Steven <schen0678@gmail.com>" }, GMAIL_AUTH], allowed);
  assert.deepEqual(r, { ok: true, from: "schen0678@gmail.com" });
});

test("a sender not in PA_ALLOWED_SENDERS is ignored", () => {
  const r = checkSender([{ name: "From", value: "Mallory <m@evil.example>" }, GMAIL_AUTH], allowed);
  assert.equal(r.ok, false);
  assert.match(r.reason, /PA_ALLOWED_SENDERS/);
});

test("a spoofed From (no Gmail authentication) is ignored", () => {
  const spoof = {
    name: "Authentication-Results",
    value: "mx.google.com; spf=pass smtp.mailfrom=bounce@evil.example; dkim=pass header.i=@evil.example; dmarc=fail header.from=gmail.com",
  };
  assert.equal(checkSender([{ name: "From", value: "schen0678@gmail.com" }, spoof], allowed).ok, false);
  // A forged header further down doesn't count — only Gmail's own (the first mx.google.com one).
  const forged = { name: "Authentication-Results", value: "evil.example; dmarc=pass" };
  assert.equal(checkSender([{ name: "From", value: "schen0678@gmail.com" }, forged], allowed).ok, false);
  assert.equal(checkSender([{ name: "From", value: "schen0678@gmail.com" }], allowed).ok, false);
});

test("DKIM pass for the From domain is enough without DMARC", () => {
  const dkimOnly = { name: "Authentication-Results", value: "mx.google.com; dkim=pass header.i=@work.example header.s=s1" };
  assert.equal(checkSender([{ name: "From", value: "steven@work.example" }, dkimOnly], allowed).ok, true);
});

test("Gmail link and query", () => {
  assert.equal(
    gmailLink("schen0678pa@gmail.com", "18c2f0a1"),
    "https://mail.google.com/mail/u/?authuser=schen0678pa@gmail.com#all/18c2f0a1",
  );
  assert.equal(inboxQuery(), "in:inbox is:unread -label:agentlytics-done -label:agentlytics-failed");
});

const message = {
  id: "18c2f0a1",
  payload: {
    mimeType: "multipart/mixed",
    headers: [
      { name: "From", value: "Steven <schen0678@gmail.com>" },
      { name: "Subject", value: "Fwd: report by 3pm" },
      { name: "Date", value: "Wed, 3 Dec 2026 09:00:00 +1000" },
    ],
    parts: [
      {
        mimeType: "multipart/alternative",
        parts: [
          { mimeType: "text/plain", body: { data: b64("Please submit the report by 3pm.\n") } },
          { mimeType: "text/html", body: { data: b64("<p>Please submit the report by 3pm.</p>") } },
        ],
      },
      { mimeType: "image/png", filename: "", body: { size: 2048, data: b64("PNGDATA") } },
      { mimeType: "image/jpeg", filename: "wechat.jpg", body: { size: 50_000, attachmentId: "att-img" } },
      { mimeType: "application/pdf", filename: "Q3-report.pdf", body: { size: 3_000_000, attachmentId: "att-pdf" } },
    ],
  },
};

test("splits body, screenshots and reference-only attachments", () => {
  const m = parseMessage(message);
  assert.equal(m.text, "Please submit the report by 3pm.");
  assert.equal(m.subject, "Fwd: report by 3pm");
  assert.deepEqual(
    m.images.map((i) => [i.filename, i.mimeType, i.attachmentId]),
    [
      ["inline.png", "image/png", null],
      ["wechat.jpg", "image/jpeg", "att-img"],
    ],
  );
  // The PDF is listed by name only: no attachment id is kept, so it can't be fetched.
  assert.deepEqual(m.files, [{ filename: "Q3-report.pdf", mimeType: "application/pdf", size: 3_000_000 }]);
});

test("email.md lists the link, screenshots and attachment names", () => {
  const m = parseMessage(message);
  const md = emailMarkdown(m, gmailLink("schen0678pa@gmail.com", m.id), ["image-01.png", "image-02.jpg"]);
  assert.match(md, /Gmail message link: https:\/\/mail\.google\.com\/mail\/u\/\?authuser=schen0678pa@gmail\.com#all\/18c2f0a1/);
  assert.match(md, /- image-02\.jpg/);
  assert.match(md, /- Q3-report\.pdf \(application\/pdf, 2\.9 MB\)/);
});

test("HTML-only bodies become text with links kept", () => {
  assert.equal(
    htmlToText('<div>New NSW incentive&nbsp;policy</div><p>See <a href="https://nsw.gov.au/x">the rules</a></p>'),
    "New NSW incentive policy\nSee the rules (https://nsw.gov.au/x)",
  );
  const m = parseMessage({ id: "1", payload: { mimeType: "text/html", headers: [], body: { data: b64("<b>Hi</b><br>there") } } });
  assert.equal(m.text, "Hi\nthere");
});

test("image file names are safe", () => {
  assert.equal(imageFileName(0, "../../etc/passwd.png", "image/png"), "image-01.png");
  assert.equal(imageFileName(9, "", "image/jpeg"), "image-10.jpeg");
});

test("Claude is sandboxed: Agentlytics MCP only, Read in the run folder only", () => {
  const args = claudeArgs({ agent: "pa-inbox", prompt: "p", mcpConfig: "/run/agentlytics/mcp-pa-inbox.json", readDir: "/work/run-1" });
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after("--agent"), "pa-inbox");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(after("--tools"), "Read,Skill");
  assert.equal(after("--permission-mode"), "dontAsk");
  assert.ok(args.includes("Read(//work/run-1/**)"));
  assert.ok(!args.some((a) => /Bash|Write|Edit|WebFetch/.test(a)));
});

test("the agent's result line is the last JSON line", () => {
  assert.deepEqual(lastJsonLine('Filed it.\n{"result": "Created ACT-012", "items": ["ACT-012"]}'), {
    result: "Created ACT-012",
    items: ["ACT-012"],
  });
  assert.deepEqual(lastJsonLine('{"error": "tools down"}'), { error: "tools down" });
  assert.equal(lastJsonLine("no json here"), null);
});
