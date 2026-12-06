// YAML → JSON Schema validation for every detail_yaml field (overview.md §5).
// Schemas live in /schemas. @cfworker/json-schema is used instead of Ajv
// because Workers block runtime code generation (new Function).

import { Validator, type OutputUnit } from "@cfworker/json-schema";
import { parse, YAMLParseError } from "yaml";
import contextSchema from "../../../schemas/context.schema.json";
import projectSchema from "../../../schemas/project.schema.json";
import requirementSchema from "../../../schemas/requirement.schema.json";
import featureSchema from "../../../schemas/feature.schema.json";
import actionSchema from "../../../schemas/action.schema.json";
import agentSchema from "../../../schemas/agent.schema.json";
import agentMemorySchema from "../../../schemas/agent-memory.schema.json";
import skillProposalSchema from "../../../schemas/skill-proposal.schema.json";
import customerSheetSchema from "../../../schemas/customer-sheet.schema.json";
import presaleGuideSchema from "../../../schemas/presale-guide.schema.json";

export type SchemaType = "project" | "requirement" | "feature" | "action" | "context" | "agent" | "agent_memory" | "skill_proposal" | "customer_sheet" | "presale_guide";

export interface FieldError {
  field: string;
  reason: string;
}

export type ValidateResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; errors: FieldError[] };

const SCHEMAS = {
  project: projectSchema,
  requirement: requirementSchema,
  feature: featureSchema,
  action: actionSchema,
  context: contextSchema,
  agent: agentSchema,
  agent_memory: agentMemorySchema,
  skill_proposal: skillProposalSchema,
  customer_sheet: customerSheetSchema,
  presale_guide: presaleGuideSchema,
} as const;

const validators = new Map<SchemaType, Validator>();

function getValidator(type: SchemaType): Validator {
  let v = validators.get(type);
  if (!v) {
    v = new Validator(SCHEMAS[type] as object, "2020-12", false);
    if (type !== "context") v.addSchema(contextSchema as object);
    validators.set(type, v);
  }
  return v;
}

// "#/test_scenarios/0/then" → "test_scenarios[0].then"; "#" → "(root)"
function toFieldPath(pointer: string): string {
  const parts = pointer.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (!parts.length) return "(root)";
  return parts
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((acc, p) => (/^\d+$/.test(p) ? `${acc}[${p}]` : acc ? `${acc}.${p}` : p), "");
}

function joinField(base: string, prop: string): string {
  return base === "(root)" ? prop : `${base}.${prop}`;
}

// Wrapper keywords only say "a child failed" — the child error is reported too.
const WRAPPERS = new Set(["properties", "items", "$ref", "additionalProperties", "allOf", "anyOf", "oneOf"]);

function toFieldError(u: OutputUnit): FieldError | null {
  if (WRAPPERS.has(u.keyword)) return null;
  const field = toFieldPath(u.instanceLocation);
  switch (u.keyword) {
    case "false":
      return { field, reason: "unknown field" };
    case "required": {
      const prop = /property "([^"]+)"/.exec(u.error)?.[1] ?? "?";
      return { field: joinField(field, prop), reason: "required field missing" };
    }
    case "type": {
      const expected = /Expected "([^"]+)"/.exec(u.error)?.[1];
      return { field, reason: expected ? `must be a ${expected}` : u.error };
    }
    case "minLength":
      return { field, reason: "must not be empty" };
    case "maxLength":
      return { field, reason: "too long" };
    case "enum":
      return { field, reason: "value not allowed" };
    default:
      return { field, reason: u.error };
  }
}

/** Validate an already-parsed object against a schema. */
export function validateData(type: SchemaType, data: unknown): ValidateResult {
  const result = getValidator(type).validate(data);
  if (result.valid) return { ok: true, data: data as Record<string, unknown> };
  const seen = new Set<string>();
  const errors: FieldError[] = [];
  for (const u of result.errors) {
    const e = toFieldError(u);
    if (!e) continue;
    const key = `${e.field}|${e.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    errors.push(e);
  }
  return { ok: false, errors: errors.length ? errors : [{ field: "(root)", reason: "invalid" }] };
}

/** Parse YAML text and validate it. Empty text is treated as an empty object. */
export function validate(type: SchemaType, yamlText: string): ValidateResult {
  let data: unknown;
  try {
    data = yamlText.trim() ? parse(yamlText) : {};
  } catch (err) {
    const reason = err instanceof YAMLParseError ? err.message.split("\n")[0] : "invalid YAML";
    return { ok: false, errors: [{ field: "(yaml)", reason }] };
  }
  if (data === null || data === undefined) data = {};
  if (typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, errors: [{ field: "(root)", reason: "must be a mapping of fields" }] };
  }
  return validateData(type, data);
}
