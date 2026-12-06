// Content hashes for req-tidier (phase-5.md §2). A requirement or feature is
// due for tidying when its content_hash differs from tidied_hash. The hash
// covers type, title, summary and detail_yaml without `links`, so appending a
// plan link (plan-writer) doesn't count as an edit. Projects are never tidied.

import { parse } from "yaml";

/** Minutes a requirement and its features must sit unedited before req-tidier touches them. */
export const TIDY_QUIET_MINUTES = 15;

export interface Hashable {
  type: string;
  title: string | null;
  summary: string | null;
  detail_yaml: string | null;
}

/** JSON with sorted keys, so YAML key order and formatting don't change the hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function detailWithoutLinks(text: string | null): unknown {
  if (!text?.trim()) return {};
  try {
    const data = parse(text);
    if (!data || typeof data !== "object") return data ?? {};
    // links and tags are bookkeeping, not content: editing them never queues the tidier
    const rest = { ...(data as Record<string, unknown>) };
    delete rest.links;
    delete rest.tags;
    return rest;
  } catch {
    return text; // unparsable YAML still hashes, as raw text
  }
}

export async function contentHash(node: Hashable): Promise<string> {
  const text = canonical({
    type: node.type,
    title: (node.title ?? "").trim(),
    summary: (node.summary ?? "").trim(),
    detail: detailWithoutLinks(node.detail_yaml),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Recomputes and stores content_hash for a requirement or feature after a write.
 * With markTidied the node is also marked tidied (req-tidier's own writes).
 * Returns the hash, or null for projects and missing rows.
 */
export async function refreshContentHash(
  db: D1Database,
  userId: string,
  id: number,
  opts: { markTidied?: boolean } = {},
): Promise<string | null> {
  const row = await db
    .prepare("SELECT type, title, summary, detail_yaml FROM nodes WHERE user_id = ? AND id = ?")
    .bind(userId, id)
    .first<Hashable>();
  if (!row || row.type === "project") return null;
  const hash = await contentHash(row);
  await db
    .prepare(
      `UPDATE nodes SET content_hash = ?1${opts.markTidied ? ", tidied_hash = ?1" : ""} WHERE user_id = ?2 AND id = ?3`,
    )
    .bind(hash, userId, id)
    .run();
  return hash;
}
