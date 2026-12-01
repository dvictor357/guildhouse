// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { TaskState } from "./enums.js";

/**
 * Task lifecycle (PLAN §6): queued → claimed → running → review → done | blocked | failed | cancelled.
 * `running → queued` covers transient retries and usage-limit re-queueing (not a failure).
 * `blocked → queued` is the owner unblocking a task from the inbox.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  queued: ["claimed", "blocked", "cancelled"],
  claimed: ["running", "queued", "blocked", "cancelled"],
  running: ["review", "queued", "blocked", "failed", "cancelled"],
  review: ["done", "queued", "blocked", "cancelled"],
  blocked: ["queued", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: TaskState,
    readonly to: TaskState,
  ) {
    super(`Illegal task transition ${from} → ${to}; allowed from ${from}: ${TASK_TRANSITIONS[from].join(", ") || "(none, terminal)"}`);
  }
}

export function assertTransition(from: TaskState, to: TaskState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}
