// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Structured quest output (M3b). A quest that declares an output schema gets one turn whose answer the model server holds
// to that schema. The reply is still untrusted: the host parses it strictly, validates it against the declared schema,
// and only then writes the file itself, through the same gates a model's workspace.write call passes. A reply that fails
// writes nothing; the quest goes to review with the raw reply attached and the reason on the card.
import { createHash } from "node:crypto";
import { parseOutputSchema, validateOutput, wireSchema, type OutputSchema, type RunProgress } from "@covenant-hq/core";
import { STRUCTURED_SYSTEM } from "@covenant-hq/router";

export type ReportProgress = (stage: RunProgress["stage"], label: string) => void;

/** What the review card and the run's events say about a structured run. */
export interface StructuredCheck {
  /** The declared outputPath. */
  path: string;
  /** The reply parsed as JSON and matched the schema. */
  valid: boolean;
  /** Why the file is not there, or null when it is. */
  note: string | null;
  /** The host wrote `path` (after the gates). */
  written: boolean;
  /** Where the reply broke the schema (at most 20). */
  issues: string[];
  /** The field-by-field verify pass of a form quest; absent when none ran. */
  verify?: VerifySummary;
  /** A valid form output: how many fields it listed against the quest's expectedFields. Absent for other schemas. */
  fields?: FieldCount;
  /** A tiled form: labels two strips read differently, as recorded in `<task>.tiles.json` (first CARD_CONFLICTS). */
  conflicts?: StripConflict[];
  /** A valid form output: every field as written (first CARD_FIELDS, values cut at CARD_VALUE_CHARS), for the card. */
  fieldList?: FormField[];
}

/**
 * Pass 1 listed fewer fields than the owner expects (possibly incomplete) or more (possibly extra: a value read as a
 * label, M3e form_c). Either flags the quest for the owner; nothing is guessed, dropped or added.
 */
export interface FieldCount {
  listed: number;
  expected: number | null;
  possiblyIncomplete: boolean;
  possiblyExtra: boolean;
}
export const fieldCount = (listed: number, expected: number | null): FieldCount => ({ listed, expected, possiblyIncomplete: expected !== null && listed < expected, possiblyExtra: expected !== null && listed > expected });

/**
 * The default token cap of a form quest (form schema with a shared image) when the owner sets none, in place of the
 * company's per-task cap when that is lower. Sized from M3e (MiniCPM-V 4.7 1B, 4x projector, docs/spark/m3-real-run.md):
 * a 2-strip extraction used at most 3,264 tokens and a verify call at most 1,430 (in + out); the pre-run verify estimate
 * charges about 1,441 per field. 40,000 covers a tiled form of up to 25 fields at that estimate (3,264 + 25 x 1,441 =
 * 39,289), where the 20,000 default skipped the verify pass of a 13-field form (estimate 21,997).
 */
export const FORM_TOKEN_CAP = 40_000;

const CARD_CONFLICTS = 20;
const CARD_FIELDS = 60;
const CARD_VALUE_CHARS = 200;
/** What the review card shows of a form: the fields as written, and the strip conflicts. Model text: the card renders it as text. */
export const cardFields = (fields: readonly FormField[]): FormField[] => fields.slice(0, CARD_FIELDS).map((f) => ({ label: f.label.slice(0, CARD_VALUE_CHARS), value: f.value.slice(0, CARD_VALUE_CHARS), empty: f.empty }));
export const cardConflicts = (conflicts: readonly StripConflict[]): StripConflict[] => conflicts.slice(0, CARD_CONFLICTS).map((c) => ({ ...c, label: c.label.slice(0, CARD_VALUE_CHARS), a: { ...c.a, value: c.a.value.slice(0, CARD_VALUE_CHARS) }, b: { ...c.b, value: c.b.value.slice(0, CARD_VALUE_CHARS) } }));

const NOTE_ISSUES = 5;

/** Parse a reply strictly (surrounding whitespace only: no fences, no prose) and check it. */
export function checkReply(schema: OutputSchema, reply: string, truncated: boolean): { value: unknown; issues: string[] } {
  const cut = truncated ? ["the answer was cut off at the output limit"] : [];
  let value: unknown;
  try {
    value = JSON.parse(reply.trim());
  } catch (err) {
    return { value: undefined, issues: [...cut, `the reply is not JSON (${err instanceof SyntaxError ? err.message.slice(0, 120) : "unreadable"})`] };
  }
  return { value, issues: [...cut, ...validateOutput(schema, value)] };
}

export function invalidNote(issues: readonly string[]): string {
  const more = issues.length > NOTE_ISSUES ? ` (+${issues.length - NOTE_ISSUES} more)` : "";
  return `output did not match schema: ${issues.slice(0, NOTE_ISSUES).join("; ")}${more}`;
}

/** The file the host writes: the checked value, re-serialized, so nothing outside the parsed JSON reaches it. */
export const fileContent = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

// ---- verify pass (form quests)
//
// After a valid form extraction, every field is asked about again on its own: a separate call with the same image. A field
// pass 1 filled is re-read (its value only); a field pass 1 left blank gets a yes/no question. A field whose two readings
// disagree, or that could not be asked about, is marked needsHumanCheck. A re-read that only repeats the field's own label
// or another field's pass-1 value is recorded as invalid: it says nothing about this field, so it is neither agreement nor
// a flag. Pass 2 never changes what was written: the file is pass 1.

export interface Reading {
  value: string;
  empty: boolean;
}
/** The answer to the yes/no question about a field pass 1 left blank: "yes" means something is written on its line. */
export interface BlankAnswer {
  written: "yes" | "no";
}
export type VerifyCheck = "value" | "blank";
export interface VerifiedField {
  index: number;
  /** The label as pass 1 wrote it (the file keeps it). */
  label: string;
  /** The label for people and for the questions: trailing colons and whitespace stripped. */
  labelDisplay: string;
  /** "value": pass 1 filled it, so its value was re-read. "blank": pass 1 left it blank, so the model was asked yes/no. */
  check: VerifyCheck;
  pass1: Reading;
  /** Null: not asked (failed, cut short, or over the cap). */
  pass2: Reading | BlankAnswer | null;
  needsHumanCheck: boolean;
  /** The re-read repeated this field's label or another field's pass-1 value: no evidence either way. */
  invalidReread: boolean;
  reason: string | null;
}
export interface VerifySummary {
  /** Fields with a usable pass-2 answer (invalid re-reads excluded). */
  checked: number;
  /** Model calls the pass made (each counted on the run's meter). */
  calls: number;
  /** Why the pass did not run at all, or null. */
  skipped: string | null;
  /** Fields that need a human check, first VERIFY_CARD_FIELDS of them. */
  flagged: Array<Omit<VerifiedField, "needsHumanCheck" | "invalidReread">>;
  flaggedTotal: number;
  /** Re-reads that repeated a label or another field's value. Not flags, and not checks either. */
  invalidRereads: number;
}

/** Most fields one verify pass asks about; any beyond are flagged as not re-read. */
export const VERIFY_MAX_FIELDS = 40;
/** Output ceiling of one verify call: a single field's value, or yes/no. */
export const VERIFY_MAX_TOKENS = 256;
const VERIFY_CARD_FIELDS = 50;
const LABEL_CHARS = 120;

/** A label for display and for questions: whitespace collapsed, trailing colons and whitespace stripped. */
export const displayLabel = (label: string): string => label.replace(/\s+/g, " ").replace(/[\s:\uFF1A]+$/u, "").trim();

/**
 * Every verify call sends the same system message and then the image, so system + image is one prefix across the pass;
 * only the question after it differs. Whether the server reuses that prefix is up to it: llama-server b1b770d90 with
 * MiniCPM-V 4.7 1B reused only the text before the image (M3c, docs/spark/m3-real-run.md).
 */
export const VERIFY_PROMPT = { prefix: STRUCTURED_SYSTEM, body: "", text: STRUCTURED_SYSTEM, prefixHash: createHash("sha256").update(STRUCTURED_SYSTEM, "utf8").digest("hex"), contextChars: 0 };
const READING_SCHEMA = parseOutputSchema({ type: "object", properties: { value: { type: "string" }, empty: { type: "boolean" } }, required: ["value", "empty"] });
export const VERIFY_RESPONSE = { name: "field_reading", schema: wireSchema(READING_SCHEMA) };
/** A bare JSON string, "yes" or "no", held by the server's grammar. */
export const BLANK_RESPONSE = { name: "blank_check", schema: { type: "string", enum: ["yes", "no"] } };

const questionLabel = (label: string): string => JSON.stringify(displayLabel(label).slice(0, LABEL_CHARS));

/**
 * The re-read of a field pass 1 filled, in the M3b wording. It says "not the label" because, asked about one field alone,
 * MiniCPM-V 4.7 1B tended to answer with the label itself (M3b probe).
 */
export function verifyQuestion(label: string): string {
  return [
    `Find the field labelled ${questionLabel(label)}. Read only the filled-in text on that field's line, not the label.`,
    "Return ONLY strict JSON, no markdown, no extra text, with this shape:",
    '{"value":string,"empty":boolean}',
    'value = the filled-in text copied exactly, without the label. If nothing is filled in, set value to "" and empty to true.',
  ].join("\n");
}

/**
 * The question for a field pass 1 left blank. It asks whether anything is written, so "no" agrees with blank. Asked
 * "Is the field … blank?", MiniCPM-V 4.7 1B answered "yes" to about 19 of 20 fields, filled or not; this wording was right
 * on 54 of 60 (M3c probe, form_a and form_b, 3 trials).
 */
export function blankQuestion(label: string): string {
  return `Is anything written on the line of the field ${questionLabel(label)} in this form? Answer yes or no.`;
}

// ---- tiled extraction (M3e)
//
// A form quest with extractionTiles > 1 reads its one image in overlapping horizontal strips, one extraction call per
// strip, and the host merges the lists. The merge is deterministic and every conflict is recorded.

export type FormField = { label: string } & Reading;
/** How a label read in two strips was settled. */
export type MergeRule = "non-blank beats blank" | "longer value wins" | "equal length: earlier strip wins";
export interface StripConflict {
  label: string;
  /** The reading kept so far (from an earlier strip) and the new one; `strip` is 1-based. */
  a: { strip: number; value: string; empty: boolean };
  b: { strip: number; value: string; empty: boolean };
  rule: MergeRule;
  kept: number;
}

/**
 * Merge strip lists, top strip first. A label (colon and case aside) seen for the first time is appended in order. Seen
 * again with the same reading, it is dropped. Seen again with a different one, it is a conflict: a non-blank reading beats
 * a blank one; of two different non-blank readings the longer wins (a value cut at a strip edge is the shorter one); equal
 * length keeps the earlier strip. The merged fields carry only label, value and empty.
 */
export function mergeStripFields(lists: ReadonlyArray<readonly FormField[]>, reportProgress?: ReportProgress): { fields: FormField[]; from: number[]; conflicts: StripConflict[] } {
  reportProgress?.("merge", `Merging fields from ${lists.length} strips…`);
  const fields: FormField[] = [];
  const from: number[] = [];
  const at = new Map<string, number>();
  const conflicts: StripConflict[] = [];
  lists.forEach((list, s) => {
    const strip = s + 1;
    for (const f of list) {
      const key = displayLabel(f.label).toLowerCase();
      if (!key) continue;
      const i = at.get(key);
      const reading = { label: f.label, value: f.value, empty: f.empty };
      if (i === undefined) {
        at.set(key, fields.length);
        fields.push(reading);
        from.push(strip);
        continue;
      }
      const old = fields[i]!;
      if (old.value.trim() === f.value.trim() && blank(old) === blank(f)) continue;
      const longer = f.value.trim().length > old.value.trim().length;
      const rule: MergeRule = blank(old) !== blank(f) ? "non-blank beats blank" : f.value.trim().length === old.value.trim().length ? "equal length: earlier strip wins" : "longer value wins";
      const takeNew = rule === "non-blank beats blank" ? blank(old) : rule === "longer value wins" && longer;
      conflicts.push({ label: displayLabel(f.label), a: { strip: from[i]!, value: old.value, empty: old.empty }, b: { strip, value: f.value, empty: f.empty }, rule, kept: takeNew ? strip : from[i]! });
      if (takeNew) {
        fields[i] = reading;
        from[i] = strip;
      }
    }
  });
  return { fields, from, conflicts };
}

export interface StripRecord {
  index: number;
  top: number;
  height: number;
  sha256: string;
  bytes: number;
  /** The strip's reply matched the schema. */
  valid: boolean;
  /** Fields the strip listed (null when its reply did not match the schema). */
  fields: number | null;
  tokensIn: number;
  tokensOut: number;
}

/** The tiles artifact: how the image was cut, what each strip listed, where each merged field came from, every conflict. */
export function tilesArtifact(path: string, imageLabel: string, overlap: number, strips: readonly StripRecord[], merged: { fields: readonly FormField[]; from: readonly number[]; conflicts: readonly StripConflict[] } | null): string {
  const about = `Tiled extraction for ${path}. The image was cut into ${strips.length} full-width horizontal strips with ${Math.round(overlap * 100)}% overlap; each strip had its own extraction call with the same schema. The host merged the lists top strip first, by label (colon and case aside): a non-blank reading beats a blank one, of two different non-blank readings the longer wins, equal length keeps the earlier strip.`;
  return `${JSON.stringify({ about, path, image: imageLabel, tiles: strips.length, overlap, strips, ...(merged ? { fields: merged.fields.map((f, i) => ({ label: f.label, strip: merged.from[i] })), conflicts: merged.conflicts } : {}) }, null, 2)}\n`;
}

/** A value re-read as a reading, or null when it is not one. */
export function parseReading(reply: string): Reading | null {
  try {
    const v = JSON.parse(reply.trim()) as unknown;
    return validateOutput(READING_SCHEMA, v).length ? null : (v as Reading);
  } catch {
    return null;
  }
}

/** A yes/no reply as an answer, or null when it is neither. */
export function parseBlankAnswer(reply: string): BlankAnswer | null {
  try {
    const v = JSON.parse(reply.trim()) as unknown;
    return v === "yes" || v === "no" ? { written: v } : null;
  } catch {
    return null;
  }
}

const blank = (r: Reading): boolean => r.empty || r.value.trim() === "";
export const checkFor = (pass1: Reading): VerifyCheck => (blank(pass1) ? "blank" : "value");

/**
 * Compare pass 2 with pass 1 for field `index` of `fields` (all of pass 1, for the invalid re-read rule). Values must
 * match exactly once trimmed: an OCR slip is one character.
 */
export function compareReadings(fields: ReadonlyArray<{ label: string } & Reading>, index: number, pass2: Reading | BlankAnswer | null, unread: string | null): VerifiedField {
  const f = fields[index]!;
  const pass1: Reading = { value: f.value, empty: f.empty };
  const check = checkFor(pass1);
  const base = { index, label: f.label, labelDisplay: displayLabel(f.label), check, pass1, pass2 };
  const out = (needsHumanCheck: boolean, reason: string | null, invalidReread = false): VerifiedField => ({ ...base, needsHumanCheck, invalidReread, reason });
  if (!pass2) return out(true, unread ?? "not re-read");
  if ("written" in pass2) return pass2.written === "no" ? out(false, null) : out(true, "written as blank; asked again, the model says something is written on that line");
  const again = pass2.value.trim();
  if (!blank(pass2) && again === pass1.value.trim()) return out(false, null);
  if (again) {
    if (displayLabel(again).toLowerCase() === displayLabel(f.label).toLowerCase()) return out(false, "invalid re-read: it is the field's own label", true);
    const other = fields.find((g, i) => i !== index && !blank(g) && g.value.trim() === again);
    if (other) return out(false, `invalid re-read: it is the pass-1 value of ${JSON.stringify(displayLabel(other.label))}`, true);
  }
  return out(true, blank(pass2) ? "written with a value; the re-read found it blank" : "the two readings differ");
}

/** A field that was never asked about, with the reason. */
export const unread = (fields: ReadonlyArray<{ label: string } & Reading>, index: number, reason: string): VerifiedField => compareReadings(fields, index, null, reason);

export function verifySummary(fields: readonly VerifiedField[], calls: number, skipped: string | null): VerifySummary {
  const flagged = fields.filter((f) => f.needsHumanCheck);
  return {
    checked: fields.filter((f) => f.pass2 !== null && !f.invalidReread).length,
    calls,
    skipped,
    flagged: flagged.slice(0, VERIFY_CARD_FIELDS).map(({ needsHumanCheck: _, invalidReread: __, ...f }) => f),
    flaggedTotal: flagged.length,
    invalidRereads: fields.filter((f) => f.invalidReread).length,
  };
}

/** The verify artifact: every field with both readings, flagged and invalid ones marked, and the field count. */
export function verifyArtifact(path: string, fields: readonly VerifiedField[], count: FieldCount, meta: { calls: number; tokensIn: number; tokensOut: number; skipped: string | null }): string {
  const about = `Verify pass for ${path}. Pass 1 is the file as written. Pass 2 asked about each field on its own, with the same image: a field pass 1 filled was re-read ("value"); a field pass 1 left blank got a yes/no question ("blank"). needsHumanCheck marks every field whose answers disagree or that was not asked. invalidReread marks a re-read that repeated the field's own label or another field's pass-1 value: it is not a flag and not a check. Pass 2 never changes the file.`;
  return `${JSON.stringify(
    {
      about,
      path,
      ...meta,
      fieldsListed: count.listed,
      expectedFields: count.expected,
      possiblyIncomplete: count.possiblyIncomplete,
      possiblyExtra: count.possiblyExtra,
      invalidRereads: fields.filter((f) => f.invalidReread).length,
      fields: fields.map((f) => ({ index: f.index, label: f.label, labelDisplay: f.labelDisplay, check: f.check, value: f.pass1.value, empty: f.pass1.empty, needsHumanCheck: f.needsHumanCheck, invalidReread: f.invalidReread, pass1: f.pass1, pass2: f.pass2, ...(f.reason ? { reason: f.reason } : {}) })),
    },
    null,
    2,
  )}\n`;
}
