// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { WINDOW_DURATION_MS, type LimitWindow, type Priority } from "@covenant-hq/core";
import type { Company, CompanyRepo, LimitSnapshot, Store, UsageSum } from "@covenant-hq/db";

// ------------------------------------------------------------------ cost math (API adapters only)

export interface Price {
  inPerMtok: number;
  outPerMtok: number;
  cachedPerMtok: number;
}

/**
 * USD cost for an API adapter run. Cached input tokens are billed at the cached rate, the rest of
 * the input at the normal rate. Subscription adapters have no per-token price → null, never 0.
 */
export function costUsd(usage: { tokensIn: number; tokensOut: number; tokensCached: number }, price: Price | null | undefined, billing: "subscription" | "api" | "local"): number | null {
  if (billing !== "api" || !price) return null;
  const cached = Math.min(usage.tokensCached, usage.tokensIn);
  const uncached = usage.tokensIn - cached;
  const micro = uncached * price.inPerMtok + cached * price.cachedPerMtok + usage.tokensOut * price.outPerMtok;
  // round to 1e-6 USD to avoid float noise in stored values
  return Math.round(micro) / 1_000_000;
}

// ------------------------------------------------------------------ time helpers

/** Local midnight of the day containing `nowMs`. */
export function startOfLocalDay(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** Local Monday 00:00 of the week containing `nowMs`. */
export function startOfLocalWeek(nowMs: number): number {
  const d = new Date(startOfLocalDay(nowMs));
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - dow);
  return d.getTime();
}
const iso = (ms: number) => new Date(ms).toISOString();

// ------------------------------------------------------------------ rollups

export interface CompanyRollup {
  companyId: string;
  today: UsageSum;
  week: UsageSum;
  allTime: UsageSum;
  byEmployee: Array<{ employeeId: string; name: string; today: UsageSum; week: UsageSum }>;
  byDay: Array<{ day: string; total: number; runs: number }>;
}

export function rollup(repo: CompanyRepo, nowMs: number): CompanyRollup {
  const day = iso(startOfLocalDay(nowMs));
  const week = iso(startOfLocalWeek(nowMs));
  return {
    companyId: repo.companyId,
    today: repo.usageSum({ sinceIso: day }),
    week: repo.usageSum({ sinceIso: week }),
    allTime: repo.usageSum(),
    byEmployee: repo.listEmployees().map((e) => ({
      employeeId: e.id,
      name: e.name,
      today: repo.usageSum({ employeeId: e.id, sinceIso: day }),
      week: repo.usageSum({ employeeId: e.id, sinceIso: week }),
    })),
    byDay: repo.usageByDay(iso(nowMs - 14 * 24 * 3600_000)),
  };
}

export function taskUsage(repo: CompanyRepo, taskId: string): UsageSum {
  return repo.usageSum({ taskId });
}

// ------------------------------------------------------------------ limit guard (PLAN §11)

export const WARN_PCT = 80;
export const PAUSE_PCT = 95;

export type GuardLevel = "ok" | "warn" | "pause";

export interface GuardDecision {
  level: GuardLevel;
  /** Priorities allowed to start now. Empty when paused. */
  allowed: Priority[];
  /** The binding window and its effective % for this company. */
  window: LimitWindow | "daily_cap" | "weekly_cap" | null;
  effectivePct: number;
  /** Plan-wide used % of the binding window. */
  planPct: number;
  /** This company's consumption of its share of the binding window, in %. */
  sharePct: number;
  resumeAt: string | null;
  reason: string;
}

/**
 * Company guard. Effective % = max(plan-wide window %, company's use of its window share %).
 * The company's portion of the window is its tokens / window capacity when the adapter knows the
 * capacity (mock); otherwise it is apportioned from the plan % by its token share (an upper bound,
 * since usage outside Covenant HQ — e.g. the owner's own ChatGPT use — is then attributed to us).
 *   ≥ 80% → warn, only `high` runs;  ≥ 95% (or a limit error / hard cap) → pause until reset.
 */
export function evaluateGuard(store: Store, company: Company, snapshots: LimitSnapshot[], nowMs: number, capacity: Partial<Record<LimitWindow, number>> = {}): GuardDecision {
  const repo = store.forCompany(company.id);
  const policy = company.limitPolicy;

  // hard daily/weekly token caps
  if (policy.dailyTokenCap !== null) {
    const used = repo.usageSum({ sinceIso: iso(startOfLocalDay(nowMs)) }).total;
    if (used >= policy.dailyTokenCap) {
      return { level: "pause", allowed: [], window: "daily_cap", effectivePct: 100, planPct: 0, sharePct: 100, resumeAt: iso(startOfLocalDay(nowMs) + 24 * 3600_000), reason: `Daily token cap ${policy.dailyTokenCap} reached (${used})` };
    }
  }
  if (policy.weeklyTokenCap !== null) {
    const used = repo.usageSum({ sinceIso: iso(startOfLocalWeek(nowMs)) }).total;
    if (used >= policy.weeklyTokenCap) {
      return { level: "pause", allowed: [], window: "weekly_cap", effectivePct: 100, planPct: 0, sharePct: 100, resumeAt: iso(startOfLocalWeek(nowMs) + 7 * 24 * 3600_000), reason: `Weekly token cap ${policy.weeklyTokenCap} reached (${used})` };
    }
  }

  let worst: GuardDecision = { level: "ok", allowed: ["low", "normal", "high"], window: null, effectivePct: 0, planPct: 0, sharePct: 0, resumeAt: null, reason: "within limits" };
  for (const snap of snapshots) {
    if (snap.resetsAt && Date.parse(snap.resetsAt) <= nowMs) continue; // window already reset
    const windowStart = snap.resetsAt ? Date.parse(snap.resetsAt) - WINDOW_DURATION_MS[snap.window] : nowMs - WINDOW_DURATION_MS[snap.window];
    const since = iso(windowStart);
    const mine = repo.usageSum({ sinceIso: since }).total;
    const cap = capacity[snap.window];
    let portionPct: number;
    if (cap && cap > 0) portionPct = (mine / cap) * 100;
    else {
      const all = store.totalTokensSince(since);
      portionPct = all > 0 ? snap.usedPct * (mine / all) : 0;
    }
    const sharePct = policy.windowShare > 0 ? (portionPct / policy.windowShare) : mine > 0 ? 100 : 0;
    const effectivePct = Math.round(Math.max(snap.usedPct, sharePct) * 10) / 10;
    if (effectivePct <= worst.effectivePct) continue;
    const level: GuardLevel = effectivePct >= PAUSE_PCT ? "pause" : effectivePct >= WARN_PCT ? "warn" : "ok";
    worst = {
      level,
      allowed: level === "pause" ? [] : level === "warn" ? ["high"] : ["low", "normal", "high"],
      window: snap.window,
      effectivePct,
      planPct: snap.usedPct,
      sharePct: Math.round(sharePct * 10) / 10,
      resumeAt: level === "pause" ? snap.resetsAt : null,
      reason:
        level === "pause"
          ? `${snap.window} window at ${effectivePct}% (≥ ${PAUSE_PCT}%): queued until reset`
          : level === "warn"
            ? `${snap.window} window at ${effectivePct}% (≥ ${WARN_PCT}%): only high-priority tasks run`
            : `${snap.window} window at ${effectivePct}%`,
    };
  }
  return worst;
}
