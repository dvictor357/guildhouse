// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Pure task router (PLAN §11 optimizer). Written fresh for Covenant HQ.
import type { ModelTier } from "@covenant-hq/core";

export const TIER_ORDER: readonly ModelTier[] = ["light", "standard", "strong"];

export type TaskKind = "light_work" | "drafting" | "planning" | "review";

export interface RouteTask {
  title: string;
  spec: string;
}
export interface RouteEmployee {
  role: string;
  /** True for the company coordinator (reporting root). */
  isCoordinator?: boolean;
}
/** Earlier runs of the same task, any order. */
export interface RouteHistory {
  runs: ReadonlyArray<{ tier: string | null; outcome: string }>;
}
export interface RouteDecision {
  tier: ModelTier;
  kind: TaskKind;
  escalated: boolean;
  reason: string;
}

const PLANNING = /\b(plan|planning|strategy|strategi[cz]|kpi tree|split into tasks|break (it )?down|roadmap|prioriti[sz]e|architect)/i;
const REVIEW = /\b(review|audit|critique|evaluate|assess|approve)\b/i;
const LIGHT = /\b(classif(y|ication)|categori[sz]e|summar(y|ise|ize)|reformat|format as|convert|translate|tag|extract|label|dedupe|rename|tl;?dr)\b/i;
const COORDINATOR_ROLE = /\b(lead|coordinator|chief|head|director|strategist|manager of)\b/i;
/** Below this many characters (title + spec) a task counts as short. */
export const SHORT_TASK_CHARS = 120;

const FAILED = new Set(["transient_error", "logic_error"]);

export function classifyTask(task: RouteTask, employee: RouteEmployee): TaskKind {
  const text = `${task.title}\n${task.spec}`;
  if (REVIEW.test(task.title)) return "review";
  if (PLANNING.test(text)) return "planning";
  if (LIGHT.test(task.title) || text.replace(/\[\[mock:[^\]]*\]\]/g, "").trim().length < SHORT_TASK_CHARS) return "light_work";
  if (employee.isCoordinator || COORDINATOR_ROLE.test(employee.role)) return "planning";
  return "drafting";
}

const KIND_TIER: Record<TaskKind, ModelTier> = { light_work: "light", drafting: "standard", planning: "strong", review: "strong" };

export const nextTier = (t: ModelTier): ModelTier => TIER_ORDER[Math.min(TIER_ORDER.indexOf(t) + 1, TIER_ORDER.length - 1)]!;

/**
 * classify / summarize / reformat / short → light; drafting → standard; planning / review / coordinator → strong.
 * After a failed light-tier run of the same task, escalate one tier (once: only light escalates).
 */
export function route(task: RouteTask, employee: RouteEmployee, history: RouteHistory = { runs: [] }): RouteDecision {
  const kind = classifyTask(task, employee);
  const base = KIND_TIER[kind];
  if (base === "light" && history.runs.some((r) => r.tier === "light" && FAILED.has(r.outcome))) {
    return { tier: nextTier(base), kind, escalated: true, reason: `${kind} → light, escalated to ${nextTier(base)} after a light-tier failure` };
  }
  return { tier: base, kind, escalated: false, reason: `${kind} → ${base}` };
}
