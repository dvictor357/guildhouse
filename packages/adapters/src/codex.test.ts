// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Codex App Server adapter against the scripted fake app-server (no network, no real codex, no account).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODEX_DISABLED_FEATURES, CodexAppServerAdapter, createCodexAppServerAdapter, parseRateLimits, type CodexAdapterOptions } from "./codex.js";
import { AdapterError, type RunRequest } from "./types.js";
import { LiveAdaptersDisabledError } from "./live.js";
import { fakeAppServerSpawn } from "./testing/fake.js";

let dir: string;
let logFile: string;
let adapters: CodexAppServerAdapter[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chq-codex-test-"));
  logFile = join(dir, "log.jsonl");
});
afterEach(async () => {
  await Promise.all(adapters.map((a) => a.close()));
  adapters = [];
  rmSync(dir, { recursive: true, force: true });
});

const fakeSpawn = fakeAppServerSpawn;

function adapter(childEnv: Record<string, string> = {}, extra: Partial<CodexAdapterOptions> = {}) {
  const a = new CodexAppServerAdapter({ env: {}, spawn: fakeSpawn(), childEnv: { FAKE_CODEX_LOG: logFile, ...childEnv }, turnTimeoutMs: 5000, ...extra });
  adapters.push(a);
  return a;
}

const req = (over: Partial<RunRequest> = {}): RunRequest => ({
  runId: "run_t",
  companyId: "cmp_t",
  taskId: "tsk_t",
  employeeId: "emp_t",
  runIndex: 0,
  title: "Write headlines",
  spec: "Ten headlines",
  persona: null,
  tier: "light",
  cwd: dir,
  prompt: { prefix: "## System\nstable", body: "## Task\nTen headlines", text: "## System\nstable\n\n## Task\nTen headlines", prefixHash: "h" },
  ...over,
});
const withScenario = (s: string, over: Partial<RunRequest> = {}) => req({ ...over, prompt: { prefix: "p", body: `## Task\nfake:${s}`, text: `p\n\n## Task\nfake:${s}`, prefixHash: "h" } });

const logged = () =>
  readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("codex-app-server adapter (fake app-server)", () => {
  it("refuses to construct for real without GUILDHOUSE_ALLOW_LIVE=1", () => {
    expect(() => new CodexAppServerAdapter({ env: {} })).toThrow(LiveAdaptersDisabledError);
    expect(() => createCodexAppServerAdapter({ GUILDHOUSE_ALLOW_LIVE: "true" })).toThrow(LiveAdaptersDisabledError);
  });

  it("success: text answer, reported usage in/out/cached, read-only thread in the company cwd, tools disabled", async () => {
    const a = adapter();
    const phases: string[] = [];
    const r = await a.run(req({ model: "gpt-fixture-5-mini" }), (e) => phases.push(e.phase));
    expect(r.output).toMatch(/^\[fake-codex\] answer for gpt-fixture-5-mini\. task received$/);
    expect(r.usage).toEqual({ tokensIn: 1200, tokensOut: 450, tokensCached: 800, tokensReasoning: 50, source: "reported" });
    expect(r.model).toBe("gpt-fixture-5-mini");
    expect(phases).toEqual(["thinking", "working", "done"]);
    const [boot, ...msgs] = logged();
    const argv = (boot?.argv as string[]).join(" ");
    for (const f of CODEX_DISABLED_FEATURES) expect(argv).toContain(`--disable ${f}`);
    expect(argv).toContain("-c mcp_servers={}");
    const thread = msgs.find((m) => m.method === "thread/start")?.params as Record<string, unknown>;
    expect(thread).toMatchObject({ cwd: dir, sandbox: "read-only", ephemeral: true, approvalPolicy: "untrusted", developerInstructions: "## System\nstable" });
    const turn = msgs.find((m) => m.method === "turn/start")?.params as Record<string, unknown>;
    expect(turn.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: false });
    expect(msgs.map((m) => m.method).filter(Boolean)).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
  });

  it("pools one process across runs (one boot line, one thread per run)", async () => {
    const a = adapter();
    await a.run(req({ runId: "r1" }), () => {});
    await a.run(req({ runId: "r2" }), () => {});
    const lines = logged();
    expect(lines.filter((l) => l.argv)).toHaveLength(1);
    expect(lines.filter((l) => l.method === "thread/start")).toHaveLength(2);
  });

  it("rate limits: account/rateLimits/read snapshot + account/rateLimits/updated event, source reported", async () => {
    const a = adapter();
    const seen: unknown[] = [];
    a.onLimits = (s) => seen.push(s);
    const snaps = await a.refreshLimits();
    expect(snaps).toEqual([
      { window: "5h", usedPct: 12, resetsAt: expect.any(String), source: "reported" },
      { window: "weekly", usedPct: 4, resetsAt: expect.any(String), source: "reported" },
    ]);
    // The fake serves resets relative to its start (fixture dates would expire): 5h in ~3 h, weekly in ~5 days.
    expect(Date.parse(snaps[0]!.resetsAt!) - Date.now()).toBeGreaterThan(2 * 3600_000);
    expect(Date.parse(snaps[1]!.resetsAt!)).toBeGreaterThan(Date.parse(snaps[0]!.resetsAt!));
    await a.run(req(), () => {});
    expect(seen.length).toBeGreaterThanOrEqual(2); // read + updated after the turn
    expect(a.limits().find((l) => l.window === "5h")?.usedPct).toBe(15);
    expect(a.lastPlanType).toBe("plus");
  });

  it("rate limits unavailable → empty (host falls back to its own counts, labelled estimated)", async () => {
    const a = adapter({ FAKE_CODEX_RATELIMITS: "unsupported" });
    expect(await a.refreshLimits()).toEqual([]);
    expect(a.limits()).toEqual([]);
  });

  it("usage-limit error → AdapterError limit_reached with resets_at from the reported window", async () => {
    const a = adapter();
    const fiveH = (await a.refreshLimits()).find((w) => w.window === "5h")!;
    const err = await a.run(withScenario("limit"), () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect(err).toMatchObject({ kind: "limit_reached", resetsAt: fiveH.resetsAt });
  });

  it("transient error (stream disconnected) → AdapterError transient", async () => {
    const err = await adapter().run(withScenario("transient"), () => {}).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "transient" });
  });

  it("crash mid-turn → transient; the next run restarts the process", async () => {
    const a = adapter();
    expect(await a.run(withScenario("crash"), () => {}).catch((e: unknown) => e)).toMatchObject({ kind: "transient" });
    const ok = await a.run(req({ runId: "after" }), () => {});
    expect(ok.output).toMatch(/fake-codex/);
    expect(logged().filter((l) => l.argv)).toHaveLength(2);
  });

  it("cancel interrupts the turn", async () => {
    const a = adapter();
    const p = a.run(withScenario("hang", { runId: "hang1" }), () => {});
    setTimeout(() => a.cancel("hang1"), 300);
    expect(await p.catch((e: unknown) => e)).toMatchObject({ kind: "transient", message: "Run cancelled" });
    await expect.poll(() => logged().some((m) => m.method === "turn/interrupt")).toBe(true);
  });

  it("declines tool approval requests; a tool that executes anyway fails the turn", async () => {
    const a = adapter();
    const r = await a.run(withScenario("tool"), () => {});
    expect(r.output).toBe("I could not run that command.");
    expect((logged().find((m) => m.id === 1000 && !m.method) as { result: unknown }).result).toEqual({ decision: "decline" });
    expect(await a.run(withScenario("executed", { runId: "x2" }), () => {}).catch((e: unknown) => e)).toMatchObject({ kind: "logic" });
  });

  it("account: signed in with ChatGPT + plan type only (no email, no account id kept)", async () => {
    const s = await adapter().accountStatus();
    expect(s).toEqual({ available: true, signedIn: true, authMode: "chatgpt", planType: "plus", version: "fake-codex/0.166.0", error: null });
    expect(JSON.stringify(s)).not.toMatch(/example\.invalid|acct_/);
  });

  it("not signed in: account status says so, and an unauthorized turn asks for `codex login`", async () => {
    const a = adapter({ FAKE_CODEX_ACCOUNT: "signed_out" });
    expect(await a.accountStatus()).toMatchObject({ signedIn: false, planType: null });
    const err = await a.run(withScenario("unauthorized"), () => {}).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "logic" });
    expect(String((err as Error).message)).toMatch(/codex login/);
  });

  it("model/list is read as a catalog", async () => {
    const cat = await adapter().modelCatalog();
    expect(cat.map((m) => m.id)).toEqual(["gpt-fixture-5", "gpt-fixture-5-mini", "gpt-fixture-internal"]);
    expect(cat[0]).toMatchObject({ isDefault: true });
  });

  it("missing executable → transient error, not a crash", async () => {
    const a = new CodexAppServerAdapter({ env: {}, spawn: (_c, args, o) => spawn(join(dir, "no-such-codex"), args, o), requestTimeoutMs: 2000 });
    adapters.push(a);
    expect(await a.run(req(), () => {}).catch((e: unknown) => e)).toMatchObject({ kind: "transient" });
    expect(await a.accountStatus()).toMatchObject({ available: false, signedIn: false });
  });

  it("parseRateLimits maps windows by duration and accepts seconds or ms", () => {
    const r = parseRateLimits({ primary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: 1794211200000 }, secondary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 1793710800 } });
    expect(r.windows.map((w) => [w.window, w.usedPct])).toEqual([
      ["weekly", 99],
      ["5h", 50],
    ]);
    expect(r.windows[0]!.resetsAt).toBe(new Date(1794211200000).toISOString());
    expect(parseRateLimits(null).windows).toEqual([]);
  });
});
