// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// G0 smoke: 2 companies, 3 mock tasks, print events + meter totals + limit snapshot. Mock adapter only.
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CreateEmployeeSchema, CreateTaskSchema } from "@covenant-hq/core";
import { rollup } from "@covenant-hq/meter";
import { createRuntime, ensureWorkspace } from "@covenant-hq/server";

if (process.env.GUILDHOUSE_ALLOW_LIVE === "1" || process.env.COVENANT_HQ_ALLOW_LIVE === "1") throw new Error("smoke:m0 must run with the mock adapter only; unset GUILDHOUSE_ALLOW_LIVE (and the old COVENANT_HQ_ALLOW_LIVE)");

const dataDir = resolve(".data", "smoke-m0");
rmSync(dataDir, { recursive: true, force: true }); // scratch dir owned by this script
const rt = createRuntime({ dataDir, dbFile: join(dataDir, "covenant-hq.sqlite") });
const { store, orchestrator } = rt;

const persona = { voice: "Calm", values: "Clarity", dont: "Never acts externally without approval" };
const sprite = { shirt: "#3b5bdb", hair: "#2b1d14", skin: "#e0b48a" };
const setup = (slug: string, name: string, share: number) => {
  const c = store.createCompany({ slug, name, mission: `${name} (smoke)`, limitPolicy: { windowShare: share, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000 } });
  ensureWorkspace(dataDir, slug);
  const repo = store.forCompany(c.id);
  const goal = repo.createGoal({ title: `${name} smoke goal`, successCriteria: "3 tasks done", dueAt: null });
  const emp = repo.createEmployee(CreateEmployeeSchema.parse({ name: `${name.split(" ")[0]}-Worker`, role: "Generalist", persona, sprite }));
  return { c, repo, goal, emp };
};

const a = setup("alpha-co", "Alpha Co", 0.7);
const b = setup("beta-co", "Beta Co", 0.3);
orchestrator.recordLimits();
const tasks = [
  a.repo.createTask(CreateTaskSchema.parse({ goalId: a.goal.id, assigneeId: a.emp.id, title: "Draft launch brief", priority: "high" })).task,
  a.repo.createTask(CreateTaskSchema.parse({ goalId: a.goal.id, assigneeId: a.emp.id, title: "Flaky integration check", spec: "[[mock:transient_error:1]]" })).task,
  b.repo.createTask(CreateTaskSchema.parse({ goalId: b.goal.id, assigneeId: b.emp.id, title: "Weekly KPI report" })).task,
];

// transient retry backs off 1s; loop until all three are terminal
const deadline = Date.now() + 15_000;
while (Date.now() < deadline) {
  await orchestrator.runUntilIdle();
  const states = tasks.map((t) => store.forCompany(t.companyId).getTask(t.id)!.state);
  if (states.every((s) => s === "done" || s === "failed" || s === "blocked")) break;
  await new Promise((r) => setTimeout(r, 200));
}

console.log("\n== Events ==");
for (const e of store.listEvents({ limit: 1000 })) {
  const co = e.companyId ? (store.getCompany(e.companyId)?.slug ?? e.companyId) : "global";
  const d = e.data as Record<string, unknown>;
  const info = [d.state, d.status, d.phase, d.outcome, d.tokens !== undefined ? `${d.tokens} tok` : undefined, d.title].filter((x) => x !== undefined).join(" ");
  console.log(`#${String(e.id).padStart(3)} ${co.padEnd(9)} ${e.type.padEnd(18)} ${info}`);
}

console.log("\n== Tasks ==");
for (const t of tasks) {
  const cur = store.forCompany(t.companyId).getTask(t.id)!;
  console.log(`${store.getCompany(t.companyId)!.slug.padEnd(9)} ${cur.state.padEnd(6)} attempts=${cur.attempts} ${cur.title}`);
}

console.log("\n== Meter totals ==");
for (const co of store.listCompanies()) {
  const r = rollup(store.forCompany(co.id), Date.now());
  console.log(`${co.slug.padEnd(9)} today=${r.today.total} tok (in ${r.today.tokensIn} / out ${r.today.tokensOut} / cached ${r.today.tokensCached}) runs=${r.today.runs} cost_usd=${r.today.costUsd ?? "null (subscription)"} share=${co.limitPolicy.windowShare}`);
}

console.log("\n== Limit snapshot (mock, estimated) ==");
for (const s of store.latestLimitSnapshots("mock")) console.log(`${s.window.padEnd(6)} ${s.usedPct}% resets ${new Date(s.resetsAt!).toLocaleString()} source=${s.source}`);

const done = tasks.filter((t) => store.forCompany(t.companyId).getTask(t.id)!.state === "done").length;
rt.db.close();
if (done !== 3) {
  console.error(`\nsmoke:m0 FAILED: ${done}/3 tasks done`);
  process.exit(1);
}
console.log("\nsmoke:m0 OK: 2 companies, 3 mock tasks done");
