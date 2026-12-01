import { describe, expect, it } from "vitest";
import { CreateEmployeeSchema, CreateTaskSchema, type CreateEmployee } from "@covenant-hq/core";
import { memoryStore, NotFoundError, taskIdempotencyKey, type Store } from "./index.js";

const emp = (name: string): CreateEmployee =>
  CreateEmployeeSchema.parse({ name, role: "Tester", persona: { voice: "v", values: "v", dont: "d" }, sprite: { shirt: "#112233", hair: "#000000", skin: "#c0a080" } });

function company(store: Store, slug: string) {
  return store.createCompany({ slug, name: slug, mission: "", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000 } });
}

/** Tiny seeded PRNG so the randomized isolation test is reproducible. */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

describe("migrations + event log", () => {
  it("creates all PLAN §13 tables", () => {
    const store = memoryStore();
    const names = (store.db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["companies", "goals", "employees", "tasks", "runs", "limit_snapshots", "approvals", "events", "prices"]) expect(names).toContain(t);
  });

  it("event log is append-only (UPDATE and DELETE rejected)", () => {
    const store = memoryStore();
    company(store, "a");
    expect(() => store.db.sqlite.prepare("UPDATE events SET type='x'").run()).toThrow(/append-only/);
    expect(() => store.db.sqlite.prepare("DELETE FROM events").run()).toThrow(/append-only/);
  });
});

describe("idempotency", () => {
  it("same company/goal/parent/normalized spec returns the existing task", () => {
    const store = memoryStore();
    const repo = store.forCompany(company(store, "a").id);
    const a = repo.createTask(CreateTaskSchema.parse({ title: "Write  Brief", spec: "KPI tree" }));
    const b = repo.createTask(CreateTaskSchema.parse({ title: "write brief", spec: "  kpi   TREE " }));
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.task.id).toBe(a.task.id);
    expect(repo.listTasks()).toHaveLength(1);
  });

  it("differs per company, goal and parent", () => {
    const base = { companyId: "c1", goalId: null, parentId: null, title: "t", spec: "s" };
    const k = taskIdempotencyKey(base);
    expect(taskIdempotencyKey({ ...base, companyId: "c2" })).not.toBe(k);
    expect(taskIdempotencyKey({ ...base, goalId: "g" })).not.toBe(k);
    expect(taskIdempotencyKey({ ...base, parentId: "p" })).not.toBe(k);
  });

  it("same spec in two companies creates two tasks", () => {
    const store = memoryStore();
    const a = store.forCompany(company(store, "a").id).createTask(CreateTaskSchema.parse({ title: "same" }));
    const b = store.forCompany(company(store, "b").id).createTask(CreateTaskSchema.parse({ title: "same" }));
    expect(a.task.id).not.toBe(b.task.id);
  });
});

describe("atomic claim", () => {
  it("only one claim of the same task succeeds", () => {
    const store = memoryStore();
    const repo = store.forCompany(company(store, "a").id);
    const { task } = repo.createTask(CreateTaskSchema.parse({ title: "x" }));
    const first = repo.claimTask(task.id);
    const second = repo.claimTask(task.id);
    expect(first?.state).toBe("claimed");
    expect(first?.attempts).toBe(1);
    expect(second).toBeUndefined();
  });

  it("enforces the state machine on transitions", () => {
    const store = memoryStore();
    const repo = store.forCompany(company(store, "a").id);
    const { task } = repo.createTask(CreateTaskSchema.parse({ title: "x" }));
    expect(() => repo.transitionTask(task.id, ["queued"], "done")).toThrow(/Illegal task transition/);
  });
});

describe("cross-company isolation", () => {
  it("scoped repo cannot read or write another company's rows", () => {
    const store = memoryStore();
    const a = store.forCompany(company(store, "a").id);
    const b = store.forCompany(company(store, "b").id);
    const goal = a.createGoal({ title: "g", successCriteria: "", dueAt: null });
    const e = a.createEmployee(emp("Ann"));
    const { task } = a.createTask(CreateTaskSchema.parse({ title: "t", goalId: goal.id, assigneeId: e.id }));
    const run = a.startRun({ taskId: task.id, employeeId: e.id, adapter: "mock", model: "m" });
    const appr = a.createApproval({ kind: "decision", payload: {}, proposedBy: e.id });

    expect(b.getGoal(goal.id)).toBeUndefined();
    expect(b.getEmployee(e.id)).toBeUndefined();
    expect(b.getTask(task.id)).toBeUndefined();
    expect(b.getApproval(appr.id)).toBeUndefined();
    expect(b.listRuns()).toHaveLength(0);
    expect(b.usageSum().runs).toBe(0);
    expect(b.claimTask(task.id)).toBeUndefined();
    expect(b.decideApproval(appr.id, "approved", null, null)).toBeUndefined();
    expect(() => b.updateTask(task.id, { title: "hijack" })).toThrow(NotFoundError);
    expect(() => b.updateEmployee(e.id, { name: "hijack" })).toThrow(NotFoundError);
    expect(() => b.setEmployeeStatus(e.id, "working")).toThrow(NotFoundError);
    expect(() => b.finishRun(run.id, { outcome: "success", tokensIn: 1, tokensOut: 1, tokensCached: 0, costUsd: null, usageSource: "estimated" })).toThrow(NotFoundError);
    // cross-company references are rejected too
    expect(() => b.createTask(CreateTaskSchema.parse({ title: "t", goalId: goal.id }))).toThrow(NotFoundError);
    expect(() => b.createTask(CreateTaskSchema.parse({ title: "t", assigneeId: e.id }))).toThrow(NotFoundError);
    expect(() => b.startRun({ taskId: task.id, employeeId: null, adapter: "mock", model: "m" })).toThrow(NotFoundError);
    expect(a.getTask(task.id)?.title).toBe("t");
  });

  it("randomized: every scoped read returns only the caller's rows", () => {
    for (const seed of [1, 7, 42, 1337, 9001]) {
      const rand = rng(seed);
      const store = memoryStore();
      const cos = Array.from({ length: 3 + Math.floor(rand() * 3) }, (_, i) => company(store, `c${seed}-${i}`));
      const owned = new Map<string, Set<string>>(cos.map((c) => [c.id, new Set<string>()]));
      const all: string[] = [];
      for (let i = 0; i < 80; i++) {
        const c = cos[Math.floor(rand() * cos.length)]!;
        const repo = store.forCompany(c.id);
        const pick = rand();
        let id: string;
        if (pick < 0.25) id = repo.createGoal({ title: `g${i}`, successCriteria: "", dueAt: null }).id;
        else if (pick < 0.5) id = repo.createEmployee(emp(`E${i}`)).id;
        else if (pick < 0.8) {
          const t = repo.createTask(CreateTaskSchema.parse({ title: `t${i}` })).task;
          id = t.id;
          const run = repo.startRun({ taskId: t.id, employeeId: null, adapter: "mock", model: "m" });
          repo.finishRun(run.id, { outcome: "success", tokensIn: 10 + i, tokensOut: 5, tokensCached: 0, costUsd: null, usageSource: "estimated" });
          owned.get(c.id)!.add(run.id);
          all.push(run.id);
        } else id = repo.createApproval({ kind: "decision", payload: { i }, proposedBy: "x" }).id;
        owned.get(c.id)!.add(id);
        all.push(id);
      }
      for (const c of cos) {
        const repo = store.forCompany(c.id);
        const mine = owned.get(c.id)!;
        const listed = [
          ...repo.listGoals().map((x) => x.id),
          ...repo.listEmployees().map((x) => x.id),
          ...repo.listTasks().map((x) => x.id),
          ...repo.listRuns({ limit: 1000 }).map((x) => x.id),
          ...repo.listApprovals().map((x) => x.id),
        ];
        expect(new Set(listed)).toEqual(mine);
        for (const id of all) {
          const visible = [repo.getGoal(id), repo.getEmployee(id), repo.getTask(id), repo.getApproval(id)].some(Boolean);
          if (!mine.has(id)) expect(visible).toBe(false);
        }
        const expectedTokens = repo.listRuns({ limit: 1000 }).reduce((n, r) => n + r.tokensIn + r.tokensOut, 0);
        expect(repo.usageSum().total).toBe(expectedTokens);
        const events = store.listEvents({ companyId: c.id, limit: 1000 });
        expect(events.every((e) => e.companyId === c.id || e.companyId === null)).toBe(true);
      }
    }
  });

  it("forCompany rejects unknown company ids", () => {
    expect(() => memoryStore().forCompany("cmp_nope")).toThrow(NotFoundError);
  });
});
