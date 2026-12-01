// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Output-side levers (M2d): reasoning effort per tier and a per-tier answer budget. Pure; written fresh.
import type { ModelTier } from "@covenant-hq/core";

const TIERS: readonly ModelTier[] = ["light", "standard", "strong"];

/** Accepted values for COVENANT_HQ_TIER_<TIER>_EFFORT. `default` pins "send no effort" for that tier. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;

export const DEFAULT_TIER_EFFORT: Record<ModelTier, string> = { light: "low", standard: "medium", strong: "high" };

/**
 * Answer budget per tier (visible tokens). The live M2c run averaged ~1490 output tokens per task over a mix of
 * tiers, so the ceiling sits above typical answers: it stops rambling, it is not a target.
 */
export const DEFAULT_TIER_ANSWER_TOKENS: Record<ModelTier, number> = { light: 800, standard: 1600, strong: 3000 };

/**
 * `max_output_tokens` counts reasoning too, so the hard ceiling must leave room for it or a high-effort turn
 * ends with no answer at all. Unknown effort (model default) is treated like medium.
 */
export const REASONING_HEADROOM: Record<string, number> = { none: 256, minimal: 256, low: 1024, medium: 4096, high: 8192, xhigh: 16384 };
const DEFAULT_HEADROOM = 4096;
/** The prompt asks for the budget; the hard ceiling sits 25% above it so a slight overrun still finishes. */
const CEILING_SLACK = 1.25;

export type EffortMode = "tier" | "off";
export type AnswerBudgetMode = "on" | "off";

export interface TierOutput {
  model: string | null;
  /** Reasoning effort to send; null = the model's default. */
  effort: string | null;
  effortSource: "collision" | "pinned" | null;
  /** The effort this tier would use, refused by the model (the tier then runs on the model default). */
  effortRejected: string | null;
  /** Answer budget in the prompt; null = off. */
  answerTokens: number | null;
  /** Hard ceiling sent to the API (reasoning included); null = none. */
  maxOutputTokens: number | null;
}
export type OutputPlan = Record<ModelTier, TierOutput>;

export interface OutputPlanOptions {
  effort: EffortMode;
  answerBudget: AnswerBudgetMode;
  /** What the transport can send. Without `maxOutputTokens` the budget is prompt-level only. */
  capabilities: { reasoningEffort: boolean; maxOutputTokens: boolean };
  /** Efforts a model has refused. */
  rejected?: ReadonlyArray<{ model: string; effort: string }>;
}

const envKey = (tier: ModelTier, suffix: string) => `COVENANT_HQ_TIER_${tier.toUpperCase()}_${suffix}`;

function pinnedEffort(env: Record<string, string | undefined>, tier: ModelTier): string | null | undefined {
  const name = envKey(tier, "EFFORT");
  const v = env[name]?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "default") return null;
  if (!(EFFORTS as readonly string[]).includes(v)) throw new Error(`${name}="${v}" is not a reasoning effort. Use one of: ${EFFORTS.join(", ")}, or default.`);
  return v;
}

function tokensFromEnv(env: Record<string, string | undefined>, name: string, fallback: number | null): number | null {
  const v = env[name]?.trim();
  if (!v) return fallback;
  if (!/^\d+$/.test(v)) throw new Error(`${name}="${v}" must be a whole number of tokens (0 turns it off).`);
  return Number(v) === 0 ? null : Number(v);
}

/** COVENANT_HQ_EFFORT=tier|off (default off: the live A/B of 2026-11-04 showed no token saving from tier effort). */
export function effortModeFromEnv(env: Record<string, string | undefined>): EffortMode {
  const v = env.COVENANT_HQ_EFFORT?.trim() || "off";
  if (v !== "tier" && v !== "off") throw new Error(`COVENANT_HQ_EFFORT="${v}" is not valid. Use tier or off.`);
  return v;
}

/** COVENANT_HQ_ANSWER_BUDGET=on|off (default on). */
export function answerBudgetModeFromEnv(env: Record<string, string | undefined>): AnswerBudgetMode {
  const v = env.COVENANT_HQ_ANSWER_BUDGET?.trim() || "on";
  if (v !== "on" && v !== "off") throw new Error(`COVENANT_HQ_ANSWER_BUDGET="${v}" is not valid. Use on or off.`);
  return v;
}

/** A tier shares its model with another tier, so model routing cannot tell them apart. */
export const tierCollides = (models: Record<ModelTier, string | null>, tier: ModelTier): boolean => TIERS.some((t) => t !== tier && models[t] === models[tier]);

export const maxOutputFor = (answerTokens: number, effort: string | null): number => Math.ceil(answerTokens * CEILING_SLACK) + (effort ? (REASONING_HEADROOM[effort] ?? DEFAULT_HEADROOM) : DEFAULT_HEADROOM);

/**
 * Per tier: the effort and output budget to use.
 * Effort: `off` (the default) sends none, pins included. With `tier`, a pin (COVENANT_HQ_TIER_<TIER>_EFFORT) wins;
 * otherwise a tier whose model is shared with another tier gets the mapping, and a tier alone on its model keeps
 * the model default.
 * Budget: COVENANT_HQ_TIER_<TIER>_ANSWER_TOKENS (0 = off), and COVENANT_HQ_TIER_<TIER>_MAX_OUTPUT_TOKENS to set the
 * hard ceiling directly (0 = none).
 */
export function resolveOutputPlan(env: Record<string, string | undefined>, models: Record<ModelTier, string | null>, o: OutputPlanOptions): OutputPlan {
  const plan = {} as OutputPlan;
  for (const tier of TIERS) {
    const model = models[tier];
    const pin = pinnedEffort(env, tier);
    let effort: string | null = null;
    let effortSource: TierOutput["effortSource"] = null;
    if (o.effort === "tier" && o.capabilities.reasoningEffort) {
      if (pin !== undefined) [effort, effortSource] = [pin, pin ? "pinned" : null];
      else if (tierCollides(models, tier)) [effort, effortSource] = [DEFAULT_TIER_EFFORT[tier], "collision"];
    }
    const refused = effort !== null && (o.rejected ?? []).some((r) => r.model === model && r.effort === effort);
    const sent = refused ? null : effort;
    const answerTokens = o.answerBudget === "on" ? tokensFromEnv(env, envKey(tier, "ANSWER_TOKENS"), DEFAULT_TIER_ANSWER_TOKENS[tier]) : null;
    const ceiling = answerTokens !== null && o.capabilities.maxOutputTokens ? tokensFromEnv(env, envKey(tier, "MAX_OUTPUT_TOKENS"), maxOutputFor(answerTokens, sent)) : null;
    plan[tier] = { model, effort: sent, effortSource: refused ? null : effortSource, effortRejected: refused ? effort : null, answerTokens, maxOutputTokens: ceiling };
  }
  return plan;
}

/** After a model refuses an effort: every tier on that model and effort falls back to the model default. */
export function withEffortRejected(plan: OutputPlan, model: string | null, effort: string): OutputPlan {
  const next = { ...plan };
  for (const tier of TIERS) {
    const t = plan[tier];
    if (t.model === model && t.effort === effort) next[tier] = { ...t, effort: null, effortSource: null, effortRejected: effort };
  }
  return next;
}

/** One line per tier for live:check, G2 and logs. */
export function describeTierOutput(t: TierOutput | undefined, supportsEffort = true): string {
  if (!t) return "";
  const effort = !supportsEffort ? "effort n/a on this transport" : t.effortRejected ? `effort model default (${t.effortRejected} rejected)` : t.effort ? `effort ${t.effort}${t.effortSource === "pinned" ? " (pinned)" : ""}` : "effort model default";
  const budget = t.answerTokens === null ? "answer budget off" : `answer ≤${t.answerTokens} tok${t.maxOutputTokens !== null ? `, ceiling ${t.maxOutputTokens}` : " (prompt only)"}`;
  return `${effort} · ${budget}`;
}

/** Prompt wording for the budget. ~0.75 words per token, rounded so the number does not read as a target. */
export function answerBudgetInstruction(tokens: number): string {
  const words = Math.max(50, Math.round((tokens * 0.75) / 50) * 50);
  return `Be as brief as the task allows and stop when it is done. Upper limit: about ${words} words. This is a ceiling, not a target: never pad. If the task truly needs more, cover what matters most and finish cleanly.`;
}

/** Second turn after a cut-off answer: store:false means the partial answer has to be sent back. */
export const continuationBody = (body: string, partial: string): string =>
  `${body}\n\n## Your answer so far (cut off by the length limit)\n${partial}\n\n## Continue\nContinue from exactly where the text above stops. Do not repeat anything and do not restart. Finish as briefly as you can.`;

/** The continuation only finishes text: it thinks at most at low effort. */
export const continuationEffort = (effort: string | null): string | null => (effort === null || effort === "none" || effort === "minimal" ? effort : "low");

/** The continuation gets half the first turn's ceiling, so a truncated task costs at most 1.5 ceilings of output. */
export const continuationCeiling = (maxOutputTokens: number | null): number | null => (maxOutputTokens === null ? null : Math.ceil(maxOutputTokens / 2));

export interface OutputSide {
  tasksDone: number;
  tasksTotal: number;
  tokensOut: number;
  tokensReasoning: number;
  label: string;
}

/**
 * Measured A/B of two G2 runs (same transport, same tasks). Separate from "saved", which stays compaction and
 * batching against the same-transport baseline. Refuses to compare runs that did not finish the same work.
 */
export function compareOutputSide(a: OutputSide, b: OutputSide): string {
  if (a.tasksDone !== b.tasksDone || a.tasksTotal !== b.tasksTotal) return `vs ${b.label}: not comparable (${a.tasksDone}/${a.tasksTotal} tasks done here, ${b.tasksDone}/${b.tasksTotal} there)`;
  const delta = (now: number, then: number) => `${then} → ${now} (${now - then >= 0 ? "+" : ""}${now - then}${then > 0 ? `, ${(((now - then) / then) * 100).toFixed(1)}%` : ""})`;
  return `vs ${b.label}: output tok ${delta(a.tokensOut, b.tokensOut)} · reasoning tok ${delta(a.tokensReasoning, b.tokensReasoning)} — measured on one pair of runs, a separate comparison, not in "saved"`;
}
