import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockAdapter } from "@covenant-hq/adapters";
import { CreateEmployeeSchema, CreateTaskSchema, type LimitPolicy, type Priority } from "@covenant-hq/core";
import { FakeClock, memoryStore, type Store } from "@covenant-hq/db";
import { Orchestrator } from "./orchestrator.js";

const policy = (p: Partial<LimitPolicy> = {}): LimitPolicy => ({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000, ...p });

function setup(opts: { billing?: "subscription" | "api"; stepDelayMs?: number; companies?: number; policy?: Partial<LimitPolicy> } = {}) {
  const clock = new FakeClock();
  const store = memoryStore(clock);
  const adapter = new MockAdapter({ billing: opts.billing ?? "subscription", stepDelayMs: opts.stepDelayMs ?? 0, now: () => clock.now() });
  const dataDir = mkdtempSync(join(tmpdir(), "chq-test-"));
  const orch = new Orchestrator({ store, adapter, dataDir, backoffBaseMs: 1000 });
  const companies = Array.from({ length: opts.companies ?? 1 }, (_, i) => {
    const c = store.createCompany({ slug: `co-${i}`, name: `Co ${i}`, mission: "", limitPolicy: policy(opts.policy) });
    const repo = store.forCompany(c.id);
    const emp = repo.createEmployee(CreateEmployeeSchema.parse({ name: `E${i}`, role: "Worker", persona: { voice: "v", values: "v", dont: "d" }, sprite: { shirt: "#123456", hair: "#000000", skin: "#c0a080" } }));
    return { c, repo, emp };
  });
  const task = (i: number, title: string, spec = "", priority: Priority = "normal", tokenCap: number | null = null) =>
    companies[i]!.repo.createTask(CreateTaskSchema.parse({ title, spec, priority, assigneeId: companies[i]!.emp.id, tokenCap })).task;
  return { clock, store, adapter, orch, companies, task };
}

const types = (store: Store, companyId: string) => store.listEvents({ companyId, limit: 1000 }).map((e) => e.type);

describe("orchestrator: happy path", () => {
  it("runs a task queued → claimed → running → review → done and records usage", async () => {
    const { store, orch, companies, task } = setup();
    const t = task(0, "Write brief");
    await orch.runUntilIdle();
    const { repo, emp } = companies[0]!;
    expect(repo.getTask(t.id)!.state).toBe("done");
    const states = store.listEvents({ companyId: repo.companyId, limit: 1000 }).filter((e) => e.type === "task.state").map((e) => e.data.state);
    expect(states).toEqual(["claimed", "running", "review", "done"]);
    const statuses = store.listEvents({ companyId: repo.companyId, limit: 1000 }).filter((e) => e.type === "employee.status").map((e) => e.data.status);
    expect(statuses).toEqual(["thinking", "working", "done"]);
    const runs = repo.listRuns({ taskId: t.id });
    expect(runs).toHaveLength(1);
    const progress = store.listEvents({ companyId: repo.companyId, limit: 1000 }).filter((e) => e.type === "run.progress");
    expect(progress.map((e) => [e.entity, e.entityId, e.data])).toEqual([
      ["run", runs[0]!.id, { employeeId: emp.id, taskId: t.id, stage: "send", label: "Sending prompt to model…" }],
      ["run", runs[0]!.id, { employeeId: emp.id, taskId: t.id, stage: "receive", label: "Receiving response…" }],
      ["run", runs[0]!.id, { employeeId: emp.id, taskId: t.id, stage: "write_output", label: "Writing output…" }],
    ]);
    expect(runs[0]!.outcome).toBe("success");
    expect(runs[0]!.costUsd).toBeNull(); // subscription: no dollar price
    expect(runs[0]!.usageSource).toBe("estimated");
    expect(repo.usageSum({ employeeId: emp.id }).total).toBe(runs[0]!.tokensIn + runs[0]!.tokensOut);
    expect(store.latestLimitSnapshots("mock").length).toBe(2);
  });
});

describe("orchestrator: retries vs limit queueing", () => {
  it("transient errors back off and retry; succeed within 3 attempts", async () => {
    const { clock, orch, companies, task } = setup();
    const t = task(0, "Flaky", "[[mock:transient_error:2]]");
    const { repo } = companies[0]!;
    await orch.runUntilIdle();
    let cur = repo.getTask(t.id)!;
    expect(cur.state).toBe("queued");
    expect(cur.attempts).toBe(1);
    expect(Date.parse(cur.notBefore!)).toBe(clock.now() + 1000);
    clock.advance(999);
    await orch.runUntilIdle();
    expect(repo.getTask(t.id)!.attempts).toBe(1); // backoff respected
    clock.advance(1);
    await orch.runUntilIdle();
    cur = repo.getTask(t.id)!;
    expect(cur.attempts).toBe(2);
    expect(Date.parse(cur.notBefore!)).toBe(clock.now() + 2000); // exponential
    clock.advance(2000);
    await orch.runUntilIdle();
    expect(repo.getTask(t.id)!.state).toBe("done");
    expect(repo.getTask(t.id)!.attempts).toBe(3);
  });

  it("fails after max 3 attempts", async () => {
    const { clock, orch, companies, task } = setup();
    const t = task(0, "Always flaky", "[[mock:transient_error:9]]");
    for (let i = 0; i < 5; i++) {
      await orch.runUntilIdle();
      clock.advance(60_000);
    }
    const cur = companies[0]!.repo.getTask(t.id)!;
    expect(cur.state).toBe("failed");
    expect(cur.attempts).toBe(3);
  });

  it("limit_reached re-queues until reset without burning an attempt, and pauses everything", async () => {
    const { clock, store, orch, companies, task } = setup();
    const { repo } = companies[0]!;
    const t = task(0, "Hits limit", "[[mock:limit_reached]]");
    const other = task(0, "Innocent bystander", "", "high");
    // run the limit task first by making it the only claimable one
    repo.updateTask(other.id, { priority: "low" });
    repo.updateTask(t.id, { priority: "high" });
    await orch.runUntilIdle();
    const cur = repo.getTask(t.id)!;
    expect(cur.state).toBe("queued");
    expect(cur.attempts).toBe(0); // refunded
    const fiveH = store.latestLimitSnapshots("mock").find((s) => s.window === "5h")!;
    expect(fiveH.usedPct).toBe(100);
    expect(cur.notBefore).toBe(fiveH.resetsAt);
    expect(repo.getTask(other.id)!.state).toBe("queued"); // paused by the guard, not attempted
    expect(repo.listRuns({ taskId: other.id })).toHaveLength(0);
    expect(types(store, repo.companyId)).toContain("limit.paused");
    // after reset both run
    clock.t = Date.parse(fiveH.resetsAt!);
    await orch.runUntilIdle();
    expect(repo.getTask(t.id)!.state).toBe("done");
    expect(repo.getTask(other.id)!.state).toBe("done");
  });

  it("logic errors block the task and create an inbox decision", async () => {
    const { orch, companies, task } = setup();
    const { repo, emp } = companies[0]!;
    const t = task(0, "Impossible", "[[mock:logic_error]]");
    await orch.runUntilIdle();
    expect(repo.getTask(t.id)!.state).toBe("blocked");
    expect(repo.getEmployee(emp.id)!.status).toBe("blocked");
    const inbox = repo.listApprovals({ status: "pending", kind: "decision" });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.payload.taskId).toBe(t.id);
  });
});

describe("orchestrator: caps", () => {
  it("per-task token cap blocks before the run", async () => {
    const { orch, companies, task } = setup();
    const { repo } = companies[0]!;
    const t = task(0, "Huge", "[[mock:tokens:50000]]", "normal", 10_000);
    await orch.runUntilIdle();
    const cur = repo.getTask(t.id)!;
    expect(cur.state).toBe("blocked");
    expect(cur.stateReason).toMatch(/token cap 10000/);
    expect(repo.listRuns({ taskId: t.id })).toHaveLength(0); // no tokens burned
    expect(repo.listApprovals({ kind: "decision" })[0]!.payload.cause).toBe("token_cap");
  });

  it("per-company concurrency ≤ 2 (api billing, no global cap)", async () => {
    const { orch, companies, task } = setup({ billing: "api", stepDelayMs: 5, companies: 2 });
    for (let i = 0; i < 5; i++) {
      task(0, `a${i}`);
      task(1, `b${i}`);
    }
    await orch.runUntilIdle();
    expect(orch.peakPerCompany.get(companies[0]!.c.id)).toBe(2);
    expect(orch.peakPerCompany.get(companies[1]!.c.id)).toBe(2);
    expect(orch.peakGlobal).toBe(4);
    for (const { repo } of companies) expect(repo.listTasks().every((t) => t.state === "done")).toBe(true);
  });

  it("global subscription concurrency is 1 across companies", async () => {
    const { orch, companies, task } = setup({ billing: "subscription", stepDelayMs: 5, companies: 3 });
    for (let i = 0; i < 3; i++) for (let c = 0; c < 3; c++) task(c, `t${c}-${i}`);
    await orch.runUntilIdle();
    expect(orch.peakGlobal).toBe(1);
    for (const { repo } of companies) expect(repo.listTasks().every((t) => t.state === "done")).toBe(true);
  });

  it("idempotent task creation does not double-run", async () => {
    const { orch, companies, task } = setup();
    const a = task(0, "Same thing");
    const b = task(0, "same   THING");
    expect(a.id).toBe(b.id);
    await orch.runUntilIdle();
    expect(companies[0]!.repo.listRuns()).toHaveLength(1);
  });
});

describe("limit guard in the scheduler", () => {
  it("≥80% → inbox warning and only high priority runs; low stays queued", async () => {
    const { store, adapter, orch, companies, task } = setup({ policy: { windowShare: 0.7 } });
    const { repo } = companies[0]!;
    orch.recordLimits(adapter.forceUsedPct("5h", 80));
    const low = task(0, "Low prio", "", "low");
    const high = task(0, "High prio", "", "high");
    await orch.runUntilIdle();
    expect(repo.getTask(high.id)!.state).toBe("done");
    const l = repo.getTask(low.id)!;
    expect(l.state).toBe("queued");
    expect(l.stateReason).toBe("limit guard: high priority only");
    const warnings = repo.listApprovals({ status: "pending", kind: "limit_raise" });
    expect(warnings).toHaveLength(1);
    expect(types(store, repo.companyId)).toContain("limit.warning");
    // repeated ticks do not spam the inbox
    await orch.runUntilIdle();
    expect(repo.listApprovals({ status: "pending", kind: "limit_raise" })).toHaveLength(1);
  });

  it("≥95% → nothing runs until reset", async () => {
    const { clock, adapter, orch, companies, task } = setup();
    orch.recordLimits(adapter.forceUsedPct("5h", 96));
    const t = task(0, "Urgent", "", "high");
    await orch.runUntilIdle();
    expect(companies[0]!.repo.getTask(t.id)!.state).toBe("queued");
    clock.advance(5 * 3600_000);
    orch.recordLimits();
    await orch.runUntilIdle();
    expect(companies[0]!.repo.getTask(t.id)!.state).toBe("done");
  });
});

describe("cross-company isolation in orchestration", () => {
  it("runs and usage are attributed only to the owning company", async () => {
    const { orch, companies, task } = setup({ companies: 2 });
    task(0, "Only A");
    await orch.runUntilIdle();
    expect(companies[0]!.repo.listRuns()).toHaveLength(1);
    expect(companies[1]!.repo.listRuns()).toHaveLength(0);
    expect(companies[1]!.repo.usageSum().total).toBe(0);
  });
});

describe("hard daily/weekly token caps in the scheduler", () => {
  // [[mock:tokens:N]] → estimate = N in + N/4 out
  it("does not start a run whose estimate would exceed the daily cap; smaller tasks still fit", async () => {
    const { store, orch, companies, task } = setup({ policy: { dailyTokenCap: 3000 } });
    const { repo } = companies[0]!;
    const a = task(0, "A", "[[mock:tokens:1600]]"); // 2000
    await orch.runUntilIdle();
    expect(repo.getTask(a.id)!.state).toBe("done");
    const b = task(0, "B", "[[mock:tokens:1200]]"); // 1500 → 2000 + 1500 > 3000
    const c = task(0, "C", "[[mock:tokens:400]]"); // 500 → fits
    await orch.runUntilIdle();
    expect(repo.getTask(b.id)!.state).toBe("queued");
    expect(repo.getTask(b.id)!.stateReason).toMatch(/^hard cap: daily token cap 3000 would be exceeded \(used 2500 \+ in flight 0 \+ estimate 1500\)/); // C (500) already ran
    expect(repo.listRuns({ taskId: b.id })).toHaveLength(0);
    expect(repo.getTask(c.id)!.state).toBe("done");
    expect(repo.usageSum().total).toBeLessThanOrEqual(3000);
    expect(types(store, repo.companyId)).toContain("task.cap_held");
  });

  it("counts in-flight estimates, so concurrent claims cannot overshoot together", async () => {
    // api billing → no global subscription limit; per-company concurrency 2
    const { orch, companies, task } = setup({ billing: "api", stepDelayMs: 5, policy: { dailyTokenCap: 3000 } });
    const { repo } = companies[0]!;
    const a = task(0, "A", "[[mock:tokens:1600]]"); // 2000
    const b = task(0, "B", "[[mock:tokens:1600]]"); // 2000
    await orch.tick(); // both are candidates in the same tick; claim order between equal tasks is not fixed
    const [held, ran] = repo.getTask(a.id)!.state === "queued" ? [a, b] : [b, a];
    expect(repo.getTask(ran.id)!.state).not.toBe("queued");
    expect(repo.getTask(held.id)!.state).toBe("queued");
    expect(repo.getTask(held.id)!.stateReason).toMatch(/in flight 2000/);
    await orch.runUntilIdle();
    expect(repo.listRuns({ taskId: held.id })).toHaveLength(0);
    expect(repo.usageSum().total).toBe(2000);
  });

  it("weekly cap holds tasks across days; a new day does not release them", async () => {
    const { clock, orch, companies, task } = setup({ policy: { weeklyTokenCap: 2500 } });
    const { repo } = companies[0]!;
    task(0, "A", "[[mock:tokens:1600]]"); // 2000
    await orch.runUntilIdle();
    const b = task(0, "B", "[[mock:tokens:800]]"); // 1000 → 3000 > 2500
    await orch.runUntilIdle();
    expect(repo.getTask(b.id)!.stateReason).toMatch(/^hard cap: weekly token cap 2500/);
    // next day, same week (FakeClock starts on a fixed date; move within the week if possible)
    const dow = (new Date(clock.now()).getDay() + 6) % 7;
    if (dow < 6) {
      clock.advance(24 * 3600_000);
      await orch.runUntilIdle();
      expect(repo.getTask(b.id)!.state).toBe("queued");
    }
    clock.advance(8 * 24 * 3600_000); // next week
    await orch.runUntilIdle();
    expect(repo.getTask(b.id)!.state).toBe("done");
  });
});
