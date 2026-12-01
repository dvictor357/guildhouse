// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Relevance and FTS query helpers share a stopword list. Quote checks require the exact source passage.
import { createHash } from "node:crypto";

/**
 * Lexical relevance v0. FTS5 finds candidates; this decides whether a candidate covers enough of the
 * question to be offered. Below the threshold retrieval abstains instead of offering loosely related records.
 */
export const RELEVANCE_THRESHOLD = 0.3;

export const STOPWORDS = new Set(
  (
    "a an and are as at be but by can could did do does for from had has have how i if in into is it its me my of on or our " +
    "should so than that the their them then there these they this those to was we were what when where which who whom why will " +
    "with would you your current currently now today still ever yet please tell know about any some decided decide decision decisions " +
    "approved approve choose chose chosen pick picked use using used"
  ).split(" "),
);

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Crude, deterministic stem so "priorities"/"priority" and "deferred"/"defer" meet. */
export function stem(word: string): string {
  let w = word;
  for (const suffix of ["ations", "ation", "ities", "ity", "ies", "ing", "ed", "es", "s"]) {
    if (w.length - suffix.length >= 4 && w.endsWith(suffix)) {
      w = w.slice(0, -suffix.length);
      break;
    }
  }
  return w.slice(0, 7);
}

export function tokens(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
}

/** Query terms worth matching: stopwords and the company's own name carry no signal. */
export function queryTerms(question: string, companyName = ""): string[] {
  const ignore = new Set(tokens(companyName).map(stem));
  const terms = new Set<string>();
  for (const t of tokens(question)) {
    if (STOPWORDS.has(t)) continue;
    const s = stem(t);
    if (!ignore.has(s)) terms.add(s);
  }
  return [...terms];
}

/** Share of query terms present in the record text (0..1). */
export function coverage(terms: readonly string[], recordText: string): number {
  if (terms.length === 0) return 0;
  const have = new Set(tokens(recordText).map(stem));
  return terms.filter((t) => have.has(t)).length / terms.length;
}

/** FTS5 MATCH expression: quoted terms OR-ed together (quoting neutralises FTS syntax in user text). */
export function buildFtsQuery(text: string): string | null {
  const terms = new Set<string>();
  for (const raw of text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    terms.add(raw);
    if (terms.size >= 24) break;
  }
  return terms.size === 0 ? null : [...terms].map((t) => `"${t}"`).join(" OR ");
}

/** Offset of `quote` in `content` when it appears verbatim (exact characters), else null. */
export function locateVerbatim(content: string, quote: string): number | null {
  if (quote.length === 0) return null;
  const i = content.indexOf(quote);
  return i >= 0 ? i : null;
}
