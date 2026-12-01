// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor

/** Event types written to the append-only log. The UI derives all live state from these. */
export const EVENT_TYPES = [
  "company.created",
  "company.updated",
  "goal.created",
  "goal.updated",
  "employee.created",
  "employee.updated",
  "employee.status",
  "task.created",
  "task.updated",
  "task.state",
  "task.decided",
  "task.cap_held",
  "task.input_refused",
  "task.output_refused",
  "quest.reviewed",
  "quest.reconciled",
  "run.started",
  "run.phase",
  "run.progress",
  "run.finished",
  "limit.snapshot",
  "limit.warning",
  "limit.paused",
  "approval.requested",
  "approval.updated",
  "approval.decided",
  "org.proposed",
  "org.approved",
  "org.rejected",
  "coordinator.woken",
  "external_action.simulated",
  "external_action.executed",
  "external_action.failed",
  "external_action.refused",
  "approval.expired",
  "tool.called",
  "tool.denied",
  "run.routed",
  "run.batched",
  "summary.created",
  "memory.source_added",
  "memory.claim_added",
  "memory.claim_rejected",
  "memory.decision_proposed",
  "memory.decision_decided",
  "memory.decision_superseded",
  "live.status",
  "limit.usage_limit",
  "limit.resumed",
  "transport.overhead",
  "effort.rejected",
  "run.truncated",
  "run.output_checked",
  "run.verified",
  "run.tiled",
  "catalog.pack_imported",
  "catalog.pack_removed",
  "employee.persona_applied",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface CovenantEvent {
  id: number;
  companyId: string | null;
  type: EventType;
  entity: string;
  entityId: string | null;
  data: Record<string, unknown>;
  ts: string;
}

export type RunProgress = {
  employeeId: string | null;
  taskId: string;
  stage: "read_image" | "slice" | "read_strip" | "merge" | "send" | "receive" | "write_structured" | "verify" | "verify_skipped" | "write_output" | "prepare_review";
  label: string;
};
