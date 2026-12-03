// PA Gmail access for the scheduler (Gmail REST API over fetch, no SDK).
// Only the scheduler holds the Gmail credentials; Claude never sees them. The
// OAuth scope is gmail.modify: read, mark read, add labels — no sending.
// The pure helpers (parsing, sender checks, links) are exported for tests.

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export const DONE_LABEL = "agentlytics/done";
export const FAILED_LABEL = "agentlytics/failed";
const MAX_BODY_CHARS = 30_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 10;

/* ── Pure helpers ──────────────────────────────────────────── */

/** Unread inbox mail not yet handled. Gmail search writes "/" in label names as "-". */
export function inboxQuery() {
  const asSearch = (label) => label.replace(/[/\s]/g, "-");
  return `in:inbox is:unread -label:${asSearch(DONE_LABEL)} -label:${asSearch(FAILED_LABEL)}`;
}

export function gmailLink(account, messageId) {
  return `https://mail.google.com/mail/u/?authuser=${account}#all/${messageId}`;
}

export function header(headers, name) {
  const h = headers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

/** "Steven Chen <S@Gmail.com>" → "s@gmail.com". */
export function addressOf(from) {
  const m = from.match(/<([^>]+)>/);
  return (m ? m[1] : from).trim().toLowerCase();
}

export function parseAllowed(raw) {
  return new Set(
    (raw ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

const domainOf = (addr) => addr.split("@").pop()?.toLowerCase() ?? "";

/**
 * Did Gmail itself authenticate the From address? Only Gmail's own
 * Authentication-Results header counts (the first one, stamped by
 * mx.google.com) — a sender can add fake ones further down. Accept DMARC
 * pass, or DKIM / SPF pass for the From address's domain.
 */
export function senderAuthenticated(headers, fromAddr) {
  const results = headers.filter((h) => h.name.toLowerCase() === "authentication-results").map((h) => h.value);
  const gmail = results.find((v) => v.trim().toLowerCase().startsWith("mx.google.com"));
  if (!gmail) return false;
  const v = gmail.toLowerCase();
  if (/\bdmarc=pass\b/.test(v)) return true;
  const domain = domainOf(fromAddr);
  const dkim = v.match(/\bdkim=pass\b[^;]*header\.(?:i|d)=@?([^\s;]+)/);
  if (dkim && dkim[1].replace(/^.*@/, "") === domain) return true;
  const spf = v.match(/\bspf=pass\b[^;]*smtp\.mailfrom=([^\s;]+)/);
  if (spf && domainOf(spf[1]) === domain) return true;
  return false;
}

/** Whether a message should be processed: an allowed sender that Gmail authenticated. */
export function checkSender(headers, allowed) {
  const from = addressOf(header(headers, "From"));
  if (!allowed.has(from)) return { ok: false, from, reason: "sender not in PA_ALLOWED_SENDERS" };
  if (!senderAuthenticated(headers, from)) return { ok: false, from, reason: "sender not authenticated (DMARC/DKIM/SPF)" };
  return { ok: true, from };
}

export function decodeB64url(data) {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function htmlToText(html) {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
      const t = text.replace(/<[^>]+>/g, "").trim();
      return t && t !== href ? `${t} (${href})` : href;
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Splits a Gmail "full" message into what pa-inbox may use:
 * - text: the body (text/plain preferred, else HTML converted to text)
 * - images: image parts, inline or attached — screenshots, read by Claude
 * - files: every other attachment — name, type and size only (never fetched)
 */
export function parseMessage(msg) {
  const headers = msg.payload?.headers ?? [];
  const plain = [];
  const html = [];
  const images = [];
  const files = [];

  const walk = (part) => {
    const mime = (part.mimeType ?? "").toLowerCase();
    const filename = part.filename ?? "";
    const body = part.body ?? {};
    if (part.parts?.length) {
      part.parts.forEach(walk);
      return;
    }
    if (mime.startsWith("image/")) {
      images.push({
        filename: filename || `inline.${mime.split("/")[1] || "png"}`,
        mimeType: mime,
        size: body.size ?? 0,
        attachmentId: body.attachmentId ?? null,
        data: body.data ?? null,
      });
    } else if (filename) {
      files.push({ filename, mimeType: mime, size: body.size ?? 0 });
    } else if (mime === "text/plain" && body.data) {
      plain.push(decodeB64url(body.data).toString("utf8"));
    } else if (mime === "text/html" && body.data) {
      html.push(decodeB64url(body.data).toString("utf8"));
    }
  };
  if (msg.payload) walk(msg.payload);

  let text = plain.length ? plain.join("\n\n") : html.map(htmlToText).join("\n\n");
  if (text.length > MAX_BODY_CHARS) text = `${text.slice(0, MAX_BODY_CHARS)}\n\n[… body truncated]`;
  return {
    id: msg.id,
    from: header(headers, "From"),
    to: header(headers, "To"),
    date: header(headers, "Date"),
    subject: header(headers, "Subject"),
    text: text.trim(),
    images,
    files,
  };
}

/** The email.md that Claude reads. */
export function emailMarkdown(parsed, link, imageNames) {
  const kb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const lines = [
    `# ${parsed.subject || "(no subject)"}`,
    "",
    `- From: ${parsed.from}`,
    `- Date: ${parsed.date}`,
    `- Gmail message link: ${link}`,
    "",
    "## Body",
    "",
    parsed.text || "(empty body)",
    "",
    "## Screenshots / images (in this folder — read them)",
    "",
    ...(imageNames.length ? imageNames.map((n) => `- ${n}`) : ["(none)"]),
    "",
    "## Other attachments (references only — contents not available)",
    "",
    ...(parsed.files.length ? parsed.files.map((f) => `- ${f.filename} (${f.mimeType || "file"}, ${kb(f.size)})`) : ["(none)"]),
    "",
  ];
  return lines.join("\n");
}

/** Safe local file name for a saved image. */
export function imageFileName(index, filename, mimeType) {
  const ext = (filename.match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? mimeType.split("/")[1] ?? "png").toLowerCase();
  return `image-${String(index + 1).padStart(2, "0")}.${ext.replace(/[^a-z0-9]/g, "") || "png"}`;
}

export { MAX_IMAGE_BYTES, MAX_IMAGES };

/* ── API client ────────────────────────────────────────────── */

export class Gmail {
  constructor({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
    this.creds = { clientId, clientSecret, refreshToken };
    this.fetch = fetchImpl;
    this.token = null;
    this.tokenExpires = 0;
    this.labelIds = null;
  }

  async accessToken() {
    if (this.token && Date.now() < this.tokenExpires - 60_000) return this.token;
    const res = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Gmail token refresh failed: ${data.error ?? res.status} ${data.error_description ?? ""}`.trim());
    this.token = data.access_token;
    this.tokenExpires = Date.now() + (data.expires_in ?? 3600) * 1000;
    return this.token;
  }

  async api(path, init = {}) {
    const res = await this.fetch(`${API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json", ...init.headers },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Gmail ${init.method ?? "GET"} ${path.split("?")[0]} → ${res.status} ${data.error?.message ?? ""}`.trim());
    return data;
  }

  /** Ids of unread, unhandled inbox messages, oldest first. */
  async listPending() {
    const ids = [];
    let pageToken = "";
    do {
      const q = new URLSearchParams({ q: inboxQuery(), maxResults: "100" });
      if (pageToken) q.set("pageToken", pageToken);
      const page = await this.api(`/messages?${q}`);
      ids.push(...(page.messages ?? []).map((m) => m.id));
      pageToken = page.nextPageToken ?? "";
    } while (pageToken);
    return ids.reverse();
  }

  /** Headers only — enough to check the sender before fetching anything else. */
  async headers(id) {
    const q = new URLSearchParams({ format: "metadata" });
    for (const h of ["From", "Authentication-Results"]) q.append("metadataHeaders", h);
    return (await this.api(`/messages/${id}?${q}`)).payload?.headers ?? [];
  }

  async message(id) {
    return this.api(`/messages/${id}?format=full`);
  }

  async imageBytes(messageId, image) {
    if (image.data) return decodeB64url(image.data);
    const att = await this.api(`/messages/${messageId}/attachments/${image.attachmentId}`);
    return decodeB64url(att.data);
  }

  async ensureLabels() {
    if (this.labelIds) return this.labelIds;
    const { labels = [] } = await this.api("/labels");
    const ids = {};
    for (const name of [DONE_LABEL, FAILED_LABEL]) {
      const found = labels.find((l) => l.name === name);
      ids[name] = found
        ? found.id
        : (
            await this.api("/labels", {
              method: "POST",
              body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }),
            })
          ).id;
    }
    this.labelIds = ids;
    return ids;
  }

  /** Marks read and adds the done / failed label. */
  async finish(id, label) {
    const ids = await this.ensureLabels();
    await this.api(`/messages/${id}/modify`, {
      method: "POST",
      body: JSON.stringify({ addLabelIds: [ids[label]], removeLabelIds: ["UNREAD"] }),
    });
  }
}
