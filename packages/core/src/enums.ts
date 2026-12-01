// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor

export const TASK_STATES = ["queued", "claimed", "running", "review", "done", "blocked", "failed", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_TASK_STATES: readonly TaskState[] = ["done", "failed", "cancelled"];

/** Who closes a quest: `auto` passes on a finished run; `human` waits in `review` for the owner's verdict. */
export const REVIEW_MODES = ["auto", "human"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

export const PRIORITIES = ["low", "normal", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** Employee status as shown in the guild hall. Derived only from orchestrator events. */
export const EMPLOYEE_STATUSES = ["idle", "thinking", "working", "waiting_for_owner", "blocked", "done"] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number];

export const APPROVAL_KINDS = ["org_plan", "external_action", "decision", "limit_raise", "tool_use"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_STATUSES = ["pending", "approved", "rejected", "superseded", "expired"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Owner-gated external actions. Each needs an approval; only the broker can run one, and only some have an executor. */
export const EXTERNAL_ACTIONS = ["publish_ads", "spend_budget", "post_social", "contact_client"] as const;
export type ExternalAction = (typeof EXTERNAL_ACTIONS)[number];

export const LIMIT_WINDOWS = ["5h", "weekly"] as const;
export type LimitWindow = (typeof LIMIT_WINDOWS)[number];

export const WINDOW_DURATION_MS: Record<LimitWindow, number> = {
  "5h": 5 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

/** Model tiers (PLAN §11 optimizer). Mapped to concrete models per adapter (COVENANT_HQ_TIER_*). */
export const MODEL_TIERS = ["light", "standard", "strong"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export const USAGE_SOURCES = ["reported", "estimated"] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const RUN_OUTCOMES = ["running", "success", "transient_error", "logic_error", "limit_reached", "cancelled", "truncated"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];
