// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2d: what happens to a task whose answer hits the output ceiling. Fakes only (in-process OpenAI fake).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CreateEmployeeSchema, CreateTaskSchema } from "@covenant-hq/core";
import { createFakeLiveRuntime, type FakeLiveOptions } from "./live-tools.js";
import { decideBlockedTaskById } from "./org.js";
import type { Runtime } from "./runtime.js";

const dirs: string[] = [];
const rts: Runtime[] = [];
afterEach(async () => {
  await Promise.all(rts.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(o: FakeLiveOptions = {}, tokenCap?: number) {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-m2d-"));
  dirs.push(dataDir);
  const rt = await createFakeLiveRuntime("chatgpt-direct", dataDir, ":memory:", { models: [{ slug: "gpt-solo", visibility: "list" }], turnTimeoutMs: 3000, env: { COVENANT_HQ_EFFORT: "tier" }, ...o });
  rts.push(rt);
  await rt.live.setEnabled(true);
  const c = rt.store.createCompany({ slug: "acme", name: "Acme", mission: "Ads", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 500_000 } });
  const repo = rt.store.forCompany(c.id);
  const persona = { voice: "warm", values: "honest", dont: "exaggerate" };
  const nia = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Copywriter", persona, sprite: { shirt: "#123456", hair: "#000000", skin: "#c0a080" } }));
  const { task } = repo.createTask(CreateTaskSchema.parse({ title: "Draft the launch post", spec: "Write the full launch post for the spring campaign, with three angles and a call to action for each.", assigneeId: nia.id, ...(tokenCap ? { tokenCap } : {}) }));
  const turns = () => rt.fake!.state.requests.filter((q) => q.path === "/responses").map((q) => q.body!);
  return { rt, repo, task, turns, fake: rt.fake! };
}

describe("cut-off answers", () => {
  it("one continuation finishes it: partial resent, half the ceiling, low effort, one run, both turns' tokens, not in saved", async () => {
    const { rt, repo, task, turns, fake } = await setup();
    fake.setScenario("long");
    await rt.orchestrator.runUntilIdle();
    expect(repo.getTask(task.id)!.state).toBe("done");
    const [first, second] = turns();
    expect(turns()).toHaveLength(2);
    expect(second!.max_output_tokens).toBe(Math.ceil((first!.max_output_tokens as number) / 2));
    expect(second!.reasoning).toEqual({ effort: "low" });
    expect(second!.instructions).toBe(first!.instructions);
    expect(JSON.stringify(second!.input)).toContain("partial answer");
    const runs = repo.listRuns({ taskId: task.id });
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run).toMatchObject({ outcome: "success", truncation: "continued" });
    expect(run.output).toMatch(/^partial answer[\s\S]*\[fake-responses\] answer/);
    expect(run.output).not.toContain("thinking out loud");
    expect(run.tokensOut).toBeGreaterThan(first!.max_output_tokens as number);
    expect(run.tokensReasoning).toBeGreaterThan(0);
    const s = repo.savingsSum();
    expect(s).toMatchObject({ runs: 0, actualTokens: 0, baselineTokens: 0, truncation: { continued: 1, flagged: 0, tokens: run.tokensIn + run.tokensOut } });
    expect(s.byTier[0]).toMatchObject({ tokensOut: run.tokensOut, tokensReasoning: run.tokensReasoning });
    expect(repo.usageSum({}).total).toBe(run.tokensIn + run.tokensOut);
  });

  it("the continuation is cut off too: stop after one, flag for review, keep the partial, no third turn", async () => {
    const { rt, repo, task, turns, fake } = await setup();
    fake.setScenario("long_always");
    await rt.orchestrator.runUntilIdle();
    expect(turns()).toHaveLength(2);
    const t = repo.getTask(task.id)!;
    expect(t.state).toBe("blocked");
    expect(t.stateReason).toMatch(/cut off at the output limit: the continuation was cut off too/);
    const run = repo.listRuns({ taskId: task.id })[0]!;
    expect(run).toMatchObject({ outcome: "truncated", truncation: "flagged" });
    expect(run.output).toContain("partial answer");
    expect(repo.savingsSum()).toMatchObject({ runs: 0, truncation: { continued: 0, flagged: 1 } });
    expect(repo.listApprovals({ status: "pending", kind: "decision" }).map((a) => a.payload.cause)).toEqual(["truncated"]);
    expect(repo.getEmployee(task.assigneeId!)!.status).toBe("blocked");
  });

  it("no text at all (reasoning used the limit): no continuation, flagged at once", async () => {
    const { rt, repo, task, turns, fake } = await setup();
    fake.setScenario("reasoning_only");
    await rt.orchestrator.runUntilIdle();
    expect(turns()).toHaveLength(1);
    expect(repo.getTask(task.id)!).toMatchObject({ state: "blocked", stateReason: expect.stringMatching(/no text to continue/) });
  });

  it("approving a flagged task runs it again with no budget, so it is not cut off the same way", async () => {
    const { rt, repo, task, turns, fake } = await setup();
    fake.setScenario("long_always");
    await rt.orchestrator.runUntilIdle();
    fake.setScenario("ok");
    decideBlockedTaskById(repo, task.id, "unblock", "go on", { type: "human", id: "owner" });
    await rt.orchestrator.runUntilIdle();
    expect(repo.getTask(task.id)!.state).toBe("done");
    const last = turns().at(-1)!;
    expect(last.max_output_tokens).toBeUndefined();
    expect(JSON.stringify(last.input)).not.toContain("ceiling, not a target");
    expect(repo.listRuns({ taskId: task.id }).find((r) => r.outcome === "success")!.answerBudgetTokens).toBeNull();
  });

  it("a task token cap too small for a continuation: no second turn, flagged", async () => {
    const { rt, repo, task, turns, fake } = await setup({}, 3000);
    fake.setScenario("long");
    await rt.orchestrator.runUntilIdle();
    expect(turns()).toHaveLength(1);
    expect(repo.getTask(task.id)!).toMatchObject({ state: "blocked", stateReason: expect.stringMatching(/token cap 3000/) });
  });

  it("a usage limit on the continuation pauses dispatch and the first turn's tokens stay counted", async () => {
    const { rt, repo, task, turns, fake } = await setup();
    fake.setScenario("long");
    const real = fake.state.requests;
    let calls = 0;
    const push = real.push.bind(real);
    real.push = (...items) => {
      if (items[0]?.path === "/responses" && ++calls === 1) queueMicrotask(() => fake.setScenario("usage_limit"));
      return push(...items);
    };
    await rt.orchestrator.runUntilIdle();
    expect(turns()).toHaveLength(2);
    expect(rt.orchestrator.usageLimitPause).not.toBeNull();
    expect(repo.getTask(task.id)!.state).toBe("queued");
    const run = repo.listRuns({ taskId: task.id })[0]!;
    expect(run.outcome).toBe("limit_reached");
    expect(run.tokensOut).toBe(turns()[0]!.max_output_tokens);
  });

  it("without a ceiling nothing is cut off, and an ordinary run records effort, budget and reasoning", async () => {
    const { rt, repo, task } = await setup();
    await rt.orchestrator.runUntilIdle();
    const run = repo.listRuns({ taskId: task.id })[0]!;
    expect(run).toMatchObject({ outcome: "success", truncation: null, effort: "medium", answerBudgetTokens: 1600, tokensReasoning: 120 });
    expect(repo.savingsSum().runs).toBe(1);
  });

  it("a refused effort: the run records no effort, and the rejection survives a new plan", async () => {
    const { rt, repo, task } = await setup({ rejectEfforts: ["medium"] });
    await rt.orchestrator.runUntilIdle();
    expect(repo.listRuns({ taskId: task.id })[0]).toMatchObject({ outcome: "success", effort: null });
    await rt.live.setEnabled(false);
    await rt.live.setEnabled(true);
    expect(rt.orchestrator.outputPlan!.standard).toMatchObject({ effort: null, effortRejected: "medium" });
  });

  it("a refusal older than a week is tried again", async () => {
    const { rt } = await setup();
    rt.store.recordEffortRejection("gpt-solo", "high", "no");
    rt.db.sqlite.prepare("UPDATE effort_rejections SET rejected_at = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString());
    expect(rt.store.effortRejections()).toEqual([]);
  });

  it("the /api/usage and /api/live payloads carry the plan per tier", async () => {
    const { rt } = await setup();
    const plan = { effortSupported: true, outputPlan: { strong: { model: "gpt-solo", effort: "high", answerTokens: 3000 } } };
    expect(await rt.live.status()).toMatchObject(plan);
    const res = await rt.app.request("http://127.0.0.1:4317/api/usage", { headers: { host: "127.0.0.1:4317", "x-covenant-token": rt.uiToken } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(plan);
  });
});
