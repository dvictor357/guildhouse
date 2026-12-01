// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2c: Sign in with ChatGPT over HTTP, chatgpt-direct live mode, company-level cache prefix, overhead
// measurement and the usage-limit pause. Fakes only (in-process OpenAI fake; no network).
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeOpenAI, type FakeOpenAI } from "@covenant-hq/adapters";
import { CreateEmployeeSchema, CreateTaskSchema } from "@covenant-hq/core";
import { createRuntime, transportFromEnv, type Runtime } from "./runtime.js";

const TOKEN = "t".repeat(64);
const HOST = "127.0.0.1:4317";
const dirs: string[] = [];
const rts: Runtime[] = [];
afterEach(async () => {
  await Promise.all(rts.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(fakeOpts: Parameters<typeof createFakeOpenAI>[0] = {}, requireLive = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-m2c-"));
  dirs.push(dataDir);
  const fake: FakeOpenAI = await createFakeOpenAI(fakeOpts);
  const rt = createRuntime({ dataDir, dbFile: join(dataDir, "covenant-hq.sqlite"), env: {}, transport: "chatgpt-direct", requireLive, uiToken: TOKEN, allowedHosts: [HOST], log: () => {}, chatgpt: { fetch: fake.fetch, issuer: fake.issuer, apiBase: fake.apiBase, turnTimeoutMs: 3000 } });
  rts.push(rt);
  const call = async (method: string, path: string, opts: { body?: unknown; token?: boolean; host?: string } = {}) => {
    const headers: Record<string, string> = { host: opts.host ?? HOST, "content-type": "application/json" };
    if (opts.token !== false) headers["x-covenant-token"] = TOKEN;
    const res = await rt.app.request(`http://${HOST}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  };
  const signIn = async () => {
    const { json } = await call("POST", "/api/chatgpt/login");
    const query = fake.consent(json.url).toString();
    return { ...(await call("GET", `/auth/callback?${query}`, { token: false })), query };
  };
  return { dataDir, fake, rt, call, signIn };
}

function company(rt: Runtime, mission = "Ads") {
  const c = rt.store.createCompany({ slug: "lumen", name: "Lumen", mission, limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 50_000 } });
  const repo = rt.store.forCompany(c.id);
  const persona = { voice: "warm", values: "honest", dont: "exaggerate" };
  const sprite = { shirt: "#123456", hair: "#000000", skin: "#c0a080" };
  const nia = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Copywriter", persona, sprite }));
  const rio = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Rio", role: "Analyst", persona: { ...persona, voice: "dry" }, sprite }));
  const task = (assigneeId: string, title: string, spec = "short") => repo.createTask(CreateTaskSchema.parse({ title, spec, assigneeId })).task;
  return { repo, nia, rio, task };
}

describe("transport selection", () => {
  it("the embedded live transport defaults to chatgpt-direct; explicit codex is accepted and unknown values are refused", () => {
    expect(transportFromEnv({})).toBe("chatgpt-direct");
    expect(transportFromEnv({ COVENANT_HQ_TRANSPORT: "codex" })).toBe("codex");
    expect(() => transportFromEnv({ COVENANT_HQ_TRANSPORT: "gpt" })).toThrow(/Unknown COVENANT_HQ_TRANSPORT "gpt"/);
  });
  it("without ALLOW_LIVE and without an injected fake, sign-in and live are refused", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "chq-m2c-"));
    dirs.push(dataDir);
    const rt = createRuntime({ dataDir, dbFile: ":memory:", env: {}, uiToken: TOKEN, allowedHosts: [HOST] });
    rts.push(rt);
    const res = await rt.app.request(`http://${HOST}/api/chatgpt/login`, { method: "POST", headers: { host: HOST, "x-covenant-token": TOKEN } });
    expect(res.status).toBe(403);
    expect(rt.getLive()).toBeNull();
  });

  it("a server with ChatGPT selected does not dispatch until the owner enables it", async () => {
    const { rt, call, signIn } = await setup({}, true);
    const { repo, nia, task } = company(rt);
    const queued = task(nia.id, "Await explicit activation");
    expect((await signIn()).status).toBe(200);
    await rt.orchestrator.runUntilIdle();
    expect(repo.getTask(queued.id)?.state).toBe("queued");
    expect(repo.listRuns({ taskId: queued.id })).toHaveLength(0);
    expect((await call("POST", "/api/live", { body: { enabled: true } })).status).toBe(200);
    await rt.orchestrator.runUntilIdle();
    expect(repo.listRuns({ taskId: queued.id })).toMatchObject([{ adapter: "chatgpt-direct" }]);
  });
});

describe("Sign in with ChatGPT over HTTP (fake issuer)", () => {
  it("login needs the UI token; the loopback callback stores tokens 0600 outside SQLite; no token ever reaches the browser", async () => {
    const { call, signIn, fake, dataDir } = await setup();
    expect((await call("POST", "/api/chatgpt/login", { token: false })).status).toBe(401);
    expect((await call("GET", "/api/chatgpt")).json).toMatchObject({ connected: false, planEnabled: false });
    const login = await call("POST", "/api/chatgpt/login");
    const url = new URL(login.json.url);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4317/auth/callback");
    // Foreign Host on the callback is refused before any exchange.
    expect((await call("GET", `/auth/callback?${fake.consent(login.json.url).toString()}`, { token: false, host: "evil.test" })).status).toBe(403);
    const cb = await signIn();
    expect(cb.status).toBe(200);
    expect(cb.text).toMatch(/ChatGPT connected[\s\S]*o\*\*\*@example\.invalid/);
    const replay = await call("GET", `/auth/callback?${cb.query}`, { token: false }); // state is single-use
    expect(replay.status).toBe(400);
    expect(replay.text).toMatch(/unknown or expired/);
    const st = await call("GET", "/api/chatgpt");
    expect(st.json).toEqual({ connected: true, planEnabled: true, registered: true, account: { email: "o***@example.invalid", name: "Fake Owner" }, showPlanNotice: true });
    expect((await call("POST", "/api/chatgpt/notice")).json.showPlanNotice).toBe(false);
    expect(statSync(join(dataDir, "credentials", "chatgpt.json")).mode & 0o777).toBe(0o600);
    // Live on, one run, then look for any issued secret in every API response and the database file.
    await call("POST", "/api/live", { body: { enabled: true } });
    const secrets = fake.issuedSecrets();
    expect(secrets.length).toBeGreaterThan(0);
    for (const path of ["/api/chatgpt", "/api/live", "/api/usage", "/api/session"]) {
      const r = await call("GET", path);
      for (const s of secrets) expect(r.text).not.toContain(s);
    }
    const sqlite = readFileSync(join(dataDir, "covenant-hq.sqlite"), "latin1");
    for (const s of secrets) expect(sqlite).not.toContain(s);
  });

  it("disconnect revokes the refresh token, deletes local tokens and leaves live mode", async () => {
    const { call, signIn, fake, rt } = await setup();
    await signIn();
    await call("POST", "/api/live", { body: { enabled: true } });
    expect(rt.orchestrator.adapter.id).toBe("chatgpt-direct");
    const out = await call("POST", "/api/chatgpt/logout");
    expect(out.json).toMatchObject({ revoked: true, connected: false, registered: true });
    expect(fake.state.revoked).toHaveLength(1);
    expect(rt.orchestrator.adapter.id).toBe("mock");
    const creds = JSON.parse(readFileSync(join(rt.dataDir, "credentials", "chatgpt.json"), "utf8")) as Record<string, unknown>;
    expect(creds.tokens).toBeNull();
    const live = await call("POST", "/api/live", { body: { enabled: true } });
    expect(live.status).toBe(409);
    expect(live.json.error).toMatch(/Continue with ChatGPT/);
  });
});

describe("chatgpt-direct live runs", () => {
  it("company-level prefix: identical hash across employees, sent first as instructions; cache only at ≥ 1024 tokens", async () => {
    const { call, signIn, fake, rt } = await setup();
    await signIn();
    const st = await call("POST", "/api/live", { body: { enabled: true } });
    expect(st.json).toMatchObject({ active: true, transport: "chatgpt-direct", tierModels: { light: "gpt-fake-6-mini", standard: "gpt-fake-6", strong: "gpt-fake-6-pro" }, tierWarning: null });
    // A long charter makes the company prefix cacheable (> 1024 tokens).
    const { repo, nia, rio, task } = company(rt, "Run honest, measurable ad campaigns for small Bali businesses. ".repeat(70));
    task(nia.id, "Headlines");
    task(rio.id, "Tag leads");
    task(nia.id, "More headlines");
    for (let i = 0; i < 10 && repo.listTasks().some((t) => t.state !== "done"); i++) {
      await rt.orchestrator.tick();
      await rt.orchestrator.drain();
    }
    const runs = repo.listRuns();
    expect(runs).toHaveLength(3);
    expect(new Set(runs.map((r) => r.promptPrefixHash)).size).toBe(1);
    const sent = fake.state.requests.filter((r) => r.path === "/responses").map((r) => r.body!);
    expect(new Set(sent.map((b) => b.instructions)).size).toBe(1);
    expect(String(sent[0]!.instructions)).toMatch(/^## System/);
    expect(new Set(sent.map((b) => b.prompt_cache_key)).size).toBe(1);
    const byTime = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    expect(byTime[0]!.tokensCached).toBe(0);
    expect(byTime.slice(1).every((r) => r.tokensCached > 0)).toBe(true);
    // Overhead measured (signed) from the first turn: the fake, like the live route, adds ~0.
    expect(rt.store.transportOverhead("chatgpt-direct")).toMatchObject({ source: "first_turn" });
    expect(Math.abs(rt.store.transportOverhead("chatgpt-direct")!.tokens)).toBeLessThanOrEqual(50); // ~0: chars/4 rounding only
    // No measured codex overhead in this data dir → no comparison, and nothing assumed in the baseline.
    for (const r of runs) expect(r).toMatchObject({ overheadTokens: 0, overheadSavedEst: null });
    const s = repo.savingsSum();
    expect(s).toMatchObject({ baselineInvalid: false, transportComparison: 0, transportComparisonRuns: 0 });
    expect(s.baselineTokens).toBeGreaterThanOrEqual(s.actualTokens);
    const usage = await call("GET", "/api/usage");
    expect(usage.json).toMatchObject({ adapter: "chatgpt-direct", usageUrl: "https://chatgpt.com/settings/usage", overheadTokens: 0 });
  });

  it("routing saves 0 when every tier is on one model; baseline = same transport all-strong (live M2c shape)", async () => {
    const { call, signIn, rt } = await setup({ models: [{ slug: "gpt-6.1-sol", visibility: "list" }] });
    await signIn();
    await call("POST", "/api/live", { body: { enabled: true } });
    const { repo, nia, task } = company(rt);
    task(nia.id, "Tag leads");
    task(nia.id, "Write headlines", "Write 10 headlines for the Kopi Senja Meta campaign in the brand voice.");
    for (let i = 0; i < 6 && repo.listTasks().some((t) => t.state !== "done"); i++) {
      await rt.orchestrator.tick();
      await rt.orchestrator.drain();
    }
    const runs = repo.listRuns();
    expect(runs).toHaveLength(2);
    for (const r of runs) {
      expect(r.routingSavedEst).toBe(0);
      // all-strong on the same model = the same call: baseline = this prompt + the same output, plus only the
      // history compaction left out (the second task's history is the first task's output)
      const expected = r.tokensIn + r.tokensOut + r.compactionSavedEst!;
      expect(Math.abs(r.baselineTokensEst! - expected)).toBeLessThanOrEqual(20);
    }
    expect(repo.savingsSum().baselineInvalid).toBe(false);
  });

  it("a measured codex overhead shows as a separate comparison, never inside the baseline", async () => {
    const { call, signIn, rt } = await setup();
    rt.store.setTransportOverhead("codex-app-server", 18_400, "manual");
    await signIn();
    await call("POST", "/api/live", { body: { enabled: true } });
    const { repo, nia, task } = company(rt);
    task(nia.id, "Tag leads");
    await rt.orchestrator.tick();
    await rt.orchestrator.drain();
    const r = repo.listRuns()[0]!;
    expect(r.overheadSavedEst).toBe(18_400);
    expect(r.baselineTokensEst!).toBeLessThan(r.tokensIn + r.tokensOut + 2000);
    expect(repo.savingsSum()).toMatchObject({ transportComparison: 18_400, transportComparisonRuns: 1 });
  });

  it("usage limit pauses everything without inventing a reset; the owner resumes over the API", async () => {
    const { call, signIn, fake, rt } = await setup();
    await signIn();
    await call("POST", "/api/live", { body: { enabled: true } });
    const { repo, nia, task } = company(rt);
    const t = task(nia.id, "Headlines");
    fake.setScenario("usage_limit_stream");
    await rt.orchestrator.tick();
    await rt.orchestrator.drain();
    expect(repo.getTask(t.id)).toMatchObject({ state: "queued", attempts: 0, notBefore: null });
    expect(rt.orchestrator.usageLimitPause).not.toBeNull();
    expect(rt.store.latestLimitSnapshots("chatgpt-direct")).toEqual([]);
    expect(await rt.orchestrator.tick()).toBe(0);
    expect((await call("GET", "/api/live")).json.usageLimitPause).toMatchObject({ message: expect.stringMatching(/chatgpt\.com\/settings\/usage/) });
    fake.setScenario("ok");
    expect((await call("POST", "/api/live/resume")).status).toBe(200);
    await rt.orchestrator.drain();
    for (let i = 0; i < 5 && repo.getTask(t.id)!.state !== "done"; i++) {
      await rt.orchestrator.tick();
      await rt.orchestrator.drain();
    }
    expect(repo.getTask(t.id)!.state).toBe("done");
  });

  it("tier collision is reported in live status and the Usage API", async () => {
    const { call, signIn } = await setup({ models: [{ slug: "gpt-6.1-sol", visibility: "list" }] });
    await signIn();
    const st = await call("POST", "/api/live", { body: { enabled: true } });
    expect(st.json.tierWarning).toBe("tier routing inactive: all tiers on gpt-6.1-sol");
    expect((await call("GET", "/api/live")).json.tierWarning).toBe("tier routing inactive: all tiers on gpt-6.1-sol");
  });
});
