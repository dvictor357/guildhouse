// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Approval broker. Agents only propose; only a human decides. M3b adds the one path to an executor:
// approve → one-time receipt (hash-bound, expiring) → verify + consume atomically → execute at most once.
import { EXTERNAL_ACTIONS, type ExternalAction, type ExternalActionRequest } from "@covenant-hq/core";
import { newId, type Approval, type CompanyRepo } from "@covenant-hq/db";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { outboxExecutor } from "./executors/outbox.js";
import type { Executor, ExecutionResult } from "./executors/types.js";
import { webhookExecutor } from "./executors/webhook.js";
import { actionHash, authorize, canonicalAction, canonicalJson, EXTERNAL_ACTION_CATEGORY, sha256Hex, type BoundAction } from "./policy.js";

export const NO_EXECUTOR_RESOLUTION = "approved, no executor configured";
/** Requested before M3b: nothing binds it to an exact action, so it can never run. */
export const LEGACY_RESOLUTION = "approved, not executed (requested before executors existed)";
export const EXPIRED_RESOLUTION = "expired, not executed";
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export type ApprovalErrorCode = "NOT_FOUND" | "ALREADY_DECIDED" | "POLICY_DENY" | "HUMAN_REQUIRED" | "UNKNOWN_ACTION" | "INVALID" | "EXPIRED" | "HASH_MISMATCH" | "RECEIPT_INVALID" | "RECEIPT_CONSUMED" | "NOT_APPROVED" | "EXECUTOR_UNAVAILABLE" | "DESTINATION_CHANGED" | "EVIDENCE_INVALID";

export class ApprovalError extends Error {
  constructor(
    readonly code: ApprovalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

export interface Actor {
  type: "human" | "agent" | "system";
  id: string;
}

/** Proof that the owner approved one exact action. Good for one execution; the secret is never stored in clear. */
export interface ExecutionReceipt {
  id: string;
  approvalId: string;
  companyId: string;
  actionHash: string;
  secret: string;
}

export interface BrokerOptions {
  dataDir: string;
  env?: Record<string, string | undefined>;
  /** For the webhook executor; tests inject a fake or a spy. */
  fetch?: typeof fetch;
  approvalTtlMs?: number;
}

const isExternalAction = (a: string): a is ExternalAction => (EXTERNAL_ACTIONS as readonly string[]).includes(a);

/** The actions that can run at all. PAYMENT and DEPLOY have no executor, whatever an approval row says. */
const EXECUTABLE_ACTIONS: readonly string[] = Object.freeze(["post_social", "contact_client"] satisfies ExternalAction[]);

function webhookUrl(env: Record<string, string | undefined>): URL | null {
  const v = env.COVENANT_HQ_WEBHOOK_URL?.trim();
  if (!v) return null;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new Error("COVENANT_HQ_WEBHOOK_URL is not a valid URL. Use http(s)://host/path, or leave it empty to use the outbox.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`COVENANT_HQ_WEBHOOK_URL must use http or https, not ${url.protocol}`);
  return url;
}

const sameSecret = (given: string, hash: string): boolean => {
  const a = Buffer.from(sha256Hex(given));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Re-derive the approved action from what is stored, refusing unless every copy of it agrees. */
function verifiedAction(a: Approval, expectedHash: string): BoundAction {
  const mismatch = (what: string) => new ApprovalError("HASH_MISMATCH", `Approval ${a.id} does not match what was requested (${what}); refused`);
  const canonical = a.canonicalAction;
  if (!canonical || !a.actionHash) throw mismatch("no bound action");
  const hash = sha256Hex(canonical);
  if (hash !== expectedHash || hash !== a.actionHash) throw mismatch("hash");
  const bound = JSON.parse(canonical) as BoundAction;
  if (canonicalAction(bound) !== canonical) throw mismatch("not canonical");
  if (bound.companyId !== a.companyId) throw mismatch("company");
  const p = a.payload;
  if (canonicalJson({ action: p.action, category: p.category, target: p.target, args: p.args }) !== canonicalJson({ action: bound.action, category: bound.category, target: bound.target, args: bound.args })) throw mismatch("payload");
  return bound;
}

/**
 * Decide an approval that has no executor. Only humans decide; each approval is decided at most once. Approving an
 * external action must go through `Broker.decide`, so this function can never skip the receipt.
 */
export function decide(repo: CompanyRepo, approvalId: string, verdict: "approve" | "reject", note: string | null, actor: Actor): Approval {
  const current = pendingApproval(repo, approvalId, actor);
  if (verdict === "approve" && current.kind === "external_action") throw new ApprovalError("INVALID", "External actions are approved through the broker");
  const decided = repo.decideApproval(approvalId, verdict === "approve" ? "approved" : "rejected", note, verdict === "approve" ? "approved" : "rejected");
  if (!decided) throw new ApprovalError("ALREADY_DECIDED", `Approval ${approvalId} was decided concurrently`);
  if (decided.kind === "external_action" || decided.payload.type === "quest_review") releaseWaitingEmployee(repo, decided.proposedBy);
  return decided;
}

function pendingApproval(repo: CompanyRepo, approvalId: string, actor: Actor): Approval {
  if (actor.type !== "human") throw new ApprovalError("HUMAN_REQUIRED", `Only the owner can decide approvals (actor type: ${actor.type})`);
  const current = repo.getApproval(approvalId);
  if (!current) throw new ApprovalError("NOT_FOUND", `Approval ${approvalId} not found in this company`);
  if (current.status !== "pending") throw new ApprovalError("ALREADY_DECIDED", `Approval ${approvalId} is already ${current.status}`);
  return current;
}

/** An employee waiting on the owner goes back to idle once none of their approvals are pending. */
export function releaseWaitingEmployee(repo: CompanyRepo, employeeId: string): void {
  const emp = repo.getEmployee(employeeId);
  if (!emp || emp.status !== "waiting_for_owner") return;
  const stillPending = repo.listApprovals({ status: "pending" }).some((a) => a.proposedBy === employeeId && (a.kind === "external_action" || a.payload.type === "quest_review"));
  if (!stillPending) repo.setEmployeeStatus(employeeId, "idle", { reason: "owner decided" });
}

const isExpired = (repo: CompanyRepo, expiresAt: string | null): boolean => expiresAt !== null && repo.nowMs() >= Date.parse(expiresAt);

/** The single owner of external actions: requests them, decides them, and is the only code that reaches an executor. */
export class Broker {
  private readonly executors = new Map<string, Executor>();
  /** Which executor new post_social and contact_client approvals bind to. */
  readonly defaultExecutor: string;
  private readonly ttlMs: number;

  constructor(opts: BrokerOptions) {
    const outbox = outboxExecutor(opts.dataDir);
    this.executors.set(outbox.name, outbox);
    this.defaultExecutor = outbox.name;
    const url = webhookUrl(opts.env ?? {});
    if (url) {
      const webhook = webhookExecutor(url, () => opts.fetch ?? fetch);
      this.executors.set(webhook.name, webhook);
      this.defaultExecutor = webhook.name;
    }
    this.ttlMs = opts.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

  /** Turn a proposed external action into an inbox approval. An identical request still pending is returned as is. */
  requestExternalAction(repo: CompanyRepo, req: ExternalActionRequest, actor: Actor): Approval {
    if (!isExternalAction(req.action)) throw new ApprovalError("UNKNOWN_ACTION", `Unknown external action "${String(req.action)}"`);
    const employee = repo.getEmployee(req.employeeId);
    if (!employee) throw new ApprovalError("NOT_FOUND", `Employee ${req.employeeId} not found in this company`);
    const category = EXTERNAL_ACTION_CATEGORY[req.action];
    const decision = authorize(category);
    if (decision.outcome !== "requires_approval") {
      throw new ApprovalError("POLICY_DENY", `Host policy for ${category} is "${decision.outcome}"; external actions must require approval`);
    }
    const executor = EXECUTABLE_ACTIONS.includes(req.action) ? this.defaultExecutor : undefined;
    const destination = executor ? this.executors.get(executor)?.destination : undefined;
    const bound: BoundAction = { companyId: repo.companyId, employeeId: employee.id, action: req.action, category, target: req.target, args: req.args, ...(executor ? { executor } : {}), ...(destination ? { destination } : {}) };
    const hash = actionHash(bound);
    const existing = repo.findPendingByHash(hash);
    if (existing && !isExpired(repo, existing.expiresAt)) return existing;
    const approval = repo.createApproval({
      kind: "external_action",
      payload: { action: req.action, category, target: req.target, args: req.args, employeeName: employee.name, executor: executor ?? null },
      proposedBy: actor.type === "human" ? `owner:${actor.id}` : employee.id,
      actionHash: hash,
      canonicalAction: canonicalAction(bound),
      expiresAt: new Date(repo.nowMs() + this.ttlMs).toISOString(),
      reason: req.reason || decision.reason,
    });
    repo.setEmployeeStatus(employee.id, "waiting_for_owner", { approvalId: approval.id, action: req.action });
    return approval;
  }

  /** Any verdict on any approval this broker handles. Approving an executable action runs it once, here. */
  async decide(repo: CompanyRepo, approvalId: string, verdict: "approve" | "reject", note: string | null, actor: Actor): Promise<Approval> {
    const current = pendingApproval(repo, approvalId, actor);
    if (verdict === "reject" || current.kind !== "external_action") return decide(repo, approvalId, verdict, note, actor);
    const receipt = this.approve(repo, approvalId, note, actor);
    if (!receipt) return repo.getApproval(approvalId)!;
    try {
      return await this.redeem(repo, receipt);
    } catch (err) {
      if (!(err instanceof ApprovalError)) throw err;
      return repo.setApprovalResolution(approvalId, `approved, not executed: ${err.message}`)!;
    }
  }

  /**
   * Approve an external action. Returns the receipt to redeem, or null when there is nothing to run (the decision is
   * then recorded as not executed). Throws, leaving the approval pending, if it was tampered with.
   */
  approve(repo: CompanyRepo, approvalId: string, note: string | null, actor: Actor): ExecutionReceipt | null {
    const current = pendingApproval(repo, approvalId, actor);
    if (current.kind !== "external_action") throw new ApprovalError("INVALID", `Approval ${approvalId} is not an external action`);
    if (isExpired(repo, current.expiresAt)) {
      this.expire(repo, current);
      throw new ApprovalError("EXPIRED", `Approval ${approvalId} expired at ${current.expiresAt}`);
    }
    if (!current.canonicalAction) return this.settle(repo, current, note, LEGACY_RESOLUTION);
    let bound: BoundAction;
    try {
      bound = verifiedAction(current, current.actionHash ?? "");
    } catch (err) {
      this.refused(repo, approvalId, err);
      throw err;
    }
    if (!bound.executor) return this.settle(repo, current, note, NO_EXECUTOR_RESOLUTION);

    const secret = randomBytes(32).toString("hex");
    const id = newId("rcp");
    repo.transaction(() => {
      if (!repo.decideApproval(approvalId, "approved", note, `approved, running ${bound.executor}`)) throw new ApprovalError("ALREADY_DECIDED", `Approval ${approvalId} was decided concurrently`);
      repo.insertReceipt({ id, approvalId, actionHash: current.actionHash!, secretHash: sha256Hex(secret), executor: bound.executor!, expiresAt: current.expiresAt ?? new Date(repo.nowMs()).toISOString() });
    });
    releaseWaitingEmployee(repo, current.proposedBy);
    return { id, approvalId, companyId: repo.companyId, actionHash: current.actionHash!, secret };
  }

  private settle(repo: CompanyRepo, current: Approval, note: string | null, resolution: string): null {
    if (!repo.decideApproval(current.id, "approved", note, resolution)) throw new ApprovalError("ALREADY_DECIDED", `Approval ${current.id} was decided concurrently`);
    repo.event("external_action.simulated", "approval", current.id, { action: current.payload.action, executed: false, resolution });
    releaseWaitingEmployee(repo, current.proposedBy);
    return null;
  }

  /** Verify a receipt, consume it atomically, and run its executor once. Every refusal is on the timeline. */
  async redeem(repo: CompanyRepo, receipt: ExecutionReceipt): Promise<Approval> {
    let claim: { row: { id: string }; approval: Approval; bound: BoundAction; executor: Executor };
    try {
      claim = repo.transaction(() => {
        const row = repo.getReceipt(receipt.id);
        if (!row || receipt.companyId !== repo.companyId || row.approvalId !== receipt.approvalId || !sameSecret(receipt.secret, row.secretHash)) throw new ApprovalError("RECEIPT_INVALID", "Execution receipt is not valid here");
        if (row.consumedAt) throw new ApprovalError("RECEIPT_CONSUMED", `Receipt for approval ${row.approvalId} was already used`);
        const approval = repo.getApproval(row.approvalId);
        if (!approval || approval.kind !== "external_action" || approval.status !== "approved") throw new ApprovalError("NOT_APPROVED", `Approval ${row.approvalId} is not approved`);
        if (isExpired(repo, row.expiresAt)) throw new ApprovalError("EXPIRED", `Receipt for approval ${row.approvalId} expired at ${row.expiresAt}`);
        if (receipt.actionHash !== row.actionHash) throw new ApprovalError("HASH_MISMATCH", `Receipt for approval ${row.approvalId} is for another action; refused`);
        const bound = verifiedAction(approval, row.actionHash);
        const executor = bound.executor === row.executor && EXECUTABLE_ACTIONS.includes(bound.action) ? this.executors.get(row.executor) : undefined;
        if (!executor) throw new ApprovalError("EXECUTOR_UNAVAILABLE", `No executor "${row.executor}" for ${bound.action} (is COVENANT_HQ_WEBHOOK_URL still set?)`);
        if (canonicalJson(bound.destination ?? null) !== canonicalJson(executor.destination ?? null)) throw new ApprovalError("DESTINATION_CHANGED", `The ${row.executor} destination changed after this was requested (was ${bound.destination?.host ?? "not recorded"}, now ${executor.destination?.host ?? "none"}); nothing was sent. Request it again to send it to the new destination.`);
        if (!repo.consumeReceipt(row.id)) throw new ApprovalError("RECEIPT_CONSUMED", `Receipt for approval ${row.approvalId} was already used`);
        return { row, approval, bound, executor };
      });
    } catch (err) {
      this.refused(repo, receipt.approvalId, err);
      throw err;
    }

    const { row, approval, bound, executor } = claim;
    let result: ExecutionResult | null = null;
    let failure = "";
    try {
      result = await executor.execute({ approvalId: approval.id, action: bound, canonical: approval.canonicalAction! });
    } catch (err) {
      failure = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    }
    return repo.transaction(() => {
      const base = { action: bound.action, executor: executor.name, approvalId: approval.id };
      if (!result) {
        repo.finishReceipt(row.id, "failed", { error: failure });
        repo.event("external_action.failed", "approval", approval.id, { ...base, executed: false, error: failure });
        return repo.setApprovalResolution(approval.id, `approved, ${executor.name} failed: ${failure}`)!;
      }
      repo.finishReceipt(row.id, "succeeded", { summary: result.summary, ...result.detail });
      repo.event("external_action.executed", "approval", approval.id, { ...base, executed: true, summary: result.summary });
      if (result.ownerTodo) {
        const { title, path } = result.ownerTodo;
        repo.createApproval({ kind: "decision", payload: { type: "outbox_ready", title, path, approvalId: approval.id, action: bound.action, target: bound.target }, proposedBy: "system:outbox", reason: "Approved draft: send it yourself, then mark it sent." });
      }
      return repo.setApprovalResolution(approval.id, `approved, ${result.summary}`)!;
    });
  }

  private refused(repo: CompanyRepo, approvalId: string, err: unknown): void {
    if (err instanceof ApprovalError) repo.event("external_action.refused", "approval", approvalId.slice(0, 64), { code: err.code, executed: false, reason: err.message.slice(0, 300) });
  }

  private expire(repo: CompanyRepo, a: Approval): void {
    if (!repo.decideApproval(a.id, "expired", null, EXPIRED_RESOLUTION)) return;
    repo.event("approval.expired", "approval", a.id, { action: a.payload.action });
    releaseWaitingEmployee(repo, a.proposedBy);
  }

  /** Clear overdue external actions from the inbox, so the owner never sees one that can no longer be approved. */
  expireStale(repo: CompanyRepo): void {
    for (const a of repo.listApprovals({ status: "pending", kind: "external_action" })) if (isExpired(repo, a.expiresAt)) this.expire(repo, a);
  }
}
