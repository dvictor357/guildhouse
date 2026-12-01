// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Frontmatter of untrusted files, read with a deliberately small YAML subset: top-level keys with scalars, quoted
// strings, plain text continued on indented lines, `|` / `>` block text, and flat lists. Anchors, aliases and tags
// are refused, so there is nothing to expand or instantiate. Nested maps and lists of maps (real persona files have
// `services:` blocks) are not read at all: the key is dropped with a warning, so a nested `tier:` or `name:` can
// never reach a persona. A plain value may contain ": " (real YAML rejects it; community persona files use it).

export const MAX_FRONTMATTER_CHARS = 16 * 1024;

export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrontmatterError";
  }
}

export interface Frontmatter {
  data: Record<string, unknown>;
  body: string;
  /** Keys that were dropped, and why. */
  warnings: string[];
}

const unquote = (v: string): string => {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  return v.length >= 2 && v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v;
};

function scalar(raw: string, line: number): string {
  const v = raw.trim();
  if (/^[&*!]/.test(v)) throw new FrontmatterError(`line ${line}: YAML anchors, aliases and tags are not supported`);
  if (v.startsWith('"') || v.startsWith("'")) return unquote(v);
  return v.replace(/\s+#.*$/, "");
}

function inlineList(raw: string, line: number): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      out.push(scalar(cur, line));
      cur = "";
    } else cur += ch;
  }
  if (quote) throw new FrontmatterError(`line ${line}: unclosed quote in a list`);
  out.push(scalar(cur, line));
  return out.filter(Boolean);
}

const KEY_LINE = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/;
/** `a: b` or `a:`: the start of a mapping, in a nested block or a list item. */
const LOOKS_LIKE_MAP = /^[A-Za-z_][\w-]*:(\s|$)/;
const BLOCK_HEADER = /^([|>])(?:[+-]?\d?|\d?[+-]?)(?:\s+#.*)?$/;
const indented = (l: string) => /^[ \t]+\S/.test(l);
const isComment = (l: string) => l.trim().startsWith("#");
const stripComment = (v: string) => v.replace(/\s+#.*$/, "");

/**
 * Lines after `from` that belong to the key on line `from`: indented ones, and blank ones with more indented text
 * after them. `listToo` also takes `- item` lines at column 0, which YAML allows under a key.
 */
function ownedLines(lines: readonly string[], from: number, listToo = false): number {
  const belongs = (l: string) => indented(l) || (listToo && /^-(\s|$)/.test(l));
  let end = from;
  for (let j = from + 1; j < lines.length; j++) {
    if (belongs(lines[j]!)) end = j;
    else if (lines[j]!.trim()) break;
  }
  return end;
}

/** `|` keeps lines (common indent removed); `>` folds them, a blank line making a paragraph break. */
function blockText(lines: readonly string[], style: string): string {
  const widths = lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length);
  const cut = widths.length ? Math.min(...widths) : 0;
  const text = lines.map((l) => l.slice(cut).trimEnd());
  if (style === "|") return text.join("\n").trim();
  return text.join("\n").split(/\n{2,}/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).join("\n").trim();
}

/** Plain or quoted text over several lines: folded with single spaces, a blank line kept as a line break. */
function foldedText(first: string, more: readonly string[]): string {
  const quoted = /^["']/.test(first);
  const parts = [quoted ? first : stripComment(first), ...more.filter((l) => !isComment(l)).map((l) => (l.trim() ? (quoted ? l.trim() : stripComment(l.trim())) : ""))];
  return parts.join("\n").replace(/\n{2,}/g, "\0").replace(/\n/g, " ").replace(/\0/g, "\n").trim();
}

/** Split `---` frontmatter from the body. Null when the file has none. */
export function parseFrontmatter(text: string): Frontmatter | null {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!src.startsWith("---\n")) return null;
  const end = src.indexOf("\n---", 3);
  if (end < 0) throw new FrontmatterError("frontmatter is not closed with ---");
  const after = src.slice(end + 4);
  if (after !== "" && !/^[ \t]*(\n|$)/.test(after)) throw new FrontmatterError("frontmatter is not closed with ---");
  const head = src.slice(4, end);
  if (head.length > MAX_FRONTMATTER_CHARS) throw new FrontmatterError(`frontmatter is over ${MAX_FRONTMATTER_CHARS} characters`);
  const lines = head.split("\n");
  const entries = new Map<string, unknown>();
  const warnings: string[] = [];
  const seen = new Set<string>();
  const skip = (key: string, what: string) => warnings.push(`frontmatter key "${key}" skipped: ${what} are not read`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || isComment(line)) continue;
    const m = KEY_LINE.exec(line);
    if (!m) throw new FrontmatterError(`line ${i + 2}: expected "key: value", got "${line.trim().slice(0, 60)}"`);
    const key = m[1]!;
    const value = (m[2] ?? "").trim();
    const at = i + 2;
    if (seen.has(key)) throw new FrontmatterError(`line ${at}: duplicate key "${key}"`);
    seen.add(key);
    const block = BLOCK_HEADER.exec(value);
    if (block) {
      const last = ownedLines(lines, i);
      entries.set(key, blockText(lines.slice(i + 1, last + 1), block[1]!));
      i = last;
      continue;
    }
    if (value === "" || value.startsWith("#")) {
      const last = ownedLines(lines, i, true);
      const owned = lines.slice(i + 1, last + 1).filter((l) => l.trim() && !isComment(l));
      i = last;
      if (owned.length === 0) entries.set(key, null);
      else if (owned.every((l) => /^\s*-(\s|$)/.test(l))) {
        const items = owned.map((l) => l.replace(/^\s*-\s*/, ""));
        if (items.some((v) => LOOKS_LIKE_MAP.test(v))) skip(key, "lists of maps");
        else entries.set(key, items.map((v) => scalar(v, at)));
      } else if (owned.some((l) => /^\s*-(\s|$)/.test(l))) skip(key, "lists of maps");
      else if (LOOKS_LIKE_MAP.test(owned[0]!.trim())) skip(key, "nested maps");
      else entries.set(key, foldedText(owned[0]!.trim(), owned.slice(1)));
      continue;
    }
    const last = ownedLines(lines, i);
    const more = lines.slice(i + 1, last + 1);
    i = last;
    if (value.startsWith("{")) skip(key, "nested maps");
    else if (value.startsWith("[")) {
      const flat = [value, ...more.map((l) => l.trim())].join(" ").trim();
      if (!flat.endsWith("]")) throw new FrontmatterError(`line ${at}: a list is not closed with ]`);
      if (/[[{]/.test(flat.slice(1))) skip(key, "nested lists");
      else entries.set(key, inlineList(flat, at));
    } else entries.set(key, scalar(foldedText(value, more), at));
  }
  // fromEntries defines own properties, so a key like __proto__ cannot reach the prototype.
  return { data: Object.fromEntries(entries) as Record<string, unknown>, body: after.replace(/^[ \t]*\n/, "").trim(), warnings };
}
