import { describe, expect, it } from "vitest";
import { applyPinnedEdits, LUMEN_PROPOSAL, MAX_HEADCOUNT, OrgProposalSchema } from "./index.js";

describe("OrgProposal schema", () => {
  it("accepts the Lumen Ads fixture", () => {
    const r = OrgProposalSchema.safeParse(LUMEN_PROPOSAL);
    expect(r.success).toBe(true);
    expect(LUMEN_PROPOSAL.employees.map((e) => e.name)).toEqual(["Atlas", "Lyra", "Orion", "Astra", "Cygnus", "Vega"]);
  });

  it(`rejects headcount > ${MAX_HEADCOUNT}`, () => {
    const extra = Array.from({ length: 9 }, (_, i) => ({ ...LUMEN_PROPOSAL.employees[1]!, key: `e${i}`, reportsTo: "atlas" }));
    const r = OrgProposalSchema.safeParse({ ...LUMEN_PROPOSAL, employees: [LUMEN_PROPOSAL.employees[0]!, ...extra] });
    expect(r.success).toBe(false);
  });

  it("rejects fewer than 3 or more than 7 first tasks", () => {
    expect(OrgProposalSchema.safeParse({ ...LUMEN_PROPOSAL, firstTasks: LUMEN_PROPOSAL.firstTasks.slice(0, 2) }).success).toBe(false);
    const eight = [...LUMEN_PROPOSAL.firstTasks, LUMEN_PROPOSAL.firstTasks[0]!];
    expect(OrgProposalSchema.safeParse({ ...LUMEN_PROPOSAL, firstTasks: eight }).success).toBe(false);
  });

  it("rejects tasks assigned to unknown employees and dangling reporting lines", () => {
    const badTask = { ...LUMEN_PROPOSAL, firstTasks: [...LUMEN_PROPOSAL.firstTasks.slice(0, 3), { ...LUMEN_PROPOSAL.firstTasks[0]!, assignee: "ghost" }] };
    expect(OrgProposalSchema.safeParse(badTask).success).toBe(false);
    const badReport = { ...LUMEN_PROPOSAL, employees: LUMEN_PROPOSAL.employees.map((e) => (e.key === "nia" ? { ...e, reportsTo: "ghost" } : e)) };
    expect(OrgProposalSchema.safeParse(badReport).success).toBe(false);
  });

  it("pinned edits override re-proposals", () => {
    const merged = applyPinnedEdits(LUMEN_PROPOSAL, { nia: { persona: { voice: "Playful" } } });
    const nia = merged.employees.find((e) => e.key === "nia")!;
    expect(nia.persona.voice).toBe("Playful");
    expect(nia.persona.values).toBe("Brand voice");
  });
});
