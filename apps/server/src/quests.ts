// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Quest review. A quest in `human` review waits for the owner's verdict on one run. The verdict is about the work only:
// accepting creates no approval and no receipt, and rejecting leaves external approvals pending, flagged for the owner.
import { ApprovalError, decide, releaseWaitingEmployee, type Actor } from "@covenant-hq/approvals";
import type { Approval, CompanyRepo, Task } from "@covenant-hq/db";
import { fenceSharedInput, SHARED_INPUTS_HEADING } from "@covenant-hq/router";
import type { Dissent } from "@covenant-hq/core";
import type { Score } from "@covenant-hq/score";
import { readEvidence } from "./evidence.js";
import { displayLabel, type StructuredCheck } from "./structured.js";

export const REVIEW_PREVIEW_CHARS = 2000;

const isQuestReview = (a: Approval, taskId?: string): boolean => a.kind === "decision" && a.payload.type === "quest_review" && (taskId === undefined || a.payload.taskId === taskId);

export const pendingReviews = (repo: CompanyRepo, taskId: string): Approval[] => repo.listApprovals({ status: "pending", kind: "decision" }).filter((a) => isQuestReview(a, taskId));

/** A card that can no longer be decided leaves the inbox, and its hero stops waiting on it. */
export function retireReview(repo: CompanyRepo, approval: Approval, reason: string): void {
  repo.decideApproval(approval.id, "superseded", reason, "superseded");
  releaseWaitingEmployee(repo, approval.proposedBy);
}

/** Pending review cards whose quest has left `review`, so no verdict on them could ever land. */
export const strandedReviews = (repo: CompanyRepo): Approval[] =>
  repo.listApprovals({ status: "pending", kind: "decision" }).filter((a) => isQuestReview(a) && repo.getTask(String(a.payload.taskId))?.state !== "review");

/** One strip of a quest's image, sent in place of the whole image (M3e tiled extraction). */
export interface StripView {
  index: number;
  of: number;
  bytes: number;
  sha256: string;
}

/**
 * The task text a hero sees: the spec plus the contract. Shared inputs are fenced as untrusted data; a private input is
 * left out, label included. With `strip`, the image is named as that strip of it, with the strip's own size and hash.
 */
export function questBrief(repo: CompanyRepo, task: Task, strip?: StripView): string {
  const shared = repo.listInputs(task.id).filter((i) => i.scope === "shared");
  const text = shared.filter((i) => i.kind === "text");
  // An image's bytes travel beside this text (local transport only); here it is only named, so the hero can refer to it.
  const images = shared
    .filter((i) => i.kind === "image")
    .map((i) => (strip ? fenceSharedInput(`${i.label} (strip ${strip.index} of ${strip.of})`, `Image attached to this message (${i.mediaType}, ${strip.bytes} bytes, sha256 ${strip.sha256}).`) : fenceSharedInput(i.label, `Image attached to this message (${i.mediaType}, ${i.bytes} bytes, sha256 ${i.sha256}).`)));
  const last = repo.listReviews(task.id).at(-1);
  return [
    task.spec,
    task.acceptanceCriteria && `Acceptance criteria:\n${task.acceptanceCriteria}`,
    shared.length > 0 && `${SHARED_INPUTS_HEADING}:\n${[...text.map((i) => fenceSharedInput(i.label, i.content ?? "")), ...images].join("\n")}`,
    last?.verdict === "rejected" && `The owner rejected your last attempt: ${last.reason}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The owner's verdict on a review card. Accept: `review` to `done`. Reject: back to `queued` with a required reason and a
 * fresh retry budget; artifacts stay, and pending external approvals stay pending with a flag. Only a human can decide.
 * Work can only be accepted on evidence that still matches its hash. Rejecting never needs it.
 */
export function decideQuestReview(repo: CompanyRepo, dataDir: string, approvalId: string, verdict: "approve" | "reject", reason: string | null, actor: Actor, score?: Score): Approval {
  const a = repo.getApproval(approvalId);
  if (!a || !isQuestReview(a)) throw new ApprovalError("NOT_FOUND", `Quest review ${approvalId} not found in this company`);
  const why = reason?.trim() || null;
  if (verdict === "reject" && !why) throw new ApprovalError("INVALID", "Rejecting a quest needs a reason: the hero reworks it from that");
  const taskId = String(a.payload.taskId);
  const runId = String(a.payload.runId);
  const task = repo.getTask(taskId);
  if (a.status === "pending" && task?.state !== "review") throw new ApprovalError("ALREADY_DECIDED", `Quest ${taskId} is ${task?.state ?? "gone"}, not in review`);
  if (a.status === "pending" && verdict === "approve") {
    const bad = repo.listArtifacts(taskId, runId).filter((f) => readEvidence(dataDir, repo.companyId, f.sha256) === null);
    if (bad.length) throw new ApprovalError("EVIDENCE_INVALID", `Evidence for ${bad.map((f) => f.path).join(", ")} is missing or no longer matches its hash, so this run cannot be accepted. Reject it or cancel the quest.`);
  }

  return repo.transaction(() => {
    const decided = decide(repo, approvalId, verdict, why, actor);
    const moved =
      verdict === "approve"
        ? repo.transitionTask(taskId, ["review"], "done", { stateReason: why ? `accepted by owner: ${why}` : "accepted by owner" })
        : repo.transitionTask(taskId, ["review"], "queued", { stateReason: `rework requested: ${why}`, notBefore: null, attemptsDelta: -task!.attempts });
    if (!moved) throw new ApprovalError("ALREADY_DECIDED", `Quest ${taskId} is no longer in review`);
    const review = repo.recordReview({ taskId, runId, approvalId, verdict: verdict === "approve" ? "accepted" : "rejected", reason: why, reviewer: `${actor.type}:${actor.id}` });
    // An accepted form is recorded as an owner decision in Score memory, so "why did we accept it?" has an answer.
    const decisionId = verdict === "approve" && score ? recordAcceptedForm(score, repo, dataDir, a, moved, why, actor) : null;
    repo.event("quest.reviewed", "task", taskId, { verdict: review.verdict, reason: why, runId, title: moved.title, ...(decisionId ? { decisionId } : {}) });
    if (verdict === "reject") {
      for (const p of repo.pendingApprovalsForTask(taskId)) repo.updateApprovalPayload(p.id, { ...p.payload, questArtifactRejected: { taskId, title: moved.title, runId, reason: why } });
    }
    return decided;
  });
}

const DISSENT_MAX = 10;
const NOTE_CHARS = 400;
const cut = (s: string, n = NOTE_CHARS): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const shown = (r: { value: string; empty: boolean } | null): string => (r === null ? "(no reading)" : r.empty || !r.value.trim() ? "(blank)" : JSON.stringify(r.value));

/**
 * M4: when the owner accepts a quest whose structured output the host wrote, the acceptance becomes an approved Score
 * decision. Its evidence is the output file as a Score source, whose sha256 is the reviewed artifact's hash; the flags the
 * owner accepted over (field count, verify flags, strip conflicts) are its dissent. Proposed and approved in the review's
 * transaction by the same human: there is no second card. Returns the decision id, or null when there is nothing to record.
 */
function recordAcceptedForm(score: Score, repo: CompanyRepo, dataDir: string, card: Approval, task: Task, why: string | null, actor: Actor): string | null {
  const check = card.payload.structuredOutput as StructuredCheck | undefined;
  if (!check?.valid || !check.written) return null;
  const runId = String(card.payload.runId);
  const file = repo.listArtifacts(task.id, runId).find((f) => f.root === "workspace" && f.path === check.path);
  const content = file ? readEvidence(dataDir, repo.companyId, file.sha256) : null;
  if (!file || content === null) return null;
  const { source } = score.addSource({ kind: "run_output", title: cut(`${check.path} from quest "${task.title}"`, 200), uri: check.path, content }, actor);
  if (source.contentHash !== file.sha256) throw new ApprovalError("EVIDENCE_INVALID", `Evidence for ${check.path} does not hash to the reviewed ${file.sha256}`);

  const images = (card.payload.imageInputs as Array<{ label: string; sha256: string }> | undefined) ?? [];
  const named = images.map((i) => i.label).join(", ");
  const count = check.fields;
  const blanks = check.fieldList?.filter((f) => f.empty || !f.value.trim()).length ?? null;
  const flags: Dissent[] = [];
  if (count?.possiblyIncomplete) flags.push({ by: "field count", note: `possibly incomplete: ${count.listed} of ${count.expected} expected fields listed` });
  if (count?.possiblyExtra) flags.push({ by: "field count", note: `possibly extra fields: ${count.listed} listed, ${count.expected} expected` });
  if (check.verify?.skipped) flags.push({ by: "verify pass", note: cut(`not run: ${check.verify.skipped}; every value unchecked`) });
  else for (const f of check.verify?.flagged ?? []) flags.push({ by: "verify pass", note: cut(`${f.labelDisplay || displayLabel(f.label)}: written ${shown(f.pass1)}, pass 2 ${f.pass2 && "written" in f.pass2 ? `says something written: ${f.pass2.written}` : shown(f.pass2)} (${f.reason ?? "flagged"})`) });
  for (const c of check.conflicts ?? []) flags.push({ by: "strip merge", note: cut(`${c.label}: strip ${c.a.strip} read ${shown(c.a)}, strip ${c.b.strip} read ${shown(c.b)}; kept strip ${c.kept} (${c.rule})`) });
  const dissent = flags.length > DISSENT_MAX ? [...flags.slice(0, DISSENT_MAX - 1), { by: "host", note: `${flags.length - DISSENT_MAX + 1} more flags: see the quest's verify and tiles artifacts` }] : flags;

  const rationale = [
    `The owner accepted quest "${task.title}" after review${why ? `: ${why}` : "."}`,
    `Output ${check.path}, sha256 ${file.sha256}${named ? `, read from ${images.map((i) => `${i.label} (sha256 ${i.sha256})`).join(", ")}` : ""}.`,
    count ? `${count.listed} fields listed${count.expected !== null ? ` (${count.expected} expected)` : ""}${blanks !== null ? `, ${blanks} blank` : ""}.` : "",
    check.verify ? (check.verify.skipped ? `Verify pass not run: ${check.verify.skipped}.` : `Verify pass: ${check.verify.checked} fields checked, ${check.verify.flaggedTotal} flagged.`) : "",
    check.conflicts?.length ? `${check.conflicts.length} field(s) read differently in two strips.` : "",
    flags.length ? `Accepted over ${flags.length} flag(s), listed as dissent.` : "No flags.",
  ].filter(Boolean).join(" ");
  const { decision } = score.proposeDecision(
    {
      title: cut(`Accept form ${named || check.path}: ${task.title}`, 200),
      topic: "form review",
      selectedOption: cut(`Accept ${check.path} as written (sha256 ${file.sha256})`, 500),
      alternatives: ["Reject it and ask the hero to rework the form"],
      rationale: cut(rationale, 4000),
      evidence: [{ recordId: source.id, stance: "for" }],
      dissent,
      supersedesId: null,
    },
    actor,
    { runId },
  );
  score.decideDecision(decision.id, "approve", why, actor);
  return decision.id;
}
