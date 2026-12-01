// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Employee memory proposals. Model output is untrusted: blocks are parsed, schema-validated, capped,
// and applied with the employee as the (non-human) actor — so a decision can only ever be *proposed*.
import { MAX_MEMORY_PROPOSALS_PER_RUN, MemoryProposalSchema, type MemoryProposal } from "@covenant-hq/core";
import { ScoreError, type Score } from "./score.js";

const FENCE = /```covenant-memory\s*\n([\s\S]*?)```/g;

/** Extract and validate ```covenant-memory JSON blocks. Invalid blocks are reported, never applied. */
export function parseMemoryProposals(output: string): { proposals: MemoryProposal[]; invalid: string[] } {
  const proposals: MemoryProposal[] = [];
  const invalid: string[] = [];
  for (const m of output.matchAll(FENCE)) {
    let json: unknown;
    try {
      json = JSON.parse(m[1] ?? "");
    } catch {
      invalid.push("block is not valid JSON");
      continue;
    }
    for (const item of Array.isArray(json) ? json : [json]) {
      const r = MemoryProposalSchema.safeParse(item);
      if (!r.success) invalid.push(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      else if (proposals.length >= MAX_MEMORY_PROPOSALS_PER_RUN) invalid.push(`more than ${MAX_MEMORY_PROPOSALS_PER_RUN} proposals in one run`);
      else proposals.push(r.data);
    }
  }
  return { proposals, invalid };
}

export interface AppliedProposals {
  claims: string[];
  decisions: string[];
  rejected: Array<{ type: string; reason: string }>;
}

/** Apply proposals as the employee (agent actor). Decisions go to the owner inbox; nothing is approved here. */
export function applyMemoryProposals(score: Score, employeeId: string, proposals: readonly MemoryProposal[], runId: string | null): AppliedProposals {
  const out: AppliedProposals = { claims: [], decisions: [], rejected: [] };
  const actor = { type: "agent" as const, id: employeeId };
  for (const p of proposals.slice(0, MAX_MEMORY_PROPOSALS_PER_RUN)) {
    try {
      if (p.type === "claim") out.claims.push(score.addClaim(p.claim, actor, { runId }).id);
      else out.decisions.push(score.proposeDecision(p.decision, actor, { runId }).decision.id);
    } catch (err) {
      if (!(err instanceof ScoreError)) throw err;
      out.rejected.push({ type: p.type, reason: err.message });
    }
  }
  return out;
}
