// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// chatgpt-direct against the in-process fake Responses API (never OpenAI).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatgptAuth } from "./chatgpt-auth.js";
import { ChatgptDirectAdapter, parseCatalog, parseUsageHeaders } from "./chatgpt-direct.js";
import { credentialStore } from "./chatgpt-store.js";
import { LiveAdaptersDisabledError } from "./live.js";
import { createFakeOpenAI, signInWithFake, type FakeOpenAIOptions } from "./testing/fake-openai.js";
import { AdapterError, type RunRequest } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(fakeOpts: FakeOpenAIOptions = {}, adapterOpts: Partial<ConstructorParameters<typeof ChatgptDirectAdapter>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chq-direct-"));
  dirs.push(dir);
  const fake = await createFakeOpenAI(fakeOpts);
  const auth = chatgptAuth({ store: credentialStore(join(dir, "credentials", "chatgpt.json")), issuer: () => fake.issuer, fetch: fake.fetch });
  await signInWithFake(auth, fake);
  const logs: string[] = [];
  const adapter = new ChatgptDirectAdapter({ auth, fetch: fake.fetch, baseURL: () => fake.apiBase, env: {}, turnTimeoutMs: 2000, log: (l) => logs.push(l), ...adapterOpts });
  return { fake, auth, adapter, logs };
}

const req = (over: Partial<RunRequest> = {}, body = "## Task\nWrite a headline"): RunRequest => ({
  runId: `run_${Math.random().toString(36).slice(2)}`,
  companyId: "co_1",
  taskId: "tsk_1",
  employeeId: null,
  runIndex: 0,
  title: "Headline",
  spec: "Write a headline",
  persona: null,
  tier: "standard",
  cwd: "/tmp",
  prompt: { prefix: "## System\nstable company prefix ".repeat(150), body, text: "", prefixHash: "h" }, // ~1160 tokens: cacheable
  ...over,
});

describe("chatgpt-direct (fake Responses API)", () => {
  it("refuses to construct live without GUILDHOUSE_ALLOW_LIVE=1", () => {
    expect(() => new ChatgptDirectAdapter({ auth: { accessToken: async () => "x", account: () => "", status: async () => ({ connected: false, planEnabled: false, registered: false, account: null, showPlanNotice: false }) }, env: {} })).toThrow(LiveAdaptersDisabledError);
  });

  it("streams a turn: store:false, stream:true, prefix as instructions, prompt_cache_key, usage incl. cached tokens", async () => {
    const { fake, adapter } = await setup();
    const phases: string[] = [];
    const a = await adapter.run(req({ model: "gpt-fake-6-mini" }), (e) => phases.push(e.phase));
    const b = await adapter.run(req({ model: "gpt-fake-6-mini" }), () => {});
    expect(a.output).toMatch(/^\[fake-responses\] answer for gpt-fake-6-mini\. task received/);
    expect(a.output).not.toMatch(/thinking out loud/); // commentary phase dropped
    expect(phases).toEqual(["thinking", "working", "done"]);
    expect(a.usage).toMatchObject({ source: "reported", tokensOut: 180, tokensCached: 0 });
    expect(b.usage.tokensCached).toBe(1152); // same ≥1024-token prefix → cached, in 128-token steps
    const short = { prefix: "## System\nshort", body: "## Task\nx", text: "", prefixHash: "s" };
    await adapter.run(req({ prompt: short }), () => {});
    expect((await adapter.run(req({ prompt: short }), () => {})).usage.tokensCached).toBe(0); // below the 1024-token minimum
    const sent = fake.state.requests.filter((r) => r.path === "/responses");
    expect(sent[0]!.body).toMatchObject({ model: "gpt-fake-6-mini", store: false, stream: true });
    expect(String(sent[0]!.body!.instructions)).toMatch(/^## System/);
    expect(sent[0]!.body!.prompt_cache_key).toMatch(/^chq-[0-9a-f]{24}$/);
    expect(sent[0]!.body!.prompt_cache_key).toBe(sent[1]!.body!.prompt_cache_key);
    expect(sent[0]!.auth).toMatch(/^Bearer fake-at-/);
  });

  it("sends reasoning.effort when asked, reports reasoning tokens, and names a rejected effort (no silent retry)", async () => {
    const { fake, adapter } = await setup({ rejectEfforts: ["minimal"] });
    const low = await adapter.run(req({ model: "gpt-fake-6", effort: "low" }), () => {});
    const high = await adapter.run(req({ model: "gpt-fake-6", effort: "high" }), () => {});
    expect(low.usage).toMatchObject({ tokensReasoning: 20, tokensOut: 280 });
    expect(high.usage).toMatchObject({ tokensReasoning: 400, tokensOut: 660 });
    const sent = fake.state.requests.filter((r) => r.path === "/responses");
    expect(sent.map((r) => r.body!.reasoning)).toEqual([{ effort: "low" }, { effort: "high" }]);
    const err = await adapter.run(req({ model: "gpt-fake-6", effort: "minimal" }), () => {}).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "logic", message: expect.stringMatching(/does not accept reasoning effort "minimal"/) });
    expect(fake.state.requests.filter((r) => r.path === "/responses")).toHaveLength(3);
    await adapter.run(req({ model: "gpt-fake-6" }), () => {});
    expect(fake.state.requests.filter((r) => r.path === "/responses").at(-1)!.body).not.toHaveProperty("reasoning");
  });

  it("drops prompt_cache_key once when the route rejects it", async () => {
    const { fake, adapter, logs } = await setup({ rejectPromptCacheKey: true });
    const r = await adapter.run(req({ model: "gpt-fake-6" }), () => {});
    expect(r.output).toMatch(/fake-responses/);
    const sent = fake.state.requests.filter((r) => r.path === "/responses");
    expect(sent.map((s) => "prompt_cache_key" in s.body!)).toEqual([true, false]);
    await adapter.run(req({ model: "gpt-fake-6" }), () => {});
    expect(fake.state.requests.filter((r) => r.path === "/responses")).toHaveLength(3);
    expect(logs.some((l) => /prompt_cache_key not accepted/.test(l))).toBe(true);
  });

  it("usage limit (HTTP 429 and response.failed mid-stream) → limit_reached with NO inferred reset", async () => {
    const { adapter } = await setup();
    for (const marker of ["fake:usage_limit", "fake:usage_limit_stream"]) {
      const err = await adapter.run(req({}, `## Task\n${marker}`), () => {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AdapterError);
      expect(err).toMatchObject({ kind: "limit_reached", resetsAt: null });
      expect((err as Error).message).toMatch(/chatgpt\.com\/settings\/usage/);
    }
  });

  it("maps 401 → logic, 503 unavailable → transient, timeout → transient, cut stream → transient", async () => {
    const { adapter } = await setup({}, { turnTimeoutMs: 200 });
    const kind = async (m: string) => ((await adapter.run(req({}, `## Task\nfake:${m}`), () => {}).catch((e: unknown) => e)) as AdapterError).kind;
    expect(await kind("unauthorized")).toBe("logic");
    expect(await kind("unavailable")).toBe("transient");
    const t0 = Date.now();
    const hang = (await adapter.run(req({}, "## Task\nfake:hang"), () => {}).catch((e: unknown) => e)) as AdapterError;
    expect(hang.kind).toBe("transient");
    expect(hang.message).toMatch(/exceeded 200 ms/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await kind("cut")).toBe("transient");
    expect(await kind("incomplete")).toBe("transient");
  });

  it("cancel aborts a running stream", async () => {
    const { adapter } = await setup({}, { turnTimeoutMs: 5000 });
    const r = req({}, "## Task\nfake:hang");
    const p = adapter.run(r, () => {});
    setTimeout(() => adapter.cancel(r.runId), 50);
    await expect(p).rejects.toThrow(/cancelled/);
  });

  it("not signed in → logic error that says to sign in", async () => {
    const { adapter, auth } = await setup();
    await auth.logout();
    await expect(adapter.run(req(), () => {})).rejects.toMatchObject({ kind: "logic", message: expect.stringMatching(/Continue with ChatGPT/) });
    expect((await adapter.accountStatus()).signedIn).toBe(false);
  });

  it("model catalog: plan format, visible only, first = default, cached 10 minutes", async () => {
    let clock = 0;
    const { fake, adapter } = await setup({}, { now: () => clock });
    const list = await adapter.modelCatalog();
    expect(list.filter((m) => !m.hidden).map((m) => m.id)).toEqual(["gpt-fake-6", "gpt-fake-6-mini", "gpt-fake-6-pro"]);
    expect(list.find((m) => m.isDefault)?.id).toBe("gpt-fake-6");
    await adapter.modelCatalog();
    expect(fake.state.requests.filter((r) => r.path === "/models")).toHaveLength(1);
    clock += 11 * 60_000;
    await adapter.modelCatalog();
    expect(fake.state.requests.filter((r) => r.path === "/models")).toHaveLength(2);
    expect(parseCatalog({ data: [{ id: "a" }, { id: "b" }] })).toEqual([
      { id: "a", displayName: "a", hidden: false, isDefault: true },
      { id: "b", displayName: "b", hidden: false, isDefault: false },
    ]);
  });

  it("usage headers: absent → no windows and one 'not reported' log; present → header-undocumented snapshots, names logged once, no values", async () => {
    const none = await setup();
    await none.adapter.run(req(), () => {});
    await none.adapter.run(req(), () => {});
    expect(none.adapter.limits()).toEqual([]);
    expect(none.logs.filter((l) => /usage headers/.test(l))).toEqual(["chatgpt-direct: no usage headers on responses (5h window not reported)"]);

    const withH = await setup({ usageHeaders: true, startPct: 20, pctStep: 5 });
    const seen: number[] = [];
    withH.adapter.onLimits = (s) => seen.push(s.find((w) => w.window === "5h")!.usedPct);
    await withH.adapter.run(req(), () => {});
    await withH.adapter.run(req(), () => {});
    expect(seen).toEqual([25, 30]);
    expect(withH.adapter.limits().map((l) => [l.window, l.source])).toEqual([
      ["5h", "header-undocumented"],
      ["weekly", "header-undocumented"],
    ]);
    const headerLogs = withH.logs.filter((l) => /usage headers/.test(l));
    expect(headerLogs).toHaveLength(1);
    expect(headerLogs[0]).toMatch(/x-codex-primary-used-percent/);
    expect(headerLogs[0]).not.toMatch(/\d{2,}/); // names only: no percentages or timestamps
  });

  it("parseUsageHeaders handles seconds/ms/ISO resets and ignores junk", () => {
    const h = new Headers({ "x-codex-primary-used-percent": "41.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1800000000" });
    expect(parseUsageHeaders(h)).toEqual([{ window: "5h", usedPct: 41.5, resetsAt: new Date(1800000000 * 1000).toISOString(), source: "header-undocumented" }]);
    expect(parseUsageHeaders(new Headers({ "x-codex-primary-used-percent": "abc" }))).toEqual([]);
    expect(parseUsageHeaders(new Headers({ "x-codex-primary-used-percent": "5", "x-codex-primary-reset-at": "2026-11-04T10:00:00Z" }))[0]!.resetsAt).toBe("2026-11-04T10:00:00.000Z");
  });

  it("only talks to the configured fake hosts (no chatgpt.com/backend-api)", async () => {
    const { fake, adapter } = await setup();
    await adapter.run(req(), () => {});
    await adapter.modelCatalog();
    expect(fake.state.requests.every((r) => ["/jwks", "/token", "/models", "/responses"].includes(r.path))).toBe(true);
  });

  describe("output ceiling and effort fallback (M2d)", () => {
    const body = (fake: Awaited<ReturnType<typeof setup>>["fake"]) => fake.state.requests.filter((r) => r.path === "/responses").map((r) => r.body!);

    it("sends max_output_tokens only when asked", async () => {
      const { adapter, fake } = await setup();
      await adapter.run(req({ model: "gpt-fake-6" }), () => {});
      await adapter.run(req({ model: "gpt-fake-6", maxOutputTokens: 500 }), () => {});
      expect(body(fake).map((b) => b.max_output_tokens)).toEqual([undefined, 500]);
    });

    it.each([false, true])("a turn stopped at the ceiling returns the partial answer and real usage, not an error (as completed: %s)", async (incompleteAsCompleted) => {
      const { adapter } = await setup({ scenario: "long", incompleteAsCompleted });
      const r = await adapter.run(req({ model: "gpt-fake-6", maxOutputTokens: 100 }), () => {});
      expect(r.truncated).toEqual({ reason: "max_output_tokens" });
      expect(r.output).toMatch(/^partial answer/);
      expect(r.output).not.toContain("thinking out loud");
      expect(r.usage).toMatchObject({ tokensOut: 100, tokensReasoning: 40, source: "reported" });
    });

    it("reasoning that eats the whole ceiling is a truncated turn with no text, not `completed without output`", async () => {
      const { adapter } = await setup({ scenario: "reasoning_only" });
      const r = await adapter.run(req({ model: "gpt-fake-6", maxOutputTokens: 100 }), () => {});
      expect(r).toMatchObject({ output: "", truncated: { reason: "max_output_tokens" }, usage: { tokensOut: 100, tokensReasoning: 100 } });
    });

    it("incomplete for another reason stays an error", async () => {
      const { adapter } = await setup({ scenario: "incomplete" });
      await expect(adapter.run(req(), () => {})).rejects.toMatchObject({ kind: "transient", message: expect.stringMatching(/content_filter/) });
    });

    it("a route that refuses max_output_tokens: dropped, logged once, the turn still runs", async () => {
      const { adapter, fake, logs } = await setup({ rejectMaxOutputTokens: true });
      await adapter.run(req({ model: "gpt-fake-6", maxOutputTokens: 500 }), () => {});
      await adapter.run(req({ model: "gpt-fake-6", maxOutputTokens: 500 }), () => {});
      expect(body(fake).map((b) => "max_output_tokens" in b)).toEqual([true, false, false]);
      expect(adapter.maxOutputAccepted).toBe(false);
      expect(logs.filter((l) => /max_output_tokens not accepted/.test(l))).toHaveLength(1);
    });

    it("effortFallback: a refused effort is retried without it and reported; only that model is affected", async () => {
      const { adapter, fake } = await setup({ rejectEffortsByModel: { "gpt-fake-6-pro": ["high"] } });
      const r = await adapter.run(req({ model: "gpt-fake-6-pro", effort: "high", effortFallback: true }), () => {});
      expect(r.effortRejected).toMatchObject({ effort: "high", message: expect.stringMatching(/does not accept reasoning effort "high"/) });
      const ok = await adapter.run(req({ model: "gpt-fake-6", effort: "high", effortFallback: true }), () => {});
      expect(ok.effortRejected).toBeUndefined();
      expect(body(fake).map((b) => b.reasoning)).toEqual([{ effort: "high" }, undefined, { effort: "high" }]);
    });

    it("all three optional fields refused: each dropped once, then the turn runs", async () => {
      const { adapter, fake } = await setup({ rejectPromptCacheKey: true, rejectMaxOutputTokens: true, rejectEfforts: ["low"] });
      const r = await adapter.run(req({ model: "gpt-fake-6", effort: "low", effortFallback: true, maxOutputTokens: 500 }), () => {});
      expect(r.output).toBeTruthy();
      expect(body(fake)).toHaveLength(4);
      expect(Object.keys(body(fake).at(-1)!).filter((k) => /reasoning|max_output|cache/.test(k))).toEqual([]);
    });

    it("a refusal worded as a plan capability error is still an effort rejection", async () => {
      const { adapter } = await setup({ rejectEfforts: ["high"], effortRejectionAsPlanError: true });
      await expect(adapter.run(req({ model: "gpt-fake-6", effort: "high" }), () => {})).rejects.toMatchObject({ kind: "logic", code: "effort_rejected" });
    });

    it("a 400 about another field is not swallowed, even if its message mentions reasoning", async () => {
      const { adapter, fake } = await setup();
      const realFetch = fake.fetch;
      const a = new ChatgptDirectAdapter({ auth: (adapter as unknown as { auth: ConstructorParameters<typeof ChatgptDirectAdapter>[0]["auth"] }).auth, baseURL: () => fake.apiBase, env: {}, fetch: ((u: string, i?: RequestInit) => (String(u).endsWith("/responses") ? Promise.resolve(Response.json({ error: { code: "bad", param: "input", message: "bad input about reasoning" } }, { status: 400 })) : realFetch(u, i))) as typeof fetch });
      await expect(a.run(req({ model: "gpt-fake-6", effort: "low", effortFallback: true, maxOutputTokens: 500 }), () => {})).rejects.toMatchObject({ kind: "logic", code: null, message: expect.stringMatching(/bad input/) });
    });
  });
});
