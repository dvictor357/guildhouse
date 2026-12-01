// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// live:check and live:g2 for both transports against the fakes (never a real account).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EFFORT_PROBE_TASKS, probeAnswerCorrect } from "@covenant-hq/adapters";
import { LUMEN_COMPANY } from "@covenant-hq/core";
import { compareG2, createFakeLiveRuntime, formatEffortProbe, formatG2, formatLiveCheck, liveCheck, parseG2Report, probeEfforts, runG2, type FakeLiveOptions } from "./live-tools.js";
import { createRuntime, type Runtime } from "./runtime.js";

const dirs: string[] = [];
const rts: Runtime[] = [];
afterEach(async () => {
  await Promise.all(rts.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function rt(transport: "codex" | "chatgpt-direct", o: FakeLiveOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-g2-"));
  dirs.push(dataDir);
  const r = await createFakeLiveRuntime(transport, dataDir, ":memory:", { turnTimeoutMs: 5000, ...o });
  rts.push(r);
  return r;
}
const BIG = 10_000_000;

describe("live:check (fake)", () => {
  it("codex: signed in, plan type, windows, model per tier; no account identifiers", async () => {
    const r = await liveCheck(await rt("codex"), { versionCommand: [process.execPath, "--version"] });
    expect(r.codexVersion).toMatch(/^v\d+/);
    expect(r.account).toMatchObject({ signedIn: true, planType: "plus" });
    expect(r.windows.map((w) => w.window)).toEqual(["5h", "weekly"]);
    expect(r.tierModels).toEqual({ light: "gpt-fixture-5-mini", standard: "gpt-fixture-5", strong: "gpt-fixture-5" });
    const text = formatLiveCheck(r);
    expect(text).toMatch(/signed in\s+: yes/);
    expect(text).toMatch(/WARNING\s+: tier routing partly inactive: standard and strong both on gpt-fixture-5/);
    expect(text).not.toMatch(/example\.invalid|acct_/);
  });
  it("codex signed out → says `codex login`, no windows", async () => {
    const r = await liveCheck(await rt("codex", { codexEnv: { FAKE_CODEX_ACCOUNT: "signed_out" } }), { versionCommand: null });
    expect(r.account.signedIn).toBe(false);
    expect(r.windows).toEqual([]);
    expect(formatLiveCheck(r)).toMatch(/codex login/);
  });
  it("chatgpt-direct: signed in with plan usage, models + tiers, 5h not reported, no tokens printed, no inference", async () => {
    const r0 = await rt("chatgpt-direct");
    const r = await liveCheck(r0);
    expect(r.signIn).toMatchObject({ connected: true, planEnabled: true });
    expect(r.tierModels).toEqual({ light: "gpt-fake-6-mini", standard: "gpt-fake-6", strong: "gpt-fake-6-pro" });
    expect(r.tierWarning).toBeNull();
    const text = formatLiveCheck(r);
    expect(text).toMatch(/5h window\s+: not reported \(see ChatGPT settings → Usage: https:\/\/chatgpt\.com\/settings\/usage\)/);
    expect(text).toMatch(/tier strong\s+: gpt-fake-6-pro/);
    for (const secret of r0.fake!.issuedSecrets()) expect(text).not.toContain(secret);
    expect(r0.fake!.state.requests.filter((q) => q.path === "/responses")).toHaveLength(0);
  });
});

describe("live:g2 (fake)", () => {
  it("chatgpt-direct: 7/7 done, a line per task, same-transport baseline, no assumed codex overhead", async () => {
    const r = await rt("chatgpt-direct");
    const lines: string[] = [];
    const report = await runG2(r, { budgetTokens: BIG, probeOverhead: true, log: (l) => lines.push(l) });
    expect(report.stoppedBy).toBe("done");
    expect(report.tasks).toMatchObject({ total: 7, done: 7 });
    expect(report.perTask).toHaveLength(7);
    expect(lines.filter((l) => /^task done: .+ · (light|standard|strong) · gpt-fake-6[-a-z]* · in \d+ \/ out \d+ \/ cached \d+ \/ reasoning \d+ · effort (default|low|medium|high)$/.test(l))).toHaveLength(7);
    expect(Math.abs(report.overhead.measuredPerTurn!)).toBeLessThanOrEqual(50);
    expect(report.transportComparison).toBeNull();
    expect(report.baseline.baselineInvalid).toBe(false);
    expect(report.baseline.baselineTokens).toBeGreaterThanOrEqual(report.baseline.actualTokens);
    // Without the assumed 18k codex overhead, "saved" is exactly compaction (+ batching, off for live).
    const b = report.baseline;
    expect(b.routingSaved).toBe(0);
    expect(b.savedTokens).toBe(b.compactionSaved);
    expect(report.baseline.cachedTokens).toBe(0); // the Lumen prefix is below the 1024-token cache minimum
    expect(report.window).toMatchObject({ reported: false, usedPct: null });
    const text = formatG2(report);
    expect(text).toMatch(/baseline = same transport, every task on the strong tier/);
    expect(text).toMatch(/overhead \/ turn : ~0 tok \(measured -?\d+, within the chars\/4 estimate's error\)/);
    expect(text).toMatch(/vs codex app-server: no measured codex overhead in this data dir/);
    expect(text).toMatch(/routing\s+—\s+—\s+not measurable in tokens/);
    expect(text).not.toMatch(/overhead avoided|BASELINE INVALID/);
  });

  it("chatgpt-direct with one model for every tier: routing saves 0; --codex-overhead shows a separate comparison", async () => {
    const r = await rt("chatgpt-direct", { models: [{ slug: "gpt-6.1-sol", visibility: "list" }] });
    const report = await runG2(r, { budgetTokens: BIG, codexOverhead: 18_400 });
    expect(report.stoppedBy).toBe("done");
    expect(report.baseline).toMatchObject({ routingSaved: 0, routingInactive: true, baselineInvalid: false });
    expect(report.transportComparison).toMatchObject({ against: "codex-app-server", perTurn: 18_400, source: "manual", runs: 7 });
    expect(report.transportComparison!.extraTokens).toBe(7 * 18_400);
    // Same model, same transport: the all-strong baseline differs from actual only by compaction + chars/4 error.
    expect(Math.abs(report.baseline.savedTokens - report.baseline.compactionSaved)).toBeLessThanOrEqual(7 * 20);
    const text = formatG2(report);
    expect(text).toMatch(/routing\s+—\s+—\s+all tiers on one model: nothing routed/);
    expect(text).toMatch(/vs codex-app-server\s+: its 18400 tok\/turn overhead \(manual\) would have added 128800 tok over 7 turns — a separate comparison, not in "saved"/);
  });

  it("codex: overhead measured (~18k/turn), no transport saving claimed, baseline still ≥ actual", async () => {
    const report = await runG2(await rt("codex"), { budgetTokens: BIG, probeOverhead: true });
    expect(report.stoppedBy).toBe("done");
    expect(report.tasks.done).toBe(7);
    expect(report.overhead.measuredPerTurn).toBeGreaterThanOrEqual(17_990);
    expect(report.transportComparison).toBeNull();
    expect(report.baseline.baselineInvalid).toBe(false);
    expect(report.baseline.cachedTokens).toBeGreaterThan(0); // Codex instructions + prefix ≥ 1024 tokens
    expect(formatG2(report)).not.toMatch(/vs codex/);
    expect(report.window).toMatchObject({ reported: true, before: 15, after: 36, usedPct: 21, source: "reported" }); // the probe turn took 12 → 15
  });

  it("budget_cap: stops before the next task would pass --budget-tokens", async () => {
    const report = await runG2(await rt("codex"), { budgetTokens: 60_000, probeOverhead: true });
    expect(report.stoppedBy).toBe("budget_cap");
    expect(report.budget.usedTokens).toBeLessThanOrEqual(60_000);
    expect(report.tasks.done).toBeGreaterThan(0);
    expect(report.tasks.done).toBeLessThan(7);
    expect(report.stopDetail).toMatch(/would pass the token budget/);
  });

  it("window_cap on reported codex windows: interrupts and dispatches nothing more", async () => {
    const r = await rt("codex", { codexEnv: { FAKE_CODEX_PCT_STEP: "10" } });
    const lines: string[] = [];
    const report = await runG2(r, { budgetTokens: BIG, log: (l) => lines.push(l) });
    expect(report.stoppedBy).toBe("window_cap");
    expect(report.window.usedPct).toBe(30);
    expect(r.store.forCompany(r.store.getCompanyBySlug("lumen-ads-g2")!.id).listRuns()).toHaveLength(3);
    expect(report.tasks.other.some((t) => t.state === "queued")).toBe(true);
    expect(lines.some((l) => /hard stop: 5h window at 42%/.test(l))).toBe(true);
  });

  it("window_cap on undocumented chatgpt headers, labelled header-undocumented", async () => {
    const report = await runG2(await rt("chatgpt-direct", { usageHeaders: true, startPct: 10, pctStep: 10 }), { budgetTokens: BIG });
    expect(report.stoppedBy).toBe("window_cap");
    expect(report.window).toMatchObject({ reported: true, source: "header-undocumented", before: 20, usedPct: 30 });
  });

  it("usage_limit: stops, task re-queued with no attempt used and no inferred reset", async () => {
    const r = await rt("chatgpt-direct");
    r.fake!.setScenario("usage_limit");
    const report = await runG2(r, { budgetTokens: BIG });
    expect(report.stoppedBy).toBe("usage_limit");
    expect(report.stopDetail).toMatch(/chatgpt\.com\/settings\/usage/);
    const repo = r.store.forCompany(r.store.getCompanyBySlug("lumen-ads-g2")!.id);
    const t = repo.listTasks().find((x) => x.stateReason?.includes("usage limit"))!;
    expect(t).toMatchObject({ state: "queued", attempts: 0, notBefore: null });
    expect(r.store.latestLimitSnapshots("chatgpt-direct")).toEqual([]); // nothing invented
    expect(await r.orchestrator.tick()).toBe(0); // paused until the owner resumes
  });

  it("guard_blocked: exits within 10 s when the limit guard blocks every remaining task", async () => {
    const r = await rt("codex", { codexEnv: { FAKE_CODEX_START_PCT: "85", FAKE_CODEX_PCT_STEP: "0" } });
    const lines: string[] = [];
    const t0 = Date.now();
    const report = await runG2(r, { budgetTokens: BIG, log: (l) => lines.push(l) });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(report.stoppedBy).toBe("guard_blocked");
    expect(report.tasks.done).toBe(1); // the one high-priority task still runs at ≥ 80%
    expect(lines.some((l) => /^blocked by limit guard: 5h window at 85% \(≥ 80%\): only high-priority tasks run$/.test(l))).toBe(true);
  });

  it("--slug auto-suffixes when the company exists", async () => {
    const r = await rt("chatgpt-direct");
    r.store.createCompany({ ...LUMEN_COMPANY, slug: "lumen-ads-g2" });
    const report = await runG2(r, { budgetTokens: BIG });
    expect(report.companySlug).toBe("lumen-ads-g2-2");
  });
});

describe("live:probe-effort (fake)", () => {
  it("reasoning task (default): tokens scale with effort, a rejected effort is named, nothing stored", async () => {
    const r = await rt("chatgpt-direct", { rejectEfforts: ["minimal"] });
    const p = await probeEfforts(r, { efforts: ["minimal", "low", "medium", "high"] });
    expect(p).toMatchObject({ model: "gpt-fake-6", task: "reasoning", repeat: 1 });
    expect(p.rows.map((x) => [x.effort, x.accepted, x.tokensReasoning, x.correct])).toEqual([
      ["minimal", false, null, 0],
      ["low", true, 80, 1],
      ["medium", true, 480, 1],
      ["high", true, 1600, 1],
    ]);
    expect(p.rows[0]!.error).toMatch(/does not accept reasoning effort "minimal"/);
    expect(p.rows[3]!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(r.store.listCompanies()).toHaveLength(0);
    expect(r.db.sqlite.prepare("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 0 });
    expect(r.db.sqlite.prepare("SELECT count(*) AS n FROM effort_rejections").get()).toEqual({ n: 0 });
    const text = formatEffortProbe(p);
    expect(text).toMatch(/^model: gpt-fake-6 · task: reasoning/);
    expect(text).toMatch(/high\s+yes\s+\d+\s+\d+\s+1600\s+yes\s+\d+/);
    for (const s of r.fake!.issuedSecrets()) expect(text).not.toContain(s);
  });
  it("ack task: no reasoning at any effort, and the output says it proves acceptance only", async () => {
    const p = await probeEfforts(await rt("chatgpt-direct"), { task: "ack" });
    expect(p.rows.map((x) => [x.accepted, x.tokensOut, x.tokensReasoning, x.correct])).toEqual([
      [true, 5, 0, 1],
      [true, 5, 0, 1],
      [true, 5, 0, 1],
    ]);
    expect(formatEffortProbe(p)).toMatch(/proves acceptance only/);
  });
  it("--repeat averages and counts correct answers; a wrong answer is reported as wrong", async () => {
    const r = await rt("chatgpt-direct", { openai: { wrongAnswerEfforts: ["low"] } });
    const p = await probeEfforts(r, { efforts: ["low", "high"], repeat: 3 });
    expect(p.rows.map((x) => [x.effort, x.runs, x.correct])).toEqual([
      ["low", 3, 0],
      ["high", 3, 3],
    ]);
    expect(r.fake!.state.requests.filter((q) => q.path === "/responses")).toHaveLength(6);
    expect(formatEffortProbe(p)).toMatch(/low\s+yes.*0\/3/);
    expect(formatEffortProbe(await probeEfforts(r, { efforts: ["low"] }))).toMatch(/low\s+yes\s+\d+\s+\d+\s+\d+\s+no/);
  });
  it("a failure that is not a rejection is not reported as `not accepted`; a usage limit stops the probe", async () => {
    const r = await rt("chatgpt-direct");
    r.fake!.setScenario("usage_limit");
    const p = await probeEfforts(r);
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0]).toMatchObject({ effort: "low", accepted: null, runs: 0 });
    expect(formatEffortProbe(p)).toMatch(/low\s+error/);
  });
  it("the reasoning prompt's expected answer is right, and the first CRT solutions are not", () => {
    const fits = (n: number) => n % 7 === 3 && n % 11 === 5 && n % 13 === 2 && [...String(n)].reduce((a, d) => a + Number(d), 0) % 5 === 0;
    let n = 1;
    while (!fits(n)) n++;
    expect(String(n)).toBe(EFFORT_PROBE_TASKS.reasoning.expected);
    expect(probeAnswerCorrect("reasoning", "808 fails.\nANSWER: 808\nANSWER: 4,812")).toBe(true);
    expect(probeAnswerCorrect("reasoning", "4812 is tempting\nANSWER: 808")).toBe(false);
    expect(probeAnswerCorrect("reasoning", "4812")).toBe(false);
    expect(probeAnswerCorrect("ack", " OK.\n")).toBe(true);
  });
  it("refuses on the codex transport", async () => {
    await expect(probeEfforts(await rt("codex"))).rejects.toThrow(/chatgpt-direct/);
  });
});

const ONE_MODEL = [{ slug: "gpt-solo", display_name: "Solo", visibility: "list" }];
const TIER_EFFORT = { COVENANT_HQ_EFFORT: "tier" };

describe("live:check / live:g2 output levers (fake)", () => {
  it("effort is off by default, even on one model and with a pin; the answer budget stays on", async () => {
    const r = await rt("chatgpt-direct", { models: ONE_MODEL, env: { COVENANT_HQ_TIER_STRONG_EFFORT: "high" } });
    const check = await liveCheck(r);
    expect(formatLiveCheck(check)).toMatch(/tier strong\s+: gpt-solo · effort model default · answer ≤3000 tok/);
    const a = await runG2(r, { budgetTokens: BIG });
    expect(a.stoppedBy).toBe("done");
    expect(a.output).toMatchObject({ effortMode: "off", answerBudget: "on" });
    const sent = r.fake!.state.requests.filter((q) => q.path === "/responses").map((q) => q.body!);
    expect(sent.some((b) => "reasoning" in b)).toBe(false);
    expect(sent.every((b) => typeof b.max_output_tokens === "number")).toBe(true);
  });

  it("live:check shows model + effort per tier: one model → the mapping; distinct models → unset; codex → n/a", async () => {
    const one = await liveCheck(await rt("chatgpt-direct", { models: ONE_MODEL, env: TIER_EFFORT }));
    expect(["light", "standard", "strong"].map((t) => one.outputPlan![t as "light"].effort)).toEqual(["low", "medium", "high"]);
    expect(formatLiveCheck(one)).toMatch(/tier strong\s+: gpt-solo · effort high · answer ≤3000 tok, ceiling 11942/);
    const many = await liveCheck(await rt("chatgpt-direct"));
    expect(formatLiveCheck(many)).toMatch(/tier light\s+: gpt-fake-6-mini · effort model default/);
    const codex = await liveCheck(await rt("codex"), { versionCommand: null });
    expect(formatLiveCheck(codex)).toMatch(/tier light\s+: gpt-fixture-5-mini · effort n\/a on this transport · answer ≤800 tok \(prompt only\)/);
  });

  it("--effort=tier --answer-budget=on: sends both, reports output and reasoning per tier, and claims none of it as saved", async () => {
    const on = await rt("chatgpt-direct", { models: ONE_MODEL });
    const a = await runG2(on, { budgetTokens: BIG, effort: "tier", answerBudget: "on" });
    expect(a.stoppedBy).toBe("done");
    const sent = on.fake!.state.requests.filter((q) => q.path === "/responses").map((q) => q.body!);
    expect(new Set(sent.map((b) => (b.reasoning as { effort: string }).effort))).toEqual(new Set(a.perTask.map((t) => t.effort)));
    expect(sent.every((b) => typeof b.max_output_tokens === "number")).toBe(true);
    expect(JSON.stringify(sent[0]!.input)).toMatch(/This is a ceiling, not a target/);
    expect(new Set(sent.map((b) => b.instructions)).size).toBe(1); // the budget is in the body: the cached prefix stays one
    const rows = a.tokensByTier;
    expect(rows.reduce((n, t) => n + t.tokensReasoning, 0)).toBe(a.perTask.reduce((n, t) => n + (t.tokensReasoning ?? 0), 0));
    expect(a.output.tokensOut).toBe(a.perTask.reduce((n, t) => n + t.tokensOut, 0));
    const text = formatG2(a);
    expect(text).toMatch(/output levers\s+: effort=tier answer-budget=on/);
    expect(text).toMatch(/out\s+\d+ = answer\s+\d+ \+ reasoning\s+\d+/);
    expect(text).toMatch(/not in "saved"/);

    const off = await rt("chatgpt-direct", { models: ONE_MODEL });
    const b = await runG2(off, { budgetTokens: BIG, effort: "off", answerBudget: "off" });
    const sentOff = off.fake!.state.requests.filter((q) => q.path === "/responses").map((q) => q.body!);
    expect(sentOff.some((x) => "reasoning" in x || "max_output_tokens" in x)).toBe(false);
    expect(JSON.stringify(sentOff[0]!.input)).not.toMatch(/ceiling, not a target/);
    // "saved" is still the same-transport baseline: the levers move actual and baseline together.
    expect(a.baseline.baselineTokens - a.baseline.actualTokens).toBe(a.baseline.compactionSaved);
    expect(b.baseline.baselineTokens - b.baseline.actualTokens).toBe(b.baseline.compactionSaved);
    expect(a.output.tokensReasoning).not.toBe(b.output.tokensReasoning);
    expect(compareG2(a, b)).toMatch(/^vs effort=off answer-budget=off: output tok \d+ → \d+ .*a separate comparison, not in "saved"$/);
  });

  it("--effort=off beats a pin; a pin works on distinct models", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "chq-g2-"));
    dirs.push(dataDir);
    const { createFakeOpenAI, signInWithFake } = await import("@covenant-hq/adapters");
    const fake = await createFakeOpenAI();
    const r = createRuntime({ dataDir, dbFile: ":memory:", env: { COVENANT_HQ_EFFORT: "tier", COVENANT_HQ_TIER_STRONG_EFFORT: "medium" }, transport: "chatgpt-direct", log: () => {}, chatgpt: { fetch: fake.fetch, issuer: fake.issuer, apiBase: fake.apiBase } });
    rts.push(r);
    await signInWithFake(r.auth, fake);
    await r.live.setEnabled(true);
    expect(r.orchestrator.outputPlan!.strong).toMatchObject({ effort: "medium", effortSource: "pinned" });
    expect(r.orchestrator.outputPlan!.light.effort).toBeNull();
    await r.live.setEnabled(false);
    await r.live.setEnabled(true, { effort: "off" });
    expect(r.orchestrator.outputPlan!.strong.effort).toBeNull();
    await r.live.setEnabled(false);
    expect(r.orchestrator.outputPlan).toBeNull();
  });

  it("a model that rejects an effort: the turn still runs, one rejected request in total, logged once, kept across runtimes", async () => {
    const r = await rt("chatgpt-direct", { models: ONE_MODEL, env: TIER_EFFORT, openai: { rejectEfforts: ["high"], effortRejectionAsPlanError: true } });
    const logs: string[] = [];
    const a = await runG2(r, { budgetTokens: BIG, effort: "tier", answerBudget: "on", log: (l) => logs.push(l) });
    expect(a.stoppedBy).toBe("done");
    const highs = r.fake!.state.requests.filter((q) => (q.body?.reasoning as { effort?: string } | undefined)?.effort === "high");
    expect(highs).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith("effort rejected:"))).toHaveLength(1);
    expect(a.output.plan!.strong).toMatchObject({ effort: null, effortRejected: "high" });
    expect(a.perTask.filter((t) => t.tier === "strong").every((t) => t.effort === null)).toBe(true);
    expect(r.store.effortRejections()).toMatchObject([{ model: "gpt-solo", effort: "high" }]);
    expect(formatLiveCheck(await liveCheck(r))).toMatch(/tier strong\s+: gpt-solo · effort model default \(high rejected\)/);
  });

  it("every answer cut off once: continued where the task cap allows, flagged where it does not, all left out of saved", async () => {
    const r = await rt("chatgpt-direct", { models: ONE_MODEL });
    r.fake!.setScenario("long");
    const a = await runG2(r, { budgetTokens: BIG, effort: "tier", answerBudget: "on" });
    // The two strong tasks hit their full ceiling (~12k), and a continuation could pass Lumen's 20k task cap.
    expect(a.stoppedBy).toBe("blocked");
    expect(a.tasks.done).toBe(5);
    expect(a.tasks.other.map((t) => t.reason)).toEqual([expect.stringMatching(/token cap 20000/), expect.stringMatching(/token cap 20000/)]);
    expect(a.output.truncation).toMatchObject({ continued: 5, flagged: 2 });
    expect(a.output.truncation.tokens).toBe(a.budget.usedTokens);
    expect(a.baseline).toMatchObject({ baselineTokens: 0, actualTokens: 0, savedTokens: 0, baselineInvalid: false });
    expect(formatG2(a)).toMatch(/cut-off answers : 5 continued, 2 flagged for review · \d+ tok, left out of baseline, actual and saved/);
  });

  it("compareG2 refuses runs that are not the same work; parseG2Report rejects other files", () => {
    const base = { transport: "chatgpt-direct", tasks: { total: 7, done: 7, other: [] }, output: { effortMode: "off", answerBudget: "off", tokensOut: 100, tokensReasoning: 10 } } as unknown as Parameters<typeof compareG2>[0];
    expect(compareG2({ ...base, tasks: { total: 7, done: 5, other: [] } }, base)).toMatch(/not comparable \(5\/7 tasks done here, 7\/7 tasks done there\)|not comparable/);
    expect(compareG2({ ...base, transport: "codex" }, base)).toMatch(/not comparable/);
    expect(() => parseG2Report("nope", "x.json")).toThrow(/x\.json is not a G2 report/);
    expect(() => parseG2Report('{"transport":"codex","tasks":{"done":1}}', "x.json")).toThrow(/no output section/);
    expect(parseG2Report(JSON.stringify(base), "x.json").output.tokensOut).toBe(100);
  });
});
