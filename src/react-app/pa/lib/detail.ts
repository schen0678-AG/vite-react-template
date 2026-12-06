// detail_yaml ⇄ form values. The page never shows YAML: it parses it into
// these fields, edits them, and sends the whole YAML back (server validates).

import { parse, stringify } from "yaml";

export interface ContextPoint {
  point: string;
  from?: string;
  link?: string;
}

export interface Scenario {
  given: string;
  when: string;
  then: string;
}

export interface Proposal {
  proposed_by?: string;
  options?: string[];
  preference?: string;
}

export interface Detail {
  description?: string;
  test_scenarios?: Scenario[];
  context?: ContextPoint[];
  links?: string[];
  proposal?: Proposal;
  repo?: string;
  tags?: string[];
  notes?: string;
  source_link?: string;
  recipients?: string[];
  trigger?: string;
}

export function parseDetail(yaml: string): Detail {
  if (!yaml.trim()) return {};
  try {
    const data = parse(yaml);
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Detail) : {};
  } catch {
    return {};
  }
}

const blank = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0);

/** Drops empty fields and empty optional sub-fields so the strict schema accepts it. */
function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean).filter((v) => !blank(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const c = clean(v);
      if (!blank(c) && !(c && typeof c === "object" && !Array.isArray(c) && !Object.keys(c).length)) out[k] = c;
    }
    return out;
  }
  return typeof value === "string" ? value.trim() : value;
}

export function stringifyDetail(detail: Detail): string {
  const cleaned = clean(detail) as Record<string, unknown>;
  return Object.keys(cleaned).length ? stringify(cleaned) : "";
}
