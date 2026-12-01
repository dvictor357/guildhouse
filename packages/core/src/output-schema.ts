// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Structured quest output (M3b). A quest may declare the JSON its hero must return, as a small subset of JSON Schema:
// the types object, array, string, boolean and null, plus `properties`, `items`, `required`, `enum` (strings) and
// `maxLength`. Every other keyword is refused, so what the owner declares is exactly what the host checks. Objects are
// closed: a key the schema does not list fails validation. The model's reply is untrusted; `validateOutput` is the check.

export type OutputSchema =
  | { type: "object"; properties: Record<string, OutputSchema>; required?: string[] }
  | { type: "array"; items: OutputSchema }
  | { type: "string"; enum?: string[]; maxLength?: number }
  | { type: "boolean" }
  | { type: "null" };

export const OUTPUT_SCHEMA_TYPES = ["object", "array", "string", "boolean", "null"] as const;
export const OUTPUT_SCHEMA_MAX_DEPTH = 8;
export const OUTPUT_SCHEMA_MAX_NODES = 100;
export const OUTPUT_SCHEMA_MAX_CHARS = 8000;
const MAX_PROPERTIES = 50;
const MAX_ENUM = 50;
const MAX_ENUM_CHARS = 200;
const MAX_LENGTH_CAP = 100_000;
/** Property names: printable, no quotes or backslashes, so they read the same in a prompt, a grammar and a file. */
const PROPERTY_NAME = /^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,63}$/;

const KEYWORDS: Record<OutputSchema["type"], readonly string[]> = {
  object: ["type", "properties", "required"],
  array: ["type", "items"],
  string: ["type", "enum", "maxLength"],
  boolean: ["type"],
  null: ["type"],
};

export class OutputSchemaError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Check a declared schema against the subset and return it as a clean copy, or throw an `OutputSchemaError` that names
 * the offending path and keyword. The root must be an object or an array: the result is written as a .json file.
 */
export function parseOutputSchema(raw: unknown): OutputSchema {
  let nodes = 0;
  const walk = (s: unknown, path: string, depth: number): OutputSchema => {
    if (++nodes > OUTPUT_SCHEMA_MAX_NODES) throw new OutputSchemaError(`outputSchema has more than ${OUTPUT_SCHEMA_MAX_NODES} schemas in it`);
    if (depth > OUTPUT_SCHEMA_MAX_DEPTH) throw new OutputSchemaError(`${path}: nested deeper than ${OUTPUT_SCHEMA_MAX_DEPTH} levels`);
    if (!isRecord(s)) throw new OutputSchemaError(`${path}: must be a schema object`);
    const type = s.type;
    if (typeof type !== "string" || !(OUTPUT_SCHEMA_TYPES as readonly string[]).includes(type)) throw new OutputSchemaError(`${path}.type: must be one of ${OUTPUT_SCHEMA_TYPES.join(", ")} (one type, as a string)`);
    const t = type as OutputSchema["type"];
    const extra = Object.keys(s).filter((k) => !KEYWORDS[t].includes(k));
    if (extra.length) throw new OutputSchemaError(`${path}: keyword "${extra[0]}" is not supported for type ${t} (allowed: ${KEYWORDS[t].join(", ")})`);
    if (t === "object") {
      if (!isRecord(s.properties)) throw new OutputSchemaError(`${path}.properties: an object type needs properties`);
      const names = Object.keys(s.properties);
      if (names.length === 0 || names.length > MAX_PROPERTIES) throw new OutputSchemaError(`${path}.properties: needs 1 to ${MAX_PROPERTIES} properties`);
      const properties: Record<string, OutputSchema> = {};
      for (const n of names) {
        if (!PROPERTY_NAME.test(n)) throw new OutputSchemaError(`${path}.properties: property name ${JSON.stringify(n.slice(0, 70))} is refused (letters, digits, _ . - and space, up to 64 characters)`);
        properties[n] = walk(s.properties[n], `${path}.properties.${n}`, depth + 1);
      }
      if (s.required === undefined) return { type: "object", properties };
      if (!Array.isArray(s.required) || !s.required.every((r): r is string => typeof r === "string")) throw new OutputSchemaError(`${path}.required: must be a list of property names`);
      const unknown = s.required.filter((r) => !names.includes(r));
      if (unknown.length) throw new OutputSchemaError(`${path}.required: "${unknown[0]}" is not one of its properties`);
      if (new Set(s.required).size !== s.required.length) throw new OutputSchemaError(`${path}.required: lists a property twice`);
      return { type: "object", properties, required: [...s.required] };
    }
    if (t === "array") {
      if (s.items === undefined) throw new OutputSchemaError(`${path}.items: an array type needs items`);
      return { type: "array", items: walk(s.items, `${path}.items`, depth + 1) };
    }
    if (t === "string") {
      const out: OutputSchema = { type: "string" };
      if (s.enum !== undefined) {
        if (!Array.isArray(s.enum) || s.enum.length === 0 || s.enum.length > MAX_ENUM || !s.enum.every((e): e is string => typeof e === "string" && e.length <= MAX_ENUM_CHARS)) throw new OutputSchemaError(`${path}.enum: must be 1 to ${MAX_ENUM} strings of at most ${MAX_ENUM_CHARS} characters`);
        if (new Set(s.enum).size !== s.enum.length) throw new OutputSchemaError(`${path}.enum: lists a value twice`);
        out.enum = [...s.enum];
      }
      if (s.maxLength !== undefined) {
        if (typeof s.maxLength !== "number" || !Number.isInteger(s.maxLength) || s.maxLength < 1 || s.maxLength > MAX_LENGTH_CAP) throw new OutputSchemaError(`${path}.maxLength: must be a whole number from 1 to ${MAX_LENGTH_CAP}`);
        out.maxLength = s.maxLength;
      }
      return out;
    }
    return { type: t };
  };
  if (JSON.stringify(raw ?? null).length > OUTPUT_SCHEMA_MAX_CHARS) throw new OutputSchemaError(`outputSchema is over ${OUTPUT_SCHEMA_MAX_CHARS} characters as JSON`);
  const schema = walk(raw, "outputSchema", 1);
  if (schema.type !== "object" && schema.type !== "array") throw new OutputSchemaError("outputSchema.type: the root must be an object or an array (it is written as a .json file)");
  return schema;
}

const MAX_ISSUES = 20;
const describe = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "an array" : typeof v === "object" ? "an object" : typeof v);

/** Where a value breaks the schema, as `$.path: problem` lines (at most 20). Empty: the value matches. */
export function validateOutput(schema: OutputSchema, value: unknown): string[] {
  const issues: string[] = [];
  const walk = (s: OutputSchema, v: unknown, path: string): void => {
    if (issues.length >= MAX_ISSUES) return;
    const bad = (msg: string) => void issues.push(`${path}: ${msg}`);
    switch (s.type) {
      case "object": {
        if (!isRecord(v)) return bad(`expected an object, got ${describe(v)}`);
        for (const r of s.required ?? []) if (!Object.hasOwn(v, r)) bad(`missing required property "${r}"`);
        for (const k of Object.keys(v)) {
          const sub = Object.hasOwn(s.properties, k) ? s.properties[k] : undefined;
          if (!sub) bad(`unexpected property ${JSON.stringify(k.slice(0, 64))}`);
          else walk(sub, v[k], `${path}.${k}`);
        }
        return;
      }
      case "array":
        if (!Array.isArray(v)) return bad(`expected an array, got ${describe(v)}`);
        return v.forEach((item, i) => walk(s.items, item, `${path}[${i}]`));
      case "string":
        if (typeof v !== "string") return bad(`expected a string, got ${describe(v)}`);
        if (s.enum && !s.enum.includes(v)) bad(`${JSON.stringify(v.slice(0, 64))} is not one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
        // JSON Schema counts characters (code points), not UTF-16 units.
        if (s.maxLength !== undefined && [...v].length > s.maxLength) bad(`longer than maxLength ${s.maxLength}`);
        return;
      case "boolean":
        if (typeof v !== "boolean") bad(`expected a boolean, got ${describe(v)}`);
        return;
      case "null":
        if (v !== null) bad(`expected null, got ${describe(v)}`);
    }
  };
  walk(schema, value, "$");
  return issues;
}

/**
 * The shape as the prompt shows it, e.g. `{"fields":[{"label":string,"value":string,"empty":boolean}]}`: the wording the
 * M3 spike used, where a 1B vision model returned strict JSON 6 of 6 times. Type names, never sample values, so the
 * model has no literal to copy. An optional property is marked with `?`.
 */
export function schemaSketch(s: OutputSchema): string {
  switch (s.type) {
    case "object":
      return `{${Object.entries(s.properties)
        .map(([k, v]) => `${JSON.stringify(k)}${s.required?.includes(k) ? "" : "?"}:${schemaSketch(v)}`)
        .join(",")}}`;
    case "array":
      return `[${schemaSketch(s.items)}]`;
    case "string":
      return s.enum ? s.enum.map((e) => JSON.stringify(e)).join("|") : "string";
    default:
      return s.type;
  }
}

/** The JSON Schema sent to a server that constrains decoding: the same subset, with every object closed explicitly. */
export function wireSchema(s: OutputSchema): Record<string, unknown> {
  switch (s.type) {
    case "object":
      return { type: "object", properties: Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, wireSchema(v)])), ...(s.required ? { required: s.required } : {}), additionalProperties: false };
    case "array":
      return { type: "array", items: wireSchema(s.items) };
    default:
      return { ...s };
  }
}

/**
 * A form quest: `{"fields":[{"label":string,"value":string,"empty":boolean}]}`, with all three field properties required
 * and plain strings for label and value. Only this shape gets the field-by-field verify pass.
 */
export function isFormSchema(s: OutputSchema): boolean {
  if (s.type !== "object") return false;
  const fields = s.properties.fields;
  if (fields?.type !== "array" || fields.items.type !== "object") return false;
  const { properties: p, required = [] } = fields.items;
  const plain = (x: OutputSchema | undefined) => x?.type === "string" && !x.enum;
  return plain(p.label) && plain(p.value) && p.empty?.type === "boolean" && ["label", "value", "empty"].every((k) => required.includes(k)) && (s.required ?? []).includes("fields");
}

/** The form shape, as a quest declares it: what isFormSchema accepts. `pnpm demo:form` and the questboard both post it. */
export const FORM_OUTPUT_SCHEMA = {
  type: "object",
  properties: { fields: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" }, empty: { type: "boolean" } }, required: ["label", "value", "empty"] } } },
  required: ["fields"],
} as const;

/** The M3d/M3e form quest wording, unchanged since: nothing in it was tuned on the demo forms. */
export const FORM_QUEST_SPEC = 'Read this form image. Extract every labelled field in order.\nlabel = the printed label text without the colon. value = the filled-in text copied exactly. If the field is blank, set value to "" and empty to true.';
export const FORM_QUEST_CRITERIA = "Every labelled field on the form is listed with its value copied exactly; blank fields are marked as blank.";
