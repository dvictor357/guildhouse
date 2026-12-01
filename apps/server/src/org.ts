// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { mockArchitect } from "@covenant-hq/adapters";
import { ApprovalError, decide, type Actor } from "@covenant-hq/approvals";
import { applyPinnedEdits, CreateEmployeeSchema, CreateTaskSchema, OrgPlanPayloadSchema, OrgProposalSchema, PinnedEditsSchema, type OrgPlanPayload, type PinnedEdits } from "@covenant-hq/core";
import type { Approval, CompanyRepo, Task } from "@covenant-hq/db";

/** Usage estimate vs the company's limits, shown to the owner with the plan. */
function usageWarnings(repo: CompanyRepo, payload: OrgPlanPayload): string[] {
  const policy = repo.company().limitPolicy;
  const out: string[] = [];
  for (const t of payload.proposal.firstTasks) {
    if (t.estimatedTokens > policy.perTaskTokenCap) out.push(`"${t.title}" estimate ${t.estimatedTokens} exceeds per-task cap ${policy.perTaskTokenCap}`);
  }
  if (policy.dailyTokenCap !== null && payload.proposal.usageEstimate.totalTokens > policy.dailyTokenCap) {
    out.push(`first-task estimate ${payload.proposal.usageEstimate.totalTokens} exceeds daily cap ${policy.dailyTokenCap}`);
  }
  return out;
}

/**
 * Ask the (mock) architect for an org plan and put it in the inbox. Nothing runs before approval.
 * A re-proposal supersedes the pending one and keeps the owner's pinned edits.
 */
export function proposeOrg(repo: CompanyRepo, goalId: string): Approval {
  const goal = repo.getGoal(goalId);
  if (!goal) throw new ApprovalError("NOT_FOUND", `Goal ${goalId} not found in this company`);
  const company = repo.company();
  const raw = mockArchitect({ companyName: company.name, mission: company.mission, goalTitle: goal.title, successCriteria: goal.successCriteria });
  const parsed = OrgProposalSchema.safeParse(raw); // architect output is untrusted
  if (!parsed.success) throw new ApprovalError("INVALID", `Architect returned an invalid OrgProposal: ${parsed.error.issues.map((i) => i.message).join("; ")}`);

  const previous = repo.listApprovals({ kind: "org_plan" }).filter((a) => a.payload.goalId === goalId);
  const last = previous[previous.length - 1];
  const pinned: PinnedEdits = last ? PinnedEditsSchema.parse(last.payload.pinned ?? {}) : {};
  for (const p of previous) if (p.status === "pending") repo.decideApproval(p.id, "superseded", "re-proposed", "superseded");

  const payload: OrgPlanPayload = { goalId, proposal: applyPinnedEdits(parsed.data, pinned), pinned };
  const approval = repo.createApproval({ kind: "org_plan", payload: { ...payload, warnings: usageWarnings(repo, payload) }, proposedBy: "architect:mock" });
  repo.event("org.proposed", "approval", approval.id, { goalId, headcount: payload.proposal.employees.length, tasks: payload.proposal.firstTasks.length });
  return approval;
}

/** Owner edits: merged into pinned edits (survive re-proposal) and applied to the proposal. */
export function editOrgPlan(repo: CompanyRepo, approvalId: string, edits: PinnedEdits): Approval {
  const a = repo.getApproval(approvalId);
  if (!a || a.kind !== "org_plan") throw new ApprovalError("NOT_FOUND", `Org plan ${approvalId} not found in this company`);
  if (a.status !== "pending") throw new ApprovalError("ALREADY_DECIDED", `Org plan ${approvalId} is already ${a.status}`);
  const current = OrgPlanPayloadSchema.parse({ goalId: a.payload.goalId, proposal: a.payload.proposal, pinned: a.payload.pinned });
  const keys = new Set(current.proposal.employees.map((e) => e.key));
  for (const k of Object.keys(edits)) if (!keys.has(k)) throw new ApprovalError("INVALID", `No proposed employee "${k}"`);
  const pinned: PinnedEdits = { ...current.pinned };
  for (const [k, v] of Object.entries(edits)) {
    const prev = pinned[k] ?? {};
    pinned[k] = { ...prev, ...v, ...(v.persona || prev.persona ? { persona: { ...prev.persona, ...v.persona } } : {}) };
  }
  const proposal = OrgProposalSchema.parse(applyPinnedEdits(current.proposal, pinned));
  const next: OrgPlanPayload = { goalId: current.goalId, proposal, pinned };
  const updated = repo.updateApprovalPayload(approvalId, { ...next, warnings: usageWarnings(repo, next) });
  if (!updated) throw new ApprovalError("ALREADY_DECIDED", `Org plan ${approvalId} was decided concurrently`);
  return updated;
}

/** Approve: create employees + first tasks (idempotent), emit org.approved, wake the coordinator. */
export function approveOrgPlan(repo: CompanyRepo, approvalId: string, actor: Actor, onWake?: () => void): { approval: Approval; employeeIds: Record<string, string>; taskIds: string[] } {
  const a = repo.getApproval(approvalId);
  if (!a || a.kind !== "org_plan") throw new ApprovalError("NOT_FOUND", `Org plan ${approvalId} not found in this company`);
  const payload = OrgPlanPayloadSchema.parse({ goalId: a.payload.goalId, proposal: a.payload.proposal, pinned: a.payload.pinned });
  const approval = decide(repo, approvalId, "approve", null, actor);
  const { proposal } = payload;
  const share = Math.round((1 / proposal.employees.length) * 1000) / 1000;
  const ids: Record<string, string> = {};
  // coordinator first so reporting lines resolve
  const ordered = [...proposal.employees].sort((x, y) => (x.reportsTo === null ? -1 : 0) - (y.reportsTo === null ? -1 : 0));
  for (const e of ordered) {
    const created = repo.createEmployee(
      CreateEmployeeSchema.parse({
        name: e.name,
        role: e.role,
        title: e.title,
        reportsTo: e.reportsTo ? (ids[e.reportsTo] ?? null) : null,
        persona: e.persona,
        modelPolicy: { tier: e.tier },
        toolAllowlist: payload.pinned[e.key]?.catalog?.toolAllowlist ?? [],
        usageShare: share,
        sprite: e.sprite,
        personaPrompt: payload.pinned[e.key]?.catalog?.personaPrompt ?? null,
        personaSource: payload.pinned[e.key]?.catalog?.personaSource ?? null,
      }),
    );
    ids[e.key] = created.id;
  }
  const taskIds: string[] = [];
  for (const t of proposal.firstTasks) {
    const { task } = repo.createTask(CreateTaskSchema.parse({ goalId: payload.goalId, assigneeId: ids[t.assignee] ?? null, title: t.title, spec: t.spec, priority: t.priority, reviewMode: "auto" }));
    taskIds.push(task.id);
  }
  const coordinatorId = ids[proposal.coordinator] ?? null;
  repo.event("org.approved", "approval", approvalId, { goalId: payload.goalId, employees: Object.keys(ids).length, tasks: taskIds.length, coordinatorId });
  repo.event("coordinator.woken", "employee", coordinatorId, { reason: "org approved" });
  onWake?.();
  return { approval, employeeIds: ids, taskIds };
}

export function rejectOrgPlan(repo: CompanyRepo, approvalId: string, note: string | null, actor: Actor): Approval {
  const a = repo.getApproval(approvalId);
  if (!a || a.kind !== "org_plan") throw new ApprovalError("NOT_FOUND", `Org plan ${approvalId} not found in this company`);
  const decided = decide(repo, approvalId, "reject", note, actor);
  repo.event("org.rejected", "approval", approvalId, { goalId: a.payload.goalId, note });
  return decided;
}

/** Decide a blocked-task decision: approve = unblock (doubling the token cap if that was the cause), reject = cancel. */
export function decideBlockedTask(repo: CompanyRepo, approvalId: string, verdict: "approve" | "reject", note: string | null, actor: Actor): Approval {
  const decided = decide(repo, approvalId, verdict, note, actor);
  const taskId = String(decided.payload.taskId ?? "");
  const task = repo.getTask(taskId);
  if (!task || task.state !== "blocked") return decided;
  applyBlockedDecision(repo, task, verdict === "approve" ? "unblock" : "cancel", note, decided.payload.cause === "token_cap");
  return decided;
}

export type BlockedTaskAction = "unblock" | "cancel";

function applyBlockedDecision(repo: CompanyRepo, task: Task, action: BlockedTaskAction, note: string | null, tokenCapCause: boolean): Task {
  const suffix = note ? `: ${note}` : "";
  let next: Task | undefined;
  if (action === "unblock") {
    const tokenCap = tokenCapCause && task.tokenCap ? task.tokenCap * 2 : undefined;
    next = repo.transitionTask(task.id, ["blocked"], "queued", { stateReason: `unblocked by owner${suffix}`, notBefore: null, ...(tokenCap ? { tokenCap } : {}) });
  } else {
    next = repo.transitionTask(task.id, ["blocked"], "cancelled", { stateReason: `cancelled by owner${suffix}` });
  }
  if (!next) throw new ApprovalError("ALREADY_DECIDED", `Task ${task.id} is no longer blocked`);
  repo.event("task.decided", "task", task.id, { action, note });
  if (task.assigneeId && repo.getEmployee(task.assigneeId)?.status === "blocked") repo.setEmployeeStatus(task.assigneeId, "idle", { reason: "owner decided" });
  return next;
}

/**
 * Owner decision on a blocked task (from the inbox): unblock with an optional note, or cancel.
 * Resolves the pending `task_blocked` decision in the inbox, if there is one.
 */
export function decideBlockedTaskById(repo: CompanyRepo, taskId: string, action: BlockedTaskAction, note: string | null, actor: Actor): { task: Task; approval: Approval | null } {
  const task = repo.getTask(taskId);
  if (!task) throw new ApprovalError("NOT_FOUND", `Task ${taskId} not found in this company`);
  if (task.state !== "blocked") throw new ApprovalError("ALREADY_DECIDED", `Task ${taskId} is ${task.state}, not blocked`);
  const pending = repo.listApprovals({ status: "pending", kind: "decision" }).filter((a) => a.payload.type === "task_blocked" && a.payload.taskId === taskId);
  let approval: Approval | null = null;
  for (const a of pending) approval = decide(repo, a.id, action === "unblock" ? "approve" : "reject", note, actor);
  const tokenCapCause = pending.some((a) => a.payload.cause === "token_cap");
  return { task: applyBlockedDecision(repo, task, action, note, tokenCapCause), approval };
}
