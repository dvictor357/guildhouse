// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Score memory schemas (PLAN §13). The scope is one company, with no conflicts, removal or manifests.
// A claim must quote its source verbatim. Model output and imported text are untrusted: every schema here sits on
// a trust boundary, and nothing an employee submits can produce an approved decision.
import { z } from "zod";

export const SCORE_SOURCE_KINDS = ["file", "owner_statement", "run_output", "web_url"] as const;
export type ScoreSourceKind = (typeof SCORE_SOURCE_KINDS)[number];

/** One source cannot exhaust memory or the FTS index. */
export const MAX_SOURCE_BYTES = 1_000_000;
export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

export const AddSourceSchema = z
  .object({
    kind: z.enum(SCORE_SOURCE_KINDS).default("file"),
    title: z.string().trim().min(1).max(200),
    /** File name or URL as given. A URL is a label: Covenant HQ never fetches it. */
    uri: z.string().trim().max(2000).nullable().default(null),
    /** Exact captured text; its sha256 is the source's identity. */
    content: z
      .string()
      .min(1)
      .refine((s) => utf8Bytes(s) <= MAX_SOURCE_BYTES, `Content exceeds ${MAX_SOURCE_BYTES} bytes`),
  })
  .strict();
export type AddSource = z.infer<typeof AddSourceSchema>;

export const CLAIM_STATUSES = ["verified", "retracted"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const AddClaimSchema = z
  .object({
    text: z.string().trim().min(1).max(2000),
    sourceId: z.string().min(1).max(64),
    /** Must appear verbatim in the source's captured content, or the claim is rejected. */
    quote: z.string().min(1).max(2000),
  })
  .strict();
export type AddClaim = z.infer<typeof AddClaimSchema>;

export const DECISION_STATUSES = ["proposed", "approved", "rejected", "superseded"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

const DECISION_TRANSITIONS: Record<DecisionStatus, readonly DecisionStatus[]> = {
  proposed: ["approved", "rejected"],
  approved: ["superseded"],
  rejected: [],
  superseded: [],
};
export function canTransitionDecision(from: DecisionStatus, to: DecisionStatus): boolean {
  return DECISION_TRANSITIONS[from].includes(to);
}

export const EvidenceSchema = z
  .object({
    /** A claim (`clm_…`) or source (`src_…`) in the same company. */
    recordId: z.string().regex(/^(clm|src)_[A-Za-z0-9]+$/, "Evidence must be a claim or source id"),
    stance: z.enum(["for", "against", "context"]).default("for"),
  })
  .strict();
export type Evidence = z.infer<typeof EvidenceSchema>;

export const DissentSchema = z
  .object({
    by: z.string().trim().min(1).max(80),
    note: z.string().trim().min(1).max(2000),
  })
  .strict();
export type Dissent = z.infer<typeof DissentSchema>;

/** Shared by owner proposals (API) and employee proposals (adapter output, untrusted). */
export const ProposeDecisionSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    topic: z.string().trim().max(120).nullable().default(null),
    selectedOption: z.string().trim().min(1).max(500),
    alternatives: z.array(z.string().trim().min(1).max(500)).max(10).default([]),
    rationale: z.string().trim().min(1).max(4000),
    evidence: z.array(EvidenceSchema).max(20).default([]),
    dissent: z.array(DissentSchema).max(10).default([]),
    /** Propose replacing this approved decision. History is kept; nothing is rewritten. */
    supersedesId: z
      .string()
      .regex(/^dec_[A-Za-z0-9]+$/)
      .nullable()
      .default(null),
  })
  .strict();
export type ProposeDecision = z.infer<typeof ProposeDecisionSchema>;

/**
 * What an employee may put in its output to propose memory (fenced ```covenant-memory JSON). Parsed
 * and validated by the host; at most 3 per run. Decisions still need the owner's approval in the inbox.
 */
export const MemoryProposalSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("claim"), claim: AddClaimSchema }).strict(),
  z.object({ type: z.literal("decision"), decision: ProposeDecisionSchema }).strict(),
]);
export type MemoryProposal = z.infer<typeof MemoryProposalSchema>;
export const MAX_MEMORY_PROPOSALS_PER_RUN = 3;

export const MemorySearchSchema = z.object({ q: z.string().trim().min(1).max(500) }).strict();
