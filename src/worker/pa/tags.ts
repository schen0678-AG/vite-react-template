// Tags on projects, requirements and features (FEA-031). The source of truth
// is the `tags:` list in detail_yaml; nodes.tags holds a JSON copy for
// filtering. A node's effective tags are its own plus its ancestors'; for a
// reserved pair the most specific level wins.

/** Reserved pairs: only one of each may apply to an item. */
export const TAG_PAIRS: readonly (readonly [string, string])[] = [
  ["work", "personal"],
  ["risk:low", "risk:high"],
];

export interface TagInfo {
  tags: string[];
  effective_tags: string[];
  /** Which machine runs it; "nowhere" when no work/personal tag applies. */
  runs_on: "work" | "personal" | "nowhere";
  /** risk:high when no risk tag applies anywhere. */
  risk: "risk:low" | "risk:high";
}

/** Parse the nodes.tags column (a JSON array); anything else counts as no tags. */
export function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((t): t is string => typeof t === "string");
  if (typeof raw !== "string" || !raw) return [];
  try {
    return parseTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** Tags from parsed detail_yaml data. */
export function tagsFromYaml(data: Record<string, unknown> | undefined): string[] {
  return parseTags(data?.tags);
}

/** Reserved pairs set together on one item, e.g. ["work", "personal"]. */
export function conflictingPairs(tags: string[]): (readonly [string, string])[] {
  return TAG_PAIRS.filter(([a, b]) => tags.includes(a) && tags.includes(b));
}

/**
 * Effective tags from most to least specific level (own, parent, grandparent).
 * Free tags are unioned; for a reserved pair the first level that has either
 * one decides.
 */
export function effectiveTags(levels: string[][]): string[] {
  const reserved = new Set(TAG_PAIRS.flat());
  const out = new Set<string>();
  for (const level of levels) for (const t of level) if (!reserved.has(t)) out.add(t);
  for (const pair of TAG_PAIRS) {
    const level = levels.find((l) => pair.some((t) => l.includes(t)));
    const pick = level && pair.find((t) => level.includes(t));
    if (pick) out.add(pick);
  }
  return [...out].sort();
}

export function tagInfo(own: unknown, parent?: unknown, grandparent?: unknown): TagInfo {
  const tags = parseTags(own);
  const effective = effectiveTags([tags, parseTags(parent), parseTags(grandparent)]);
  return {
    tags,
    effective_tags: effective,
    runs_on: effective.includes("work") ? "work" : effective.includes("personal") ? "personal" : "nowhere",
    risk: effective.includes("risk:low") ? "risk:low" : "risk:high",
  };
}

/** Pull `tag:<name>` tokens out of a search string. */
export function splitTagQuery(text: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const rest = text
    .split(/\s+/)
    .filter((word) => {
      const m = /^tag:(.+)$/i.exec(word);
      if (m) tags.push(m[1].toLowerCase());
      return !m;
    })
    .join(" ")
    .trim();
  return { text: rest, tags };
}
