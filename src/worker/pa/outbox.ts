// Outbox links (phase 2.5): turn a draft into something Steven's own email
// client opens as an unsent draft. Pure functions, no I/O. Agentlytics never
// sends email — the client fills in Steven's account (no From header).

export interface DraftText {
  to: string; // comma-separated addresses
  cc?: string;
  subject: string;
  body: string;
}

// Some email clients truncate longer mailto links; callers point to the .eml instead.
export const MAILTO_MAX = 1900;

const CRLF = "\r\n";

export function splitAddresses(list: string | undefined): string[] {
  return (list ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
}

const crlf = (text: string) => text.replace(/\r?\n/g, CRLF);

/** `mailto:` link for the draft, or null when it's too long for a mail client. */
export function buildMailto(draft: DraftText): string | null {
  const addr = (list: string | undefined) =>
    splitAddresses(list)
      .map((a) => encodeURIComponent(a).replace(/%40/g, "@"))
      .join(",");
  const params: string[] = [];
  const cc = addr(draft.cc);
  if (cc) params.push(`cc=${cc}`);
  params.push(`subject=${encodeURIComponent(draft.subject)}`);
  params.push(`body=${encodeURIComponent(crlf(draft.body))}`);
  const url = `mailto:${addr(draft.to)}?${params.join("&")}`;
  return url.length > MAILTO_MAX ? null : url;
}

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const utf8 = (s: string) => new TextEncoder().encode(s);

// RFC 2047 encoded-words, each ≤ 75 chars (≤ 45 UTF-8 bytes of payload), split
// on code-point boundaries and folded onto continuation lines.
function encodeHeader(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = "";
  for (const ch of text) {
    if (utf8(chunk + ch).length > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${b64(utf8(w))}?=`).join(`${CRLF} `);
}

/** RFC 5322 message that opens as an editable unsent draft in desktop email clients. */
export function buildEml(draft: DraftText): string {
  const headers = [`To: ${splitAddresses(draft.to).join(", ")}`];
  const cc = splitAddresses(draft.cc);
  if (cc.length) headers.push(`Cc: ${cc.join(", ")}`);
  headers.push(
    `Subject: ${encodeHeader(draft.subject)}`,
    "X-Unsent: 1",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  );
  const body = b64(utf8(crlf(draft.body))).replace(/.{76}(?=.)/g, `$&${CRLF}`);
  return headers.join(CRLF) + CRLF + CRLF + body + CRLF;
}
