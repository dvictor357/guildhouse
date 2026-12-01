// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Baseline accounting, batching planner, compaction and tier→model mapping. Pure; written fresh.
import type { ModelTier } from "@covenant-hq/core";

/** ~4 characters per token (English/Indonesian prose). Labelled "estimated" everywhere it is shown. */
export const tokensForChars = (chars: number): number => Math.ceil(Math.max(0, chars) / 4);

export interface Estimator {
  estimate(req: { title: string; spec: string; tier: ModelTier; promptChars?: number }): { tokensIn: number; tokensOut: number };
}

export interface Accounting {
  baselineTokensEst: number;
  routingSavedEst: number;
  compactionSavedEst: number;
  batchingSavedEst: number;
  /**
   * NOT part of the saving: tokens a measured other transport (codex app-server) would have added for this
   * turn's per-turn overhead. Null when no measured comparison exists.
   */
  transportComparisonEst: number | null;
  overheadTokens: number;
}

/** Per-turn fixed overhead (tokens) of the transport this run used. */
export interface TurnOverhead {
  /** Measured for this transport (0 when unknown or within estimate error). */
  actual: number;
  /** Tasks sharing this turn (batching); 1 = not batched. */
  batchSize: number;
  /** Prefix tokens a separate turn would re-send (counted in the batching saving). */
  prefixTokens?: number;
  /** Measured per-turn overhead of another transport to compare with (shown separately, never in "saved"). */
  compare?: number | null;
}

export interface AccountingOptions {
  overhead?: TurnOverhead;
  /** Reported usage of this run. With it, the baseline is built from measurements (see below). */
  actual?: { tokensIn: number; tokensOut: number; source: "reported" | "estimated" };
  /** The routed tier ran on the same model as the strong tier (routing then saves nothing). */
  sameModelAsStrong?: boolean;
}

/**
 * Baseline = the same run on the SAME transport with every task on the strong tier and the employee's full
 * history pasted in, one turn per task (no batching, no cache credit).
 *
 * With reported usage (live transports, M2c honest path):
 *   baseline in  = the measured input of this turn (prompt + whatever the transport adds) + the extra prompt
 *                  tokens the full history would have added (chars/4 of full − compact)
 *   baseline out = the actual output (the same task on another model writes about as many tokens)
 *   routing      = 0: a lighter model's benefit is plan cost per token, which no SIWC/Codex route reports,
 *                  not fewer tokens. It is reported as "not measurable in tokens" instead of guessed.
 *   compaction   = full-history prompt tokens − compact prompt tokens
 *   batching     = the share of per-turn overhead + prefix a batched task did not pay again
 * With estimated usage (the mock), every number comes from the adapter's estimator (synthetic).
 * A measured other-transport overhead is reported as `transportComparisonEst`, never added to the baseline.
 */
export function accountRun(est: Estimator, task: { title: string; spec: string }, tier: ModelTier, compactPromptChars: number, fullHistoryPromptChars: number, opts: AccountingOptions = {}): Accounting {
  const ov = opts.overhead ?? { actual: 0, batchSize: 1 };
  const n = Math.max(1, ov.batchSize);
  const fullChars = Math.max(fullHistoryPromptChars, compactPromptChars);
  const batchingSavedEst = n > 1 ? Math.round(((ov.actual + (ov.prefixTokens ?? 0)) * (n - 1)) / n) : 0;
  const transportComparisonEst = ov.compare !== undefined && ov.compare !== null ? Math.max(0, ov.compare - ov.actual) : null;
  if (opts.actual?.source === "reported") {
    const compaction = Math.max(0, tokensForChars(fullChars) - tokensForChars(compactPromptChars));
    return {
      baselineTokensEst: opts.actual.tokensIn + compaction + opts.actual.tokensOut,
      routingSavedEst: 0,
      compactionSavedEst: compaction,
      batchingSavedEst,
      transportComparisonEst,
      overheadTokens: ov.actual,
    };
  }
  const total = (t: ModelTier, chars: number) => {
    const e = est.estimate({ ...task, tier: t, promptChars: chars });
    return e.tokensIn + e.tokensOut;
  };
  const strongFull = total("strong", fullChars);
  const strongCompact = total("strong", compactPromptChars);
  const routed = total(tier, compactPromptChars);
  return {
    baselineTokensEst: strongFull + ov.actual,
    routingSavedEst: opts.sameModelAsStrong ? 0 : Math.max(0, strongCompact - routed),
    compactionSavedEst: Math.max(0, strongFull - strongCompact),
    batchingSavedEst,
    transportComparisonEst,
    overheadTokens: ov.actual,
  };
}

/**
 * Per-turn overhead = reported input tokens of a turn minus our own prompt's estimated tokens. Signed: a small
 * negative value means "no hidden overhead, within the chars/4 estimate's error".
 */
export const measureOverhead = (reportedTokensIn: number, promptChars: number): number => Math.round(reportedTokensIn - tokensForChars(promptChars));

/** |overhead| below this share of the prompt (or 50 tokens) is reported as "~0, within estimate error". */
export const overheadWithinError = (overhead: number, promptTokens: number): boolean => Math.abs(overhead) <= Math.max(50, promptTokens * 0.05);

/** Accounting uses the overhead as a non-negative count; a value within the estimate's error counts as 0. */
export const overheadForAccounting = (measured: number | undefined): number => (measured === undefined || overheadWithinError(measured, 0) ? 0 : Math.max(0, measured));

/** Provider prompt caching (OpenAI) only applies to prompts of at least 1024 tokens, in 128-token steps. */
export const CACHE_MIN_TOKENS = 1024;
export const cacheableTokens = (prefixTokens: number): number => (prefixTokens >= CACHE_MIN_TOKENS ? Math.floor(prefixTokens / 128) * 128 : 0);

// ------------------------------------------------------------------ batching

export interface BatchCandidate {
  id: string;
  assigneeId: string | null;
  spec: string;
  title: string;
  createdAt: string;
  tier: ModelTier;
}
export interface BatchOptions {
  windowMs: number;
  maxTasks: number;
  maxSpecChars: number;
}
export const DEFAULT_BATCH: BatchOptions = { windowMs: 5 * 60_000, maxTasks: 3, maxSpecChars: 400 };

const isSmall = (c: BatchCandidate, o: BatchOptions) => c.tier === "light" && c.spec.length <= o.maxSpecChars && !/\[\[mock:(transient_error|logic_error|limit_reached|tokens)/.test(c.spec);

/** Small light-tier tasks of the same employee created within `windowMs` of the primary merge into one turn. */
export function planBatch(primary: BatchCandidate, others: readonly BatchCandidate[], o: BatchOptions = DEFAULT_BATCH): BatchCandidate[] {
  if (!primary.assigneeId || !isSmall(primary, o)) return [primary];
  const t0 = Date.parse(primary.createdAt);
  const mates = others.filter((c) => c.id !== primary.id && c.assigneeId === primary.assigneeId && isSmall(c, o) && Math.abs(Date.parse(c.createdAt) - t0) <= o.windowMs);
  return [primary, ...mates.slice(0, o.maxTasks - 1)];
}

// ------------------------------------------------------------------ compaction

export interface CompactionConfig {
  everyRuns: number;
  everyTokens: number;
  maxChars: number;
}
export const DEFAULT_COMPACTION: CompactionConfig = { everyRuns: 3, everyTokens: 8000, maxChars: 1500 };

export function compactionConfigFromEnv(env: Record<string, string | undefined> = process.env): CompactionConfig {
  const n = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : d);
  return { everyRuns: n(env.COVENANT_HQ_COMPACT_RUNS, DEFAULT_COMPACTION.everyRuns), everyTokens: n(env.COVENANT_HQ_COMPACT_TOKENS, DEFAULT_COMPACTION.everyTokens), maxChars: DEFAULT_COMPACTION.maxChars };
}

export const shouldCompact = (since: { runs: number; tokens: number }, c: CompactionConfig): boolean => since.runs >= c.everyRuns || (since.runs > 0 && since.tokens >= c.everyTokens);

/**
 * Extractive rolling summary (no model call, so compaction itself costs no plan usage): the previous
 * summary's lines plus one line per new run, newest kept when over `maxChars`.
 */
export function buildSummary(previous: string | null, runs: ReadonlyArray<{ title: string; output: string | null }>, maxChars = DEFAULT_COMPACTION.maxChars): string {
  const lines = (previous ? previous.split("\n").filter(Boolean) : []).concat(
    runs.map((r) => {
      const first = (r.output ?? "").split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("[mock]") && !l.startsWith("```")) ?? "";
      return `- ${r.title.slice(0, 80)}: ${first.slice(0, 160)}`.trim();
    }),
  );
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (size + l.length + 1 > maxChars) break;
    kept.unshift(l);
    size += l.length + 1;
  }
  return kept.join("\n");
}

// ------------------------------------------------------------------ tier → model

export interface CatalogModel {
  id: string;
  model?: string;
  displayName?: string;
  isDefault?: boolean;
  hidden?: boolean;
}

/**
 * Ranked preference list per tier (first pattern with a visible match wins). "default" = the catalog's
 * default model (codex `isDefault`, or the first model the ChatGPT plan lists). Strong never takes a model
 * that looks small, light never one that looks large.
 */
export const TIER_PREFERENCES: Record<ModelTier, ReadonlyArray<RegExp | "default">> = {
  light: [/nano/i, /mini/i, /spark/i, /\blite\b|-lite/i, /small|fast|flash/i, "default"],
  standard: ["default"],
  strong: [/(^|[-_ ])pro\b/i, /\bmax\b|-max/i, /thinking|reason/i, /\bhigh\b|-high/i, "default"],
};
const LOOKS_SMALL = /nano|mini|spark|lite|small|fast|flash/i;
const LOOKS_LARGE = /(^|[-_ ])pro\b|\bmax\b|-max|thinking|reason/i;

/**
 * COVENANT_HQ_TIER_{LIGHT,STANDARD,STRONG} win. Otherwise each tier takes the first visible catalog model
 * that matches its ranked preference list (`TIER_PREFERENCES`). Null = let the transport pick its default.
 */
export function resolveTierModels(env: Record<string, string | undefined>, catalog: readonly CatalogModel[]): Record<ModelTier, string | null> {
  const visible = catalog.filter((m) => !m.hidden);
  const def = visible.find((m) => m.isDefault) ?? visible[0];
  const label = (m: CatalogModel) => `${m.id} ${m.model ?? ""} ${m.displayName ?? ""}`;
  const choose = (tier: ModelTier): CatalogModel | undefined => {
    for (const pref of TIER_PREFERENCES[tier]) {
      if (pref === "default") return def;
      const hit = visible.find((m) => pref.test(label(m)) && !(tier === "strong" && LOOKS_SMALL.test(label(m))) && !(tier === "light" && LOOKS_LARGE.test(label(m))));
      if (hit) return hit;
    }
    return def;
  };
  const pick = (v: string | undefined, tier: ModelTier) => {
    if (v?.trim()) return v.trim();
    const m = choose(tier);
    return m?.model ?? m?.id ?? null;
  };
  return { light: pick(env.COVENANT_HQ_TIER_LIGHT, "light"), standard: pick(env.COVENANT_HQ_TIER_STANDARD, "standard"), strong: pick(env.COVENANT_HQ_TIER_STRONG, "strong") };
}

/** Warning when two or more tiers resolve to the same model (routing then saves nothing between them). */
export function tierRoutingWarning(map: Record<ModelTier, string | null>): string | null {
  const name = (m: string | null) => m ?? "the transport's default model";
  if (map.light === map.standard && map.standard === map.strong) return `tier routing inactive: all tiers on ${name(map.light)}`;
  const tiers: ModelTier[] = ["light", "standard", "strong"];
  for (let i = 0; i < tiers.length; i++)
    for (let j = i + 1; j < tiers.length; j++)
      if (map[tiers[i]!] === map[tiers[j]!]) return `tier routing partly inactive: ${tiers[i]} and ${tiers[j]} both on ${name(map[tiers[i]!])}`;
  return null;
}
