// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2a orchestration: routing, escalation, prompt prefix, compaction, batching, baseline accounting,
// memory proposals, and the live Codex path against the fake app-server (no network, no account).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeAppServerSpawn, MockAdapter, type RunPhaseEvent, type RunRequest, type RunResult } from "@covenant-hq/adapters";
import { CreateEmployeeSchema, CreateTaskSchema } from "@covenant-hq/core";
import { FakeClock, memoryStore, type CompanyRepo } from "@covenant-hq/db";
import { DEFAULT_BOUNDS } from "@covenant-hq/router";
import { scoreFor } from "@covenant-hq/score";
import { Orchestrator } from "./orchestrator.js";
import { createRuntime, type Runtime } from "./runtime.js";

const persona = { voice: "v", values: "v", dont: "d" };
const sprite = { shirt: "#123456", hair: "#000000", skin: "#c0a080" };
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "chq-m2-"));
  dirs.push(d);
  return d;
};
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(opts: { batching?: boolean; adapter?: MockAdapter; compaction?: { everyRuns: number; everyTokens: number; maxChars: number }; mission?: string } = {}) {
  const clock = new FakeClock();
  const store = memoryStore(clock);
  const adapter = opts.adapter ?? new MockAdapter({ now: () => clock.now() });
  const orch = new Orchestrator({ store, adapter, dataDir: tmp(), backoffBaseMs: 1000, batching: opts.batching ?? false, ...(opts.compaction ? { compaction: opts.compaction } : {}) });
  const c = store.createCompany({ slug: "lumen", name: "Lumen", mission: opts.mission ?? "ads", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 50_000 } });
  const repo = store.forCompany(c.id);
  const lead = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Atlas", role: "Strategist / Coordinator", persona, sprite, modelPolicy: { tier: "strong" } }));
  const nia = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Copywriter", persona, sprite, reportsTo: lead.id }));
  const task = (title: string, spec = "", who = nia.id) => repo.createTask(CreateTaskSchema.parse({ title, spec, assigneeId: who })).task;
  return { clock, store, orch, repo, lead, nia, task, adapter };
}
const LONG = "Write bilingual ID/EN copy for Meta and Google with ten headline variants and five primary texts for each channel.";

describe("routing + accounting", () => {
  it("records the routed tier, model, prefix hash and baseline/savings per run", async () => {
    const { orch, repo, lead, nia, task, store } = setup();
    const plan = task("Write campaign brief + KPI tree and split into tasks", LONG, lead.id);
    const copy = task("Ad copy variants", LONG, nia.id);
    const tag = task("Tag leads", "hot/warm/cold", nia.id);
    await orch.runUntilIdle();
    const tierOf = (id: string) => repo.listRuns({ taskId: id })[0]!.tier;
    expect([tierOf(plan.id), tierOf(copy.id), tierOf(tag.id)]).toEqual(["strong", "standard", "light"]);
    for (const r of repo.listRuns()) {
      expect(r.baselineTokensEst).toBeGreaterThanOrEqual(r.tokensIn + r.tokensOut);
      expect(r.promptPrefixHash).toMatch(/^[0-9a-f]{64}$/);
    }
    const s = repo.savingsSum();
    expect(s.runs).toBe(3);
    expect(s.routingSaved).toBeGreaterThan(0);
    expect(s.byTier.map((t) => t.tier)).toEqual(["light", "standard", "strong"]);
    expect(store.listEvents({ limit: 500 }).filter((e) => e.type === "run.routed")).toHaveLength(3);
  });

  it("runs share one byte-identical prompt prefix (hash); the simulated cache needs a ≥ 1024-token prefix", async () => {
    const short = setup();
    short.task("Copy A", LONG);
    short.task("Copy B", `${LONG} Different.`);
    await short.orch.runUntilIdle();
    const a = short.repo.listRuns({ employeeId: short.nia.id });
    expect(new Set(a.map((r) => r.promptPrefixHash)).size).toBe(1);
    expect(a.every((r) => r.tokensCached === 0)).toBe(true); // short charter: below OpenAI's caching minimum
    const long = setup({ mission: "Run honest, measurable ad campaigns for small Bali businesses. ".repeat(70) });
    long.task("Copy A", LONG);
    long.task("Copy B", `${LONG} Different.`);
    await long.orch.runUntilIdle();
    const b = long.repo.listRuns({ employeeId: long.nia.id });
    expect(b.some((r) => r.tokensCached > 0 && r.tokensCached % 128 === 0)).toBe(true);
  });

  it("escalates a light task one tier after a transient failure", async () => {
    const { clock, orch, repo, task } = setup();
    const t = task("Tag leads", "[[mock:transient_error:1]]");
    await orch.runUntilIdle();
    clock.advance(5000);
    await orch.runUntilIdle();
    expect(repo.getTask(t.id)!.state).toBe("done");
    expect(repo.listRuns({ taskId: t.id }).map((r) => [r.tier, r.outcome]).reverse()).toEqual([
      ["light", "transient_error"],
      ["standard", "success"],
    ]);
  });

  it("routing off uses the employee's configured tier", async () => {
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const orch = new Orchestrator({ store, adapter: new MockAdapter({ now: () => clock.now() }), dataDir: tmp(), routing: false });
    const repo = store.forCompany(store.createCompany({ slug: "x-co", name: "X", mission: "", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 50_000 } }).id);
    const e = repo.createEmployee(CreateEmployeeSchema.parse({ name: "E", role: "Writer", persona, sprite, modelPolicy: { tier: "standard" } }));
    repo.createTask(CreateTaskSchema.parse({ title: "Tag", spec: "", assigneeId: e.id }));
    await orch.runUntilIdle();
    expect(repo.listRuns()[0]!.tier).toBe("standard");
  });
});

describe("compaction", () => {
  it("writes a versioned rolling summary after N runs, and prompts stay bounded however long the history", async () => {
    const { orch, repo, nia, task, store } = setup({ compaction: { everyRuns: 3, everyTokens: 1_000_000, maxChars: 1500 } });
    for (let i = 0; i < 12; i++) {
      task(`Copy batch ${i}`, `${LONG} Batch ${i}.`);
      await orch.runUntilIdle();
    }
    const score = scoreFor(store, repo.companyId);
    const sums = score.listSummaries(nia.id);
    expect(sums.map((x) => x.version)).toEqual([4, 3, 2, 1]);
    expect(sums[0]!.runCount).toBe(12);
    expect(sums[0]!.content.length).toBeLessThanOrEqual(1500);
    const routed = store.listEvents({ companyId: repo.companyId, limit: 1000 }).filter((e) => e.type === "run.routed");
    const ctx = routed.map((e) => Number(e.data.contextChars));
    const max = DEFAULT_BOUNDS.summaryChars + DEFAULT_BOUNDS.maxItems * DEFAULT_BOUNDS.itemChars + DEFAULT_BOUNDS.handoffChars;
    expect(Math.max(...ctx)).toBeLessThanOrEqual(max);
    expect(ctx[ctx.length - 1]).toBeGreaterThan(0); // the summary is used
    // compaction savings grow with history while the actual prompt does not
    const runs = repo.runsSince(nia.id, null); // insertion order (FakeClock: equal timestamps)
    expect(runs[11]!.compactionSavedEst!).toBeGreaterThan(runs[1]!.compactionSavedEst!);
    const prompt = routed.map((e) => Number(e.data.promptChars));
    expect(prompt[11]! - prompt[0]!).toBeLessThan(max);
  });

  it("also triggers on tokens", async () => {
    const { orch, repo, nia, task, store } = setup({ compaction: { everyRuns: 100, everyTokens: 1, maxChars: 1500 } });
    task("Copy", LONG);
    await orch.runUntilIdle();
    expect(scoreFor(store, repo.companyId).listSummaries(nia.id)).toHaveLength(1);
  });
});

describe("batching", () => {
  it("merges small light tasks of one employee into one turn (mock), splitting usage", async () => {
    const adapter = new MockAdapter();
    let calls = 0;
    const run = adapter.run.bind(adapter);
    adapter.run = (r, e, s) => (calls++, run(r, e, s));
    const { orch, repo, task } = setup({ batching: true, adapter });
    const ts = [task("Tag leads A", "a"), task("Tag leads B", "b"), task("Tag leads C", "c"), task("Tag leads D", "d")];
    await orch.runUntilIdle();
    expect(ts.every((t) => repo.getTask(t.id)!.state === "done")).toBe(true);
    const batchIds = ts.map((t) => repo.listRuns({ taskId: t.id })[0]!.batchId);
    expect(calls).toBe(2); // one turn for 3 tasks + one for the 4th (max 3 per batch; claim order among equal tasks is not fixed)
    const ids = batchIds.filter(Boolean);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(batchIds.filter((b) => b === null)).toHaveLength(1);
  });
  it("is off by default (live)", async () => {
    const { orch, repo, task } = setup();
    task("Tag A", "a");
    task("Tag B", "b");
    await orch.runUntilIdle();
    expect(repo.listRuns().every((r) => r.batchId === null)).toBe(true);
  });
});

describe("memory proposals from run output", () => {
  class ProposingMock extends MockAdapter {
    extra = "";
    override async run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
      const r = await super.run(req, onEvent, signal);
      return { ...r, output: `${r.output}\n${this.extra}` };
    }
  }
  it("claims are quote-checked, decisions go to the inbox for the owner", async () => {
    const adapter = new ProposingMock();
    const { orch, repo, task, store } = setup({ adapter });
    const score = scoreFor(store, repo.companyId);
    const src = score.addSource({ kind: "file", title: "brief", uri: null, content: "Budget split: Meta 60%, Google 40%." }, { type: "human", id: "owner" }).source;
    adapter.extra = "```covenant-memory\n" + JSON.stringify([{ type: "claim", claim: { text: "Meta majority", sourceId: src.id, quote: "Meta 60%" } }, { type: "decision", decision: { title: "Meta first", selectedOption: "Meta week 1", rationale: "Audience" } }]) + "\n```";
    task("Copy", LONG);
    await orch.runUntilIdle();
    expect(score.listClaims()).toHaveLength(1);
    const d = score.listDecisions()[0]!;
    expect(d.status).toBe("proposed");
    expect(store.inbox().some((a) => a.payload.decisionId === d.id)).toBe(true);
    // the next prompt for a related task carries the verified claim as top-k context
    adapter.extra = "";
    task("Meta budget headlines", LONG);
    await orch.runUntilIdle();
    const routed = store.listEvents({ companyId: repo.companyId, limit: 1000 }).filter((e) => e.type === "run.routed");
    expect(Number(routed[routed.length - 1]!.data.contextChars)).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ live path (fake app-server)

async function liveRuntime(childEnv: Record<string, string> = {}) {
  const dataDir = tmp();
  const rt = createRuntime({ dataDir, dbFile: ":memory:", env: { COVENANT_HQ_TIER_LIGHT: "", GUILDHOUSE_ALLOW_LIVE: "false" }, transport: "codex", codex: { spawn: fakeAppServerSpawn(), childEnv, turnTimeoutMs: 5000 }, orchestrator: { backoffBaseMs: 1000 } });
  runtimes.push(rt);
  const c = rt.store.createCompany({ slug: "lumen", name: "Lumen", mission: "", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 50_000 } });
  const repo = rt.store.forCompany(c.id);
  const emp = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Copywriter", persona, sprite }));
  return { rt, repo, emp, task: (title: string, spec: string) => repo.createTask(CreateTaskSchema.parse({ title, spec, assigneeId: emp.id })).task };
}
const waitFor = async (fn: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const runUntil = async (rt: Runtime, repo: CompanyRepo, id: string, states: string[]) => {
  await rt.orchestrator.tick();
  await rt.orchestrator.drain();
  await waitFor(() => states.includes(repo.getTask(id)!.state));
};

describe("live mode via the fake app-server", () => {
  it("switch on: reported usage, reported limit snapshots, tier models from model/list, batching off", async () => {
    const { rt, repo, task } = await liveRuntime();
    const st = (await rt.live.setEnabled(true)) as { active: boolean; account: { planType: string } };
    expect(st).toMatchObject({ active: true, account: { planType: "plus", signedIn: true } });
    expect(rt.orchestrator.batching).toBe(false);
    expect(rt.store.latestLimitSnapshots("codex-app-server").map((s) => [s.window, s.usedPct, s.source])).toEqual([
      ["5h", 12, "reported"],
      ["weekly", 4, "reported"],
    ]);
    const t = task("Tag leads", "short");
    await runUntil(rt, repo, t.id, ["done"]);
    const r = repo.listRuns({ taskId: t.id })[0]!;
    expect(r).toMatchObject({ adapter: "codex-app-server", model: "gpt-fixture-5-mini", tier: "light", usageSource: "reported", tokensIn: 1200, tokensCached: 800 });
    await waitFor(() => rt.store.latestLimitSnapshots("codex-app-server").find((s) => s.window === "5h")!.usedPct === 15);
  });

  it("usage-limit error → task queued until resets_at, no attempt burned, plan paused", async () => {
    const { rt, repo, task } = await liveRuntime();
    await rt.live.setEnabled(true);
    const t = task("Tag leads", "fake:limit");
    await runUntil(rt, repo, t.id, ["queued"]);
    const cur = repo.getTask(t.id)!;
    expect(cur.attempts).toBe(0);
    expect(Date.parse(cur.notBefore!)).toBeGreaterThan(Date.now()); // the reported 5h reset (fake: ~3 h ahead)
    expect(cur.stateReason).toMatch(/usage limit reached/);
    expect(rt.store.latestLimitSnapshots("codex-app-server").find((s) => s.window === "5h")!.usedPct).toBe(100);
    expect(await rt.orchestrator.tick()).toBe(0); // nothing re-runs before the reset
  });

  it("transient error → backoff (queued with not_before in the future, attempt counted)", async () => {
    const { rt, repo, task } = await liveRuntime();
    await rt.live.setEnabled(true);
    const t = task("Tag leads", "fake:transient");
    await runUntil(rt, repo, t.id, ["queued"]);
    const cur = repo.getTask(t.id)!;
    expect(cur.attempts).toBe(1);
    expect(Date.parse(cur.notBefore!)).toBeGreaterThan(Date.now());
    expect(cur.stateReason).toMatch(/transient error, retry 2\/3/);
  });

  it("cancel kills the running turn", async () => {
    const { rt, repo, task } = await liveRuntime();
    await rt.live.setEnabled(true);
    const t = task("Tag leads", "fake:hang");
    void rt.orchestrator.tick();
    await waitFor(() => repo.getTask(t.id)!.state === "running" && repo.listRuns({ taskId: t.id }).length === 1);
    await new Promise((r) => setTimeout(r, 100));
    rt.orchestrator.cancelTask(repo, t.id);
    await rt.orchestrator.drain();
    await waitFor(() => repo.getTask(t.id)!.state === "cancelled");
    expect(repo.listRuns({ taskId: t.id })[0]!.outcome).toBe("transient_error");
  });

  it("not signed in: live mode refuses to switch on and says `codex login`", async () => {
    const { rt } = await liveRuntime({ FAKE_CODEX_ACCOUNT: "signed_out" });
    const st = (await rt.live.status()) as { canEnable: boolean; reason: string };
    expect(st.canEnable).toBe(false);
    expect(st.reason).toMatch(/codex login/);
    await expect(rt.live.setEnabled(true)).rejects.toThrow(/codex login/);
    expect(rt.orchestrator.adapter.id).toBe("mock");
  });

  it("without ALLOW_LIVE and no injected fake, live is not allowed at all", async () => {
    const rt = createRuntime({ dataDir: tmp(), dbFile: ":memory:", env: {} });
    runtimes.push(rt);
    expect(rt.live.allowed).toBe(false);
    expect(rt.getCodex()).toBeNull();
    expect(await rt.live.status()).toMatchObject({ allowed: false, active: false });
  });
});


describe("API adapter dollar metering (prices table)", () => {
  it("records cost_usd from the prices table with cached input at the cached rate", async () => {
    const { OpenAICompatibleAdapter } = await import("@covenant-hq/adapters");
    const clock = new FakeClock();
    const store = memoryStore(clock);
    const body = { model: "deepseek-chat", choices: [{ finish_reason: "stop", message: { content: "ok" } }], usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 600 } };
    const adapter = new OpenAICompatibleAdapter({ baseUrl: "http://127.0.0.1:9", apiKey: "k", models: { default: "deepseek-chat" }, fetch: (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch });
    // fictional prices (USD per 1M tokens) — real ones are entered by the owner
    store.upsertPrice({ model: "deepseek-chat", version: 1, inPerMtok: 1, outPerMtok: 2, cachedPerMtok: 0.1, effectiveFrom: "2026-01-01T00:00:00.000Z" });
    const orch = new Orchestrator({ store, adapter, dataDir: tmp() });
    const repo = store.forCompany(store.createCompany({ slug: "api-co", name: "API", mission: "", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 50_000 } }).id);
    const e = repo.createEmployee(CreateEmployeeSchema.parse({ name: "E", role: "Writer", persona, sprite }));
    repo.createTask(CreateTaskSchema.parse({ title: "Tag", spec: "", assigneeId: e.id }));
    await orch.runUntilIdle();
    // 400 uncached × $1 + 600 cached × $0.1 + 200 out × $2 per 1M = $0.00086
    expect(repo.listRuns()[0]).toMatchObject({ costUsd: 0.00086, usageSource: "reported", tokensCached: 600 });
  });
});
