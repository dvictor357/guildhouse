import { describe, expect, it } from "vitest";
import { LUMEN_GOAL, LUMEN_PROPOSAL, OrgProposalSchema } from "@covenant-hq/core";
import { AdapterError, anyLiveSwitchOn, createCodexAppServerAdapter, createOpenAICompatibleAdapter, LiveAdaptersDisabledError, liveAllowed, MockAdapter, mockArchitect, type RunRequest } from "./index.js";

const req = (over: Partial<RunRequest> = {}): RunRequest => ({
  runId: "r1",
  companyId: "c1",
  taskId: "t1",
  employeeId: "e1",
  runIndex: 0,
  title: "Write headlines",
  spec: "10 headlines",
  persona: { name: "Nia", role: "Copywriter", voice: "Warm", values: "Brand", dont: "No hype" },
  tier: "light",
  cwd: "/tmp/x",
  ...over,
});

describe("mock adapter", () => {
  it("is deterministic for (seed, spec) and emits thinking → working → done", async () => {
    const a = new MockAdapter({ seed: 7, now: () => 0 });
    const b = new MockAdapter({ seed: 7, now: () => 0 });
    const phases: string[] = [];
    const ra = await a.run(req(), (e) => phases.push(e.phase));
    const rb = await b.run(req(), () => {});
    expect(phases).toEqual(["thinking", "working", "done"]);
    expect(ra.output).toBe(rb.output);
    expect(ra.usage).toEqual(rb.usage);
    expect(ra.usage.source).toBe("estimated");
    expect(ra.usage.tokensCached).toBe(Math.floor(ra.usage.tokensIn / 4));
    const c = new MockAdapter({ seed: 8, now: () => 0 });
    expect((await c.run(req(), () => {})).usage).not.toEqual(ra.usage);
  });

  it("limit windows grow with tokens", async () => {
    const a = new MockAdapter({ now: () => 0, capacity: { "5h": 10_000 } });
    expect(a.limits().find((l) => l.window === "5h")!.usedPct).toBe(0);
    const r = await a.run(req(), () => {});
    const pct = a.limits().find((l) => l.window === "5h")!.usedPct;
    expect(pct).toBeCloseTo(((r.usage.tokensIn + r.usage.tokensOut) / 10_000) * 100, 0);
    expect(a.limits().find((l) => l.window === "5h")!.resetsAt).toBe(new Date(5 * 3600_000).toISOString());
  });

  it("scripted failure modes", async () => {
    const a = new MockAdapter({ now: () => 0 });
    await expect(a.run(req({ spec: "[[mock:transient_error:2]]", runIndex: 1 }), () => {})).rejects.toMatchObject({ kind: "transient" });
    await expect(a.run(req({ spec: "[[mock:transient_error:2]]", runIndex: 2 }), () => {})).resolves.toBeTruthy();
    await expect(a.run(req({ spec: "[[mock:logic_error]]" }), () => {})).rejects.toMatchObject({ kind: "logic" });
    const lim = a.run(req({ spec: "[[mock:limit_reached]]" }), () => {});
    await expect(lim).rejects.toBeInstanceOf(AdapterError);
    await expect(lim).rejects.toMatchObject({ kind: "limit_reached", resetsAt: new Date(5 * 3600_000).toISOString() });
  });

  it("exhausted window raises limit_reached for every run until reset", async () => {
    let now = 0;
    const a = new MockAdapter({ now: () => now });
    a.forceUsedPct("5h", 100);
    await expect(a.run(req(), () => {})).rejects.toMatchObject({ kind: "limit_reached" });
    now = 5 * 3600_000;
    await expect(a.run(req(), () => {})).resolves.toBeTruthy();
  });

  it("slow mode delays phases", async () => {
    const a = new MockAdapter({ stepDelayMs: 5 });
    const t0 = Date.now();
    await a.run(req({ spec: "[[mock:slow]]" }), () => {});
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
  });
});

describe("mock architect", () => {
  it("returns exactly the PLAN §7 Lumen Ads proposal for the Kopi Senja goal", () => {
    const p = mockArchitect({ companyName: "Lumen Ads", mission: "", goalTitle: LUMEN_GOAL.title, successCriteria: "" });
    expect(p).toEqual(LUMEN_PROPOSAL);
    expect(OrgProposalSchema.safeParse(p).success).toBe(true);
  });
  it("returns a valid generic org otherwise", () => {
    const p = mockArchitect({ companyName: "Side Co", mission: "", goalTitle: "Sell 10 mugs", successCriteria: "" });
    expect(OrgProposalSchema.safeParse(p).success).toBe(true);
    expect(p.employees.length).toBeLessThanOrEqual(8);
  });
});

describe("live adapters", () => {
  it("throw unless GUILDHOUSE_ALLOW_LIVE=1", () => {
    expect(() => createCodexAppServerAdapter({})).toThrow(LiveAdaptersDisabledError);
    expect(() => createOpenAICompatibleAdapter({ GUILDHOUSE_ALLOW_LIVE: "true" })).toThrow(LiveAdaptersDisabledError);
    expect(() => createOpenAICompatibleAdapter({ GUILDHOUSE_ALLOW_LIVE: "1" })).toThrow(/API key is required/);
  });
  it("the old COVENANT_HQ_ALLOW_LIVE no longer turns anything on, and the refusal names the rename", () => {
    expect(liveAllowed({ COVENANT_HQ_ALLOW_LIVE: "1" })).toBe(false);
    expect(() => createCodexAppServerAdapter({ COVENANT_HQ_ALLOW_LIVE: "1" })).toThrow(/GUILDHOUSE_ALLOW_LIVE=1 .*COVENANT_HQ_ALLOW_LIVE was renamed/);
    expect(() => createOpenAICompatibleAdapter({ COVENANT_HQ_ALLOW_LIVE: "1", COVENANT_HQ_OPENAI_COMPAT_API_KEY: "k" })).toThrow(LiveAdaptersDisabledError);
    expect(liveAllowed({ GUILDHOUSE_ALLOW_LIVE: "1" })).toBe(true);
    expect(anyLiveSwitchOn({ COVENANT_HQ_ALLOW_LIVE: "1" })).toBe(true);
  });
});
