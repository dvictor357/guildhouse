// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { describe, expect, it } from "vitest";
import { CreateEmployeeSchema } from "@covenant-hq/core";
import { memoryStore, NotFoundError, type Store } from "@covenant-hq/db";
import { applyMemoryProposals, parseMemoryProposals } from "./proposals.js";
import { ScoreError, scoreFor } from "./score.js";
import { locateVerbatim, sha256 } from "./text.js";

const OWNER = { type: "human" as const, id: "owner" };
const AGENT = { type: "agent" as const, id: "emp_x" };
const company = (store: Store, slug: string) => store.createCompany({ slug, name: `Co ${slug}`, mission: "", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000 } });
const BRIEF = "Kopi Senja brief.\nAudience: office workers in Denpasar aged 22-35.\nBudget split: Meta 60%, Google 40%.";

function setup() {
  const store = memoryStore();
  const c = company(store, "lumen");
  const score = scoreFor(store, c.id);
  const src = score.addSource({ kind: "file", title: "brief.md", uri: null, content: BRIEF }, OWNER).source;
  return { store, c, score, src };
}

describe("sources", () => {
  it("are identified by sha256 and idempotent on content", () => {
    const { score, src } = setup();
    expect(src.contentHash).toBe(sha256(BRIEF));
    expect(score.addSource({ kind: "file", title: "copy", uri: null, content: BRIEF }, OWNER)).toMatchObject({ created: false, source: { id: src.id } });
  });
  it("are immutable: UPDATE and DELETE are rejected by the database", () => {
    const { store, src } = setup();
    expect(() => store.db.sqlite.prepare("UPDATE sources SET content = 'tampered' WHERE id = ?").run(src.id)).toThrow(/immutable/);
    expect(() => store.db.sqlite.prepare("DELETE FROM sources WHERE id = ?").run(src.id)).toThrow(/immutable/);
    expect(sha256(scoreFor(store, src.companyId).getSource(src.id)!.content)).toBe(src.contentHash);
  });
});

describe("claims", () => {
  it("are stored only when the quote appears verbatim in the source", () => {
    const { score, src, store, c } = setup();
    const ok = score.addClaim({ text: "Meta gets most of the budget", sourceId: src.id, quote: "Budget split: Meta 60%, Google 40%." }, AGENT);
    expect(ok.quoteStart).toBe(BRIEF.indexOf("Budget split"));
    for (const quote of ["Budget split: Meta 70%", "budget split: meta 60%", "Audience:  office workers"]) {
      expect(() => score.addClaim({ text: "x", sourceId: src.id, quote }, AGENT)).toThrow(ScoreError);
    }
    expect(score.listClaims()).toHaveLength(1);
    expect(store.listEvents({ companyId: c.id, limit: 100 }).filter((e) => e.type === "memory.claim_rejected")).toHaveLength(3);
    expect(() => store.db.sqlite.prepare("UPDATE claims SET quote = 'x' WHERE id = ?").run(ok.id)).toThrow(/immutable/);
  });
  it("cannot cite a source from another company", () => {
    const { store, src } = setup();
    const other = scoreFor(store, company(store, "other").id);
    expect(() => other.addClaim({ text: "x", sourceId: src.id, quote: "Kopi Senja" }, AGENT)).toThrow(/does not exist in this company/);
  });
  it("locateVerbatim is exact", () => {
    expect(locateVerbatim("a b", "a b")).toBe(0);
    expect(locateVerbatim("a  b", "a b")).toBeNull();
    expect(locateVerbatim("abc", "")).toBeNull();
  });
});

describe("decisions", () => {
  const propose = (score: ReturnType<typeof setup>["score"], over: Record<string, unknown> = {}, actor = AGENT) =>
    score.proposeDecision({ title: "Budget split", topic: "budget", selectedOption: "Meta 60 / Google 40", alternatives: ["50/50"], rationale: "Audience lives on Instagram", evidence: [], dissent: [{ by: "Sari", note: "Google search intent is stronger" }], supersedesId: null, ...over }, actor);

  it("an employee proposal lands in the inbox; only the owner can approve", () => {
    const { store, c, score, src } = setup();
    const { decision, approval } = propose(score, { evidence: [{ recordId: src.id, stance: "for" }] });
    expect(decision.status).toBe("proposed");
    expect(approval).toMatchObject({ kind: "decision", status: "pending", payload: { type: "score_decision", decisionId: decision.id } });
    expect(store.inbox().map((a) => a.id)).toContain(approval.id);
    expect(() => score.decideDecision(decision.id, "approve", null, AGENT)).toThrow(/Only the owner/);
    expect(() => score.decideDecision(decision.id, "approve", null, { type: "system", id: "x" })).toThrow(ScoreError);
    expect(score.getDecision(decision.id)!.status).toBe("proposed");
    const approved = score.decideDecision(decision.id, "approve", null, OWNER);
    expect(approved.status).toBe("approved");
    expect(store.forCompany(c.id).getApproval(approval.id)!.status).toBe("approved");
    expect(() => score.decideDecision(decision.id, "approve", null, OWNER)).toThrow(/not proposed/);
    expect(store.inbox()).toHaveLength(0);
  });

  it("supersession keeps history: old → superseded, one append-only supersession row", () => {
    const { store, score } = setup();
    const a = propose(score).decision;
    score.decideDecision(a.id, "approve", null, OWNER);
    expect(() => propose(score, { supersedesId: "dec_nope" })).toThrow(/does not exist/);
    const b = propose(score, { title: "Budget split v2", selectedOption: "Meta 50 / Google 50", supersedesId: a.id }).decision;
    expect(score.getDecision(a.id)!.status).toBe("approved"); // untouched until the owner approves b
    score.decideDecision(b.id, "approve", null, OWNER);
    expect(score.getDecision(a.id)!.status).toBe("superseded");
    expect(score.getDecision(a.id)!.selectedOption).toBe("Meta 60 / Google 40"); // content unchanged
    expect(score.supersessions()).toMatchObject([{ oldDecisionId: a.id, newDecisionId: b.id, approvedBy: "owner:owner" }]);
    // a superseded decision cannot be superseded again, nor revived
    expect(() => propose(score, { supersedesId: a.id })).toThrow(/Only an approved decision/);
    expect(() => store.db.sqlite.prepare("UPDATE decisions SET status = 'approved' WHERE id = ?").run(a.id)).toThrow(/illegal decision status/);
    expect(() => store.db.sqlite.prepare("UPDATE decisions SET rationale = 'x' WHERE id = ?").run(b.id)).toThrow(/immutable/);
    expect(() => store.db.sqlite.prepare("DELETE FROM decision_supersessions").run()).toThrow(/append-only/);
    // retrieval brings the chain together
    const why = score.why("why the budget split between Meta and Google?");
    expect(why.map((d) => d.id)).toEqual([b.id, a.id]);
    expect(why[1]!.supersededById).toBe(b.id);
  });

  it("two proposals superseding the same decision: the second approval fails", () => {
    const { score } = setup();
    const a = propose(score).decision;
    score.decideDecision(a.id, "approve", null, OWNER);
    const b = propose(score, { supersedesId: a.id, title: "B" }).decision;
    const c2 = propose(score, { supersedesId: a.id, title: "C" }).decision;
    score.decideDecision(b.id, "approve", null, OWNER);
    expect(() => score.decideDecision(c2.id, "approve", null, OWNER)).toThrow(/no longer approved/);
    expect(score.getDecision(c2.id)!.status).toBe("proposed"); // rolled back, including the inbox decision
  });

  it("rejected decisions stay in history", () => {
    const { score } = setup();
    const d = propose(score).decision;
    expect(score.decideDecision(d.id, "reject", "not now", OWNER).status).toBe("rejected");
    expect(score.listDecisions({ status: "rejected" })).toHaveLength(1);
    expect(score.topK("budget split", 5)).toHaveLength(0);
  });
});

describe("employee memory proposals (untrusted output)", () => {
  it("parses fenced blocks, validates, caps, and never approves", () => {
    const { score, src, store } = setup();
    const emp = store.forCompany(score.companyId).createEmployee(CreateEmployeeSchema.parse({ name: "Sari", role: "Media buyer", persona: { voice: "v", values: "v", dont: "d" }, sprite: { shirt: "#123456", hair: "#000000", skin: "#c0a080" } }));
    const out = [
      "Here is my plan.",
      "```covenant-memory",
      JSON.stringify([
        { type: "claim", claim: { text: "Audience is office workers", sourceId: src.id, quote: "office workers in Denpasar aged 22-35" } },
        { type: "claim", claim: { text: "made up", sourceId: src.id, quote: "teenagers in Jakarta" } },
        { type: "decision", decision: { title: "Run Meta first", selectedOption: "Meta week 1", rationale: "Audience" } },
        { type: "decision", decision: { title: "4th is over the cap", selectedOption: "x", rationale: "y" } },
      ]),
      "```",
      "```covenant-memory\nnot json\n```",
    ].join("\n");
    const { proposals, invalid } = parseMemoryProposals(out);
    expect(proposals).toHaveLength(3);
    expect(invalid).toHaveLength(2);
    const applied = applyMemoryProposals(score, emp.id, proposals, null);
    expect(applied.claims).toHaveLength(1);
    expect(applied.rejected).toEqual([{ type: "claim", reason: expect.stringMatching(/not found verbatim/) }]);
    expect(score.getDecision(applied.decisions[0]!)!.status).toBe("proposed");
    expect(score.getDecision(applied.decisions[0]!)!.proposedBy).toBe(emp.id);
  });
});

describe("summaries", () => {
  it("are versioned and append-only", () => {
    const { store, score } = setup();
    const emp = store.forCompany(score.companyId).createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Copy", persona: { voice: "v", values: "v", dont: "d" }, sprite: { shirt: "#123456", hair: "#000000", skin: "#c0a080" } }));
    score.addSummary({ employeeId: emp.id, content: "v1", runCount: 3, tokensCovered: 100, lastRunId: null, lastRunStartedAt: null });
    const v2 = score.addSummary({ employeeId: emp.id, content: "v2", runCount: 6, tokensCovered: 200, lastRunId: null, lastRunStartedAt: null });
    expect(v2.version).toBe(2);
    expect(score.listSummaries(emp.id).map((x) => x.content)).toEqual(["v2", "v1"]);
    expect(() => store.db.sqlite.prepare("UPDATE summaries SET content = 'x'").run()).toThrow(/append-only/);
  });
});

/** Tiny seeded PRNG so the randomized isolation test is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

describe("cross-company isolation (Score tables, randomized)", () => {
  it("every scoped read and search returns only the caller's records", () => {
    for (const seed of [3, 11, 99, 2024]) {
      const rand = rng(seed);
      const store = memoryStore();
      const cos = Array.from({ length: 3 + Math.floor(rand() * 2) }, (_, i) => company(store, `s${seed}-${i}`));
      const owned = new Map<string, Set<string>>(cos.map((c) => [c.id, new Set<string>()]));
      const sources = new Map<string, string[]>(cos.map((c) => [c.id, []]));
      for (let i = 0; i < 60; i++) {
        const c = cos[Math.floor(rand() * cos.length)]!;
        const score = scoreFor(store, c.id);
        const pick = rand();
        // shared vocabulary across companies so FTS would match foreign rows if unfiltered
        const content = `shared budget meta google kopi record ${i} ${c.id}`;
        if (pick < 0.35 || sources.get(c.id)!.length === 0) {
          const s = score.addSource({ kind: "file", title: `budget doc ${i}`, uri: null, content }, OWNER).source;
          sources.get(c.id)!.push(s.id);
          owned.get(c.id)!.add(s.id);
        } else if (pick < 0.7) {
          const srcId = sources.get(c.id)![Math.floor(rand() * sources.get(c.id)!.length)]!;
          const src = score.getSource(srcId)!;
          owned.get(c.id)!.add(score.addClaim({ text: `budget claim ${i}`, sourceId: srcId, quote: src.content.slice(0, 20) }, AGENT).id);
        } else {
          const d = score.proposeDecision({ title: `budget decision ${i}`, topic: null, selectedOption: "meta google split", alternatives: [], rationale: "shared budget rationale", evidence: [], dissent: [], supersedesId: null }, AGENT).decision;
          owned.get(c.id)!.add(d.id);
          if (rand() < 0.5) score.decideDecision(d.id, "approve", null, OWNER);
        }
      }
      for (const c of cos) {
        const score = scoreFor(store, c.id);
        const mine = owned.get(c.id)!;
        const seen = [
          ...score.listSources().map((x) => x.id),
          ...score.listClaims().map((x) => x.id),
          ...score.listDecisions().map((x) => x.id),
          ...score.search("budget meta google kopi shared", 50).map((x) => x.id),
          ...score.why("why the budget split").map((x) => x.id),
          ...score.topK("budget meta google", 20).map((x) => x.id),
        ];
        for (const id of seen) expect(mine.has(id), `${id} leaked into ${c.id} (seed ${seed})`).toBe(true);
        // direct lookups of foreign ids fail
        for (const [other, ids] of owned) {
          if (other === c.id) continue;
          for (const id of ids) {
            expect(score.getSource(id)).toBeUndefined();
            expect(score.getClaim(id)).toBeUndefined();
            expect(score.getDecision(id)).toBeUndefined();
            if (id.startsWith("dec_")) expect(() => score.decideDecision(id, "approve", null, OWNER)).toThrow(/not found in this company/);
            if (id.startsWith("src_")) expect(() => score.proposeDecision({ title: "x", topic: null, selectedOption: "x", alternatives: [], rationale: "x", evidence: [{ recordId: id, stance: "for" }], dissent: [], supersedesId: null }, OWNER)).toThrow(/does not exist in this company/);
          }
        }
      }
      expect(() => scoreFor(store, "cmp_missing")).toThrow(NotFoundError);
    }
  });
});
