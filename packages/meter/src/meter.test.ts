import { describe, expect, it } from "vitest";
import { CreateEmployeeSchema, CreateTaskSchema, type LimitPolicy } from "@covenant-hq/core";
import { FakeClock, memoryStore, type LimitSnapshot, type Store } from "@covenant-hq/db";
import { costUsd, evaluateGuard, rollup } from "./index.js";

const policy = (p: Partial<LimitPolicy> = {}): LimitPolicy => ({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000, ...p });

function addRun(store: Store, companyId: string, tokensIn: number, tokensOut: number, employeeId: string | null = null) {
  const repo = store.forCompany(companyId);
  const { task } = repo.createTask(CreateTaskSchema.parse({ title: `t${Math.random()}` }));
  const run = repo.startRun({ taskId: task.id, employeeId, adapter: "mock", model: "m" });
  repo.finishRun(run.id, { outcome: "success", tokensIn, tokensOut, tokensCached: 0, costUsd: null, usageSource: "estimated" });
  return task;
}
const snap = (window: "5h" | "weekly", usedPct: number, resetsAt: string): LimitSnapshot => ({ id: "x", adapter: "mock", window, usedPct, resetsAt, source: "estimated", ts: "" });

describe("cost math", () => {
  it("is null for subscription adapters", () => {
    expect(costUsd({ tokensIn: 1000, tokensOut: 1000, tokensCached: 0 }, { inPerMtok: 1, outPerMtok: 2, cachedPerMtok: 0.1 }, "subscription")).toBeNull();
    expect(costUsd({ tokensIn: 1000, tokensOut: 1000, tokensCached: 0 }, { inPerMtok: 1, outPerMtok: 2, cachedPerMtok: 0.1 }, "local")).toBeNull(); // a local model costs no money, whatever a price row says
  });
  it("bills cached input at the cached rate", () => {
    // 1M in (250k cached) @ $2/M in, $0.5/M cached, 500k out @ $8/M
    const c = costUsd({ tokensIn: 1_000_000, tokensOut: 500_000, tokensCached: 250_000 }, { inPerMtok: 2, outPerMtok: 8, cachedPerMtok: 0.5 }, "api");
    expect(c).toBeCloseTo(0.75 * 2 + 0.25 * 0.5 + 0.5 * 8, 6);
  });
  it("is null when an API model has no price", () => {
    expect(costUsd({ tokensIn: 1, tokensOut: 1, tokensCached: 0 }, undefined, "api")).toBeNull();
  });
});

describe("rollups", () => {
  it("sums per company, employee, today and week", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const c = store.createCompany({ slug: "a", name: "A", mission: "", limitPolicy: policy() });
    const repo = store.forCompany(c.id);
    const e = repo.createEmployee(CreateEmployeeSchema.parse({ name: "N", role: "r", persona: { voice: "", values: "", dont: "" }, sprite: { shirt: "#000000", hair: "#000000", skin: "#000000" } }));
    addRun(store, c.id, 100, 50, e.id);
    clock.advance(-8 * 24 * 3600_000); // a run 8 days ago: not in today/week
    addRun(store, c.id, 1000, 1000, e.id);
    clock.advance(8 * 24 * 3600_000);
    addRun(store, c.id, 10, 5);
    const r = rollup(repo, clock.now());
    expect(r.today.total).toBe(165);
    expect(r.week.total).toBe(165);
    expect(r.allTime.total).toBe(2165);
    expect(r.byEmployee[0]!.today.total).toBe(150);
    expect(r.today.costUsd).toBeNull();
  });
});

describe("limit guard", () => {
  const resets = (clock: FakeClock) => new Date(clock.now() + 3600_000).toISOString();

  it("ok < 80% ≤ warn (high only) < 95% ≤ pause", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const c = store.createCompany({ slug: "a", name: "A", mission: "", limitPolicy: policy() });
    addRun(store, c.id, 10, 10);
    expect(evaluateGuard(store, c, [snap("5h", 79.9, resets(clock))], clock.now()).level).toBe("ok");
    const warn = evaluateGuard(store, c, [snap("5h", 80, resets(clock))], clock.now());
    expect(warn.level).toBe("warn");
    expect(warn.allowed).toEqual(["high"]);
    const pause = evaluateGuard(store, c, [snap("5h", 95, resets(clock)), snap("weekly", 10, resets(clock))], clock.now());
    expect(pause.level).toBe("pause");
    expect(pause.allowed).toEqual([]);
    expect(pause.resumeAt).toBe(resets(clock));
  });

  it("company window share: a 70% share hits warn when its portion reaches 56% of the plan", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const lumen = store.createCompany({ slug: "lumen", name: "L", mission: "", limitPolicy: policy({ windowShare: 0.7 }) });
    const side = store.createCompany({ slug: "side", name: "S", mission: "", limitPolicy: policy({ windowShare: 0.3 }) });
    addRun(store, lumen.id, 1000, 0); // Lumen used all tokens in the window
    // plan at 56% → Lumen portion 56% / 0.7 share = 80% → warn
    expect(evaluateGuard(store, lumen, [snap("5h", 56, resets(clock))], clock.now())).toMatchObject({ level: "warn", sharePct: 80 });
    // Side Co used nothing → unaffected
    expect(evaluateGuard(store, side, [snap("5h", 56, resets(clock))], clock.now()).level).toBe("ok");
  });

  it("with known capacity, usage outside the company does not count against its share", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const lumen = store.createCompany({ slug: "lumen", name: "L", mission: "", limitPolicy: policy({ windowShare: 0.7 }) });
    addRun(store, lumen.id, 560, 0); // 56% of a 1000-token window = 80% of a 70% share
    expect(evaluateGuard(store, lumen, [snap("5h", 60, resets(clock))], clock.now(), { "5h": 1000 })).toMatchObject({ level: "warn", sharePct: 80 });
    // plan forced to 80% by usage elsewhere; Lumen itself used little → warn (plan-wide), not pause
    const store2 = memoryStore(clock);
    const l2 = store2.createCompany({ slug: "lumen", name: "L", mission: "", limitPolicy: policy({ windowShare: 0.7 }) });
    addRun(store2, l2.id, 10, 0);
    expect(evaluateGuard(store2, l2, [snap("5h", 80, resets(clock))], clock.now(), { "5h": 1000 }).level).toBe("warn");
  });

  it("ignores windows that already reset", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const c = store.createCompany({ slug: "a", name: "A", mission: "", limitPolicy: policy() });
    expect(evaluateGuard(store, c, [snap("5h", 99, new Date(clock.now() - 1).toISOString())], clock.now()).level).toBe("ok");
  });

  it("hard daily cap pauses until next local day", () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const c = store.createCompany({ slug: "a", name: "A", mission: "", limitPolicy: policy({ dailyTokenCap: 100 }) });
    addRun(store, c.id, 60, 40);
    const g = evaluateGuard(store, c, [], clock.now());
    expect(g).toMatchObject({ level: "pause", window: "daily_cap" });
    expect(Date.parse(g.resumeAt!)).toBeGreaterThan(clock.now());
  });
});
