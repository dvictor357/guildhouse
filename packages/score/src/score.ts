// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Score memory store and service. Source imports are idempotent by SHA-256. Retrieval uses FTS candidates,
// a lexical relevance threshold, and supersession chains. The store enforces:
//   - company_id scoping on every query;
//   - a claim's quote must be found verbatim in its source, else the claim is rejected (not stored);
//   - decision approval goes through the owner inbox (approval kind `decision`), decided by the owner only;
//   - supersession history lives in its own append-only table (decision_supersessions);
//   - no conflict detection, source removal, sensitivity or context manifests (not in M2 scope).
import { decide, type Actor } from "@covenant-hq/approvals";
import {
  AddClaimSchema,
  AddSourceSchema,
  ProposeDecisionSchema,
  utf8Bytes,
  type AddClaim,
  type AddSource,
  type DecisionStatus,
  type Dissent,
  type Evidence,
  type ProposeDecision,
} from "@covenant-hq/core";
import { and, asc, desc, eq, inArray, newId, type Approval, type CompanyRepo, type Store, schema as s } from "@covenant-hq/db";
import { buildFtsQuery, coverage, locateVerbatim, queryTerms, RELEVANCE_THRESHOLD, sha256 } from "./text.js";

export type ScoreErrorCode = "NOT_FOUND" | "QUOTE_NOT_FOUND" | "INVALID_REFERENCE" | "HUMAN_REQUIRED" | "ILLEGAL_TRANSITION" | "SUPERSESSION_INVALID";

export class ScoreError extends Error {
  constructor(
    readonly code: ScoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ScoreError";
  }
}

export type SourceRow = typeof s.sources.$inferSelect;
export type ClaimRow = typeof s.claims.$inferSelect;
type DecisionRowRaw = typeof s.decisions.$inferSelect;
export type SupersessionRow = typeof s.decisionSupersessions.$inferSelect;
export type SummaryRow = typeof s.summaries.$inferSelect;

export interface Decision {
  id: string;
  companyId: string;
  title: string;
  topic: string | null;
  selectedOption: string;
  alternatives: string[];
  rationale: string;
  evidence: Evidence[];
  dissent: Dissent[];
  supersedesId: string | null;
  status: DecisionStatus;
  proposedBy: string;
  originRunId: string | null;
  approvalId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

const toDecision = (r: DecisionRowRaw): Decision => ({
  id: r.id,
  companyId: r.companyId,
  title: r.title,
  topic: r.topic,
  selectedOption: r.selectedOption,
  alternatives: JSON.parse(r.alternativesJson) as string[],
  rationale: r.rationale,
  evidence: JSON.parse(r.evidenceJson) as Evidence[],
  dissent: JSON.parse(r.dissentJson) as Dissent[],
  supersedesId: r.supersedesId,
  status: r.status as DecisionStatus,
  proposedBy: r.proposedBy,
  originRunId: r.originRunId,
  approvalId: r.approvalId,
  decidedBy: r.decidedBy,
  decidedAt: r.decidedAt,
  createdAt: r.createdAt,
});

export type ScoreKind = "source" | "claim" | "decision";

/** A retrieved record, hydrated for display or for a prompt. */
export interface ScoreItem {
  kind: ScoreKind;
  id: string;
  title: string;
  text: string;
  status: string;
  relevance: number;
  /** bm25 (lower is better); 0 when not from search. */
  score: number;
  /** Decisions: evidence resolved to claims/sources (with quotes). */
  evidence: Array<{ recordId: string; stance: string; title: string; quote: string | null; sourceId: string | null; digest: string | null }>;
  dissent: Dissent[];
  rationale: string | null;
  alternatives: string[];
  supersedesId: string | null;
  supersededById: string | null;
  createdAt: string;
}

const actorId = (a: Actor) => (a.type === "human" ? `owner:${a.id}` : a.id);
const normTopic = (t: string | null | undefined) => {
  const v = t?.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return v ? v : null;
};

/**
 * Company-scoped Score memory. Construct through `scoreFor(store, companyId)`, which fails for an
 * unknown company; every read and write below filters by that company id (PLAN §9).
 */
export class Score {
  constructor(
    private readonly store: Store,
    readonly repo: CompanyRepo,
  ) {}

  get companyId(): string {
    return this.repo.companyId;
  }
  private get orm() {
    return this.store.orm;
  }
  private now(): string {
    return this.store.nowIso();
  }
  private index(kind: ScoreKind, refId: string, title: string, body: string): void {
    this.store.db.sqlite.prepare("INSERT INTO score_fts (company_id, kind, ref_id, title, body) VALUES (?, ?, ?, ?, ?)").run(this.companyId, kind, refId, title, body);
  }

  // ---------------------------------------------------------------- sources

  /** Idempotent on content: identical text (same sha256) in the same company returns the existing source. */
  addSource(input: AddSource, actor: Actor): { source: SourceRow; created: boolean } {
    const v = AddSourceSchema.parse(input);
    const contentHash = sha256(v.content);
    return this.store.transaction(() => {
      const existing = this.orm
        .select()
        .from(s.sources)
        .where(and(eq(s.sources.companyId, this.companyId), eq(s.sources.contentHash, contentHash)))
        .get();
      if (existing) return { source: existing, created: false };
      const source: SourceRow = {
        id: newId("src"),
        companyId: this.companyId,
        kind: v.kind,
        title: v.title,
        uri: v.uri,
        content: v.content,
        contentHash,
        byteSize: utf8Bytes(v.content),
        addedBy: actorId(actor),
        createdAt: this.now(),
      };
      this.orm.insert(s.sources).values(source).run();
      this.index("source", source.id, source.title, source.content);
      this.repo.event("memory.source_added", "source", source.id, { title: source.title, sha256: contentHash, bytes: source.byteSize, kind: source.kind });
      return { source, created: true };
    });
  }

  getSource(id: string): SourceRow | undefined {
    return this.orm
      .select()
      .from(s.sources)
      .where(and(eq(s.sources.companyId, this.companyId), eq(s.sources.id, id)))
      .get();
  }
  listSources(): Array<Omit<SourceRow, "content">> {
    return this.orm
      .select({ id: s.sources.id, companyId: s.sources.companyId, kind: s.sources.kind, title: s.sources.title, uri: s.sources.uri, contentHash: s.sources.contentHash, byteSize: s.sources.byteSize, addedBy: s.sources.addedBy, createdAt: s.sources.createdAt })
      .from(s.sources)
      .where(eq(s.sources.companyId, this.companyId))
      .orderBy(desc(s.sources.createdAt), desc(s.sources.id))
      .all();
  }

  // ---------------------------------------------------------------- claims

  /** A claim must quote its source verbatim; otherwise it is rejected (event logged, nothing stored). */
  addClaim(input: AddClaim, actor: Actor, origin: { runId?: string | null } = {}): ClaimRow {
    const v = AddClaimSchema.parse(input);
    const source = this.getSource(v.sourceId);
    if (!source) throw new ScoreError("INVALID_REFERENCE", `Source ${v.sourceId} does not exist in this company`);
    const quoteStart = locateVerbatim(source.content, v.quote);
    if (quoteStart === null) {
      this.repo.event("memory.claim_rejected", "source", source.id, { reason: "quote not found verbatim in source", proposedBy: actorId(actor), quoteChars: v.quote.length });
      throw new ScoreError("QUOTE_NOT_FOUND", `Claim rejected: the quote is not found verbatim in source ${source.id} ("${source.title}")`);
    }
    return this.store.transaction(() => {
      const claim: ClaimRow = {
        id: newId("clm"),
        companyId: this.companyId,
        text: v.text,
        sourceId: source.id,
        quote: v.quote,
        quoteStart,
        status: "verified",
        proposedBy: actorId(actor),
        originRunId: origin.runId ?? null,
        createdAt: this.now(),
      };
      this.orm.insert(s.claims).values(claim).run();
      this.index("claim", claim.id, claim.text, claim.quote);
      this.repo.event("memory.claim_added", "claim", claim.id, { sourceId: source.id, proposedBy: claim.proposedBy });
      return claim;
    });
  }

  getClaim(id: string): ClaimRow | undefined {
    return this.orm
      .select()
      .from(s.claims)
      .where(and(eq(s.claims.companyId, this.companyId), eq(s.claims.id, id)))
      .get();
  }
  listClaims(): ClaimRow[] {
    return this.orm.select().from(s.claims).where(eq(s.claims.companyId, this.companyId)).orderBy(desc(s.claims.createdAt), desc(s.claims.id)).all();
  }

  // ---------------------------------------------------------------- decisions

  /**
   * Anyone (owner or employee) may propose; the proposal lands in the owner inbox as approval kind
   * `decision`. Evidence must exist in this company; a supersession target must be approved.
   */
  proposeDecision(input: ProposeDecision, actor: Actor, origin: { runId?: string | null } = {}): { decision: Decision; approval: Approval } {
    const v = ProposeDecisionSchema.parse(input);
    return this.store.transaction(() => {
      let supersedes: Decision | undefined;
      if (v.supersedesId) {
        supersedes = this.getDecision(v.supersedesId);
        if (!supersedes) throw new ScoreError("INVALID_REFERENCE", `Decision ${v.supersedesId} does not exist in this company`);
        if (supersedes.status !== "approved") throw new ScoreError("SUPERSESSION_INVALID", `Only an approved decision can be superseded (${supersedes.id} is ${supersedes.status})`);
      }
      for (const e of v.evidence) {
        const ok = e.recordId.startsWith("clm_") ? this.getClaim(e.recordId) : this.getSource(e.recordId);
        if (!ok) throw new ScoreError("INVALID_REFERENCE", `Evidence ${e.recordId} does not exist in this company`);
      }
      const at = this.now();
      const id = newId("dec");
      const row: DecisionRowRaw = {
        id,
        companyId: this.companyId,
        title: v.title,
        topic: normTopic(v.topic),
        selectedOption: v.selectedOption,
        alternativesJson: JSON.stringify(v.alternatives),
        rationale: v.rationale,
        evidenceJson: JSON.stringify(v.evidence),
        dissentJson: JSON.stringify(v.dissent),
        supersedesId: v.supersedesId,
        status: "proposed",
        proposedBy: actorId(actor),
        originRunId: origin.runId ?? null,
        approvalId: null,
        decidedBy: null,
        decidedAt: null,
        createdAt: at,
      };
      this.orm.insert(s.decisions).values(row).run();
      const approval = this.repo.createApproval({
        kind: "decision",
        payload: {
          type: "score_decision",
          decisionId: id,
          title: `Decision: ${v.title}`,
          selectedOption: v.selectedOption,
          alternatives: v.alternatives,
          rationale: v.rationale,
          evidenceCount: v.evidence.length,
          dissent: v.dissent,
          supersedesId: v.supersedesId,
          supersedesTitle: supersedes?.title ?? null,
        },
        proposedBy: actorId(actor),
        reason: v.supersedesId ? `supersedes "${supersedes?.title}"` : null,
      });
      this.orm
        .update(s.decisions)
        .set({ approvalId: approval.id })
        .where(and(eq(s.decisions.companyId, this.companyId), eq(s.decisions.id, id)))
        .run();
      this.index("decision", id, `${v.title} ${row.topic ?? ""}`, [v.selectedOption, v.rationale, ...v.alternatives, ...v.dissent.map((d) => d.note)].join("\n"));
      this.repo.event("memory.decision_proposed", "decision", id, { title: v.title, approvalId: approval.id, supersedesId: v.supersedesId, proposedBy: row.proposedBy });
      return { decision: { ...toDecision(row), approvalId: approval.id }, approval };
    });
  }

  /**
   * Owner decision on a proposal (via the inbox). Only a human may decide. Approving a superseding
   * decision marks its predecessor superseded and records the supersession, in one transaction.
   */
  decideDecision(decisionId: string, verdict: "approve" | "reject", note: string | null, actor: Actor): Decision {
    if (actor.type !== "human") throw new ScoreError("HUMAN_REQUIRED", `Only the owner can decide decisions (actor type: ${actor.type})`);
    return this.store.transaction(() => {
      const current = this.getDecision(decisionId);
      if (!current) throw new ScoreError("NOT_FOUND", `Decision ${decisionId} not found in this company`);
      if (current.status !== "proposed") throw new ScoreError("ILLEGAL_TRANSITION", `Decision is ${current.status}, not proposed`);
      if (current.approvalId) decide(this.repo, current.approvalId, verdict, note, actor);
      const at = this.now();
      const status: DecisionStatus = verdict === "approve" ? "approved" : "rejected";
      if (status === "approved" && current.supersedesId) {
        const old = this.orm
          .update(s.decisions)
          .set({ status: "superseded" })
          .where(and(eq(s.decisions.companyId, this.companyId), eq(s.decisions.id, current.supersedesId), eq(s.decisions.status, "approved")))
          .run();
        if (old.changes !== 1) throw new ScoreError("SUPERSESSION_INVALID", `Decision ${current.supersedesId} is no longer approved; it cannot be superseded`);
        this.orm
          .insert(s.decisionSupersessions)
          .values({ id: newId("sup"), companyId: this.companyId, oldDecisionId: current.supersedesId, newDecisionId: current.id, approvedBy: actorId(actor), createdAt: at })
          .run();
        this.repo.event("memory.decision_superseded", "decision", current.supersedesId, { supersededBy: current.id });
      }
      this.orm
        .update(s.decisions)
        .set({ status, decidedBy: actorId(actor), decidedAt: at })
        .where(and(eq(s.decisions.companyId, this.companyId), eq(s.decisions.id, current.id), eq(s.decisions.status, "proposed")))
        .run();
      this.repo.event("memory.decision_decided", "decision", current.id, { status, note });
      return { ...current, status, decidedBy: actorId(actor), decidedAt: at };
    });
  }

  getDecision(id: string): Decision | undefined {
    const r = this.orm
      .select()
      .from(s.decisions)
      .where(and(eq(s.decisions.companyId, this.companyId), eq(s.decisions.id, id)))
      .get();
    return r ? toDecision(r) : undefined;
  }
  listDecisions(filter: { status?: DecisionStatus } = {}): Decision[] {
    const conds = [eq(s.decisions.companyId, this.companyId)];
    if (filter.status) conds.push(eq(s.decisions.status, filter.status));
    return this.orm
      .select()
      .from(s.decisions)
      .where(and(...conds))
      .orderBy(desc(s.decisions.createdAt), desc(s.decisions.id))
      .all()
      .map(toDecision);
  }
  supersessions(): SupersessionRow[] {
    return this.orm.select().from(s.decisionSupersessions).where(eq(s.decisionSupersessions.companyId, this.companyId)).orderBy(asc(s.decisionSupersessions.createdAt)).all();
  }

  // ---------------------------------------------------------------- summaries (compaction)

  latestSummary(employeeId: string): SummaryRow | undefined {
    return this.orm
      .select()
      .from(s.summaries)
      .where(and(eq(s.summaries.companyId, this.companyId), eq(s.summaries.employeeId, employeeId)))
      .orderBy(desc(s.summaries.version))
      .get();
  }
  listSummaries(employeeId: string): SummaryRow[] {
    return this.orm
      .select()
      .from(s.summaries)
      .where(and(eq(s.summaries.companyId, this.companyId), eq(s.summaries.employeeId, employeeId)))
      .orderBy(desc(s.summaries.version))
      .all();
  }
  addSummary(input: { employeeId: string; content: string; runCount: number; tokensCovered: number; lastRunId: string | null; lastRunStartedAt: string | null }): SummaryRow {
    if (!this.repo.getEmployee(input.employeeId)) throw new ScoreError("INVALID_REFERENCE", `Employee ${input.employeeId} not in this company`);
    return this.store.transaction(() => {
      const version = (this.latestSummary(input.employeeId)?.version ?? 0) + 1;
      const row: SummaryRow = { id: newId("sum"), companyId: this.companyId, version, createdAt: this.now(), ...input };
      this.orm.insert(s.summaries).values(row).run();
      this.repo.event("summary.created", "employee", input.employeeId, { version, runCount: input.runCount, tokensCovered: input.tokensCovered, chars: input.content.length });
      return row;
    });
  }

  // ---------------------------------------------------------------- retrieval

  /** Hydrate refs into ScoreItems (this company only). */
  describe(refs: ReadonlyArray<{ kind: ScoreKind; id: string; relevance?: number; score?: number }>): ScoreItem[] {
    const sup = this.supersessions();
    const successor = new Map(sup.map((r) => [r.oldDecisionId, r.newDecisionId]));
    const out: ScoreItem[] = [];
    for (const ref of refs) {
      const base = { relevance: ref.relevance ?? 0, score: ref.score ?? 0 };
      if (ref.kind === "decision") {
        const d = this.getDecision(ref.id);
        if (!d) continue;
        out.push({
          kind: "decision",
          id: d.id,
          title: d.title,
          text: d.selectedOption,
          status: d.status,
          ...base,
          evidence: d.evidence.map((e) => this.resolveEvidence(e)),
          dissent: d.dissent,
          rationale: d.rationale,
          alternatives: d.alternatives,
          supersedesId: d.supersedesId,
          supersededById: successor.get(d.id) ?? null,
          createdAt: d.createdAt,
        });
      } else if (ref.kind === "claim") {
        const c = this.getClaim(ref.id);
        if (!c) continue;
        const src = this.getSource(c.sourceId);
        out.push({
          kind: "claim",
          id: c.id,
          title: c.text,
          text: c.text,
          status: c.status,
          ...base,
          evidence: [{ recordId: c.sourceId, stance: "for", title: src?.title ?? "?", quote: c.quote, sourceId: c.sourceId, digest: src?.contentHash ?? null }],
          dissent: [],
          rationale: null,
          alternatives: [],
          supersedesId: null,
          supersededById: null,
          createdAt: c.createdAt,
        });
      } else {
        const src = this.getSource(ref.id);
        if (!src) continue;
        out.push({ kind: "source", id: src.id, title: src.title, text: src.content.replace(/\s+/g, " ").slice(0, 280), status: "captured", ...base, evidence: [], dissent: [], rationale: null, alternatives: [], supersedesId: null, supersededById: null, createdAt: src.createdAt });
      }
    }
    return out;
  }

  private resolveEvidence(e: Evidence): ScoreItem["evidence"][number] {
    if (e.recordId.startsWith("clm_")) {
      const c = this.getClaim(e.recordId);
      const src = c ? this.getSource(c.sourceId) : undefined;
      return { recordId: e.recordId, stance: e.stance, title: c?.text ?? "?", quote: c?.quote ?? null, sourceId: c?.sourceId ?? null, digest: src?.contentHash ?? null };
    }
    const src = this.getSource(e.recordId);
    return { recordId: e.recordId, stance: e.stance, title: src?.title ?? "?", quote: null, sourceId: src?.id ?? null, digest: src?.contentHash ?? null };
  }

  /**
   * Retrieval v0: company-filtered FTS5 candidates, lexical relevance threshold, then supersession
   * chains followed both ways so a superseded decision always arrives with its replacement.
   */
  search(question: string, limit = 10): ScoreItem[] {
    const terms = queryTerms(question, this.repo.company().name);
    const query = buildFtsQuery(question);
    if (terms.length === 0 || !query) return [];
    const hits = this.store.db.sqlite
      .prepare(`SELECT kind, ref_id AS refId, bm25(score_fts, 0, 0, 0, 2.0, 1.0) AS score FROM score_fts WHERE score_fts MATCH ? AND company_id = ? ORDER BY score LIMIT ?`)
      .all(query, this.companyId, limit * 4) as Array<{ kind: ScoreKind; refId: string; score: number }>;
    const best = new Map<string, { kind: ScoreKind; id: string; score: number }>();
    for (const h of hits) if (!best.has(h.refId)) best.set(h.refId, { kind: h.kind, id: h.refId, score: h.score });
    const relevant = this.describe([...best.values()])
      .map((i) => ({ ...i, relevance: coverage(terms, [i.title, i.text, i.rationale ?? "", ...i.alternatives, ...i.evidence.map((e) => e.quote ?? "")].join(" ")) }))
      .filter((i) => i.relevance >= RELEVANCE_THRESHOLD);
    const have = new Set(relevant.map((i) => i.id));
    const extra: Array<{ kind: ScoreKind; id: string; relevance: number; score: number }> = [];
    let frontier = relevant.filter((i) => i.kind === "decision");
    for (let depth = 0; depth < 10 && frontier.length > 0; depth++) {
      const next: typeof extra = [];
      for (const d of frontier)
        for (const id of [d.supersededById, d.supersedesId])
          if (id && !have.has(id)) {
            have.add(id);
            next.push({ kind: "decision", id, relevance: d.relevance, score: d.score });
          }
      extra.push(...next);
      frontier = this.describe(next);
    }
    return [...relevant, ...this.describe(extra)].sort((a, b) => b.relevance - a.relevance || a.score - b.score).slice(0, limit);
  }

  /** "Why did we decide X?": decisions only (any status but rejected), current first, with history. */
  why(question: string): ScoreItem[] {
    const rank = (st: string) => (st === "approved" ? 0 : st === "proposed" ? 1 : 2);
    return this.search(question, 20)
      .filter((i) => i.kind === "decision" && i.status !== "rejected")
      .sort((a, b) => rank(a.status) - rank(b.status) || b.relevance - a.relevance);
  }

  /** Top-k items fit for a prompt: approved decisions and verified claims only. */
  topK(question: string, k: number): ScoreItem[] {
    return this.search(question, k * 3)
      .filter((i) => (i.kind === "decision" && i.status === "approved") || (i.kind === "claim" && i.status === "verified"))
      .slice(0, k);
  }

  /** Decisions with given ids (this company only). */
  decisionsByIds(ids: readonly string[]): Decision[] {
    if (ids.length === 0) return [];
    return this.orm
      .select()
      .from(s.decisions)
      .where(and(eq(s.decisions.companyId, this.companyId), inArray(s.decisions.id, [...ids])))
      .all()
      .map(toDecision);
  }
}

/** Company-scoped Score handle. Throws NotFoundError for an unknown company. */
export function scoreFor(store: Store, companyId: string): Score {
  return new Score(store, store.forCompany(companyId));
}

/** Plain-text rendering of a Score item for a prompt. Fenced by the prompt builder as untrusted data. */
export function renderItemForPrompt(item: ScoreItem, maxChars = 400): string {
  let text: string;
  if (item.kind === "decision") {
    const dissent = item.dissent.length ? ` Dissent: ${item.dissent.map((d) => `${d.by}: ${d.note}`).join(" | ")}.` : "";
    text = `[${item.id}] DECISION ${item.status.toUpperCase()}: ${item.title} — selected: ${item.text}. Rationale: ${item.rationale ?? ""}.${dissent}`;
  } else if (item.kind === "claim") {
    const ev = item.evidence[0];
    text = `[${item.id}] CLAIM (verified quote from [${ev?.sourceId ?? "?"}]): ${item.text} — "${ev?.quote ?? ""}"`;
  } else text = `[${item.id}] SOURCE "${item.title}": ${item.text}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}
