// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Phase A3, offline: a quest run end to end on the `local` transport. "The model" is the in-process fake local server
// (scripted answers, no port, no network), so this proves the host's wiring and gates around a local model, not what a
// real local model such as MiniCPM would do. Real local models stay NOT_RUN.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeLocalServer, type FakeLocalTurn } from "@covenant-hq/adapters";
import { CreateEmployeeSchema } from "@covenant-hq/core";
import { FakeClock, type CompanyRepo } from "@covenant-hq/db";
import { liveCheck } from "./live-tools.js";
import { createRuntime, type Runtime } from "./runtime.js";

const TOKEN = "t".repeat(64);
const HOST = "127.0.0.1:4317";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const tool = (name: string, args: unknown) => `\`\`\`covenant-tool\n${JSON.stringify({ tool: name, args })}\n\`\`\``;
const limitPolicy = { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 1_000_000 };
const sprite = { shirt: "#123456", hair: "#000000", skin: "#c0a080" };

const rts: Runtime[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(rts.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function guild(reply: (t: FakeLocalTurn) => string, env: Record<string, string> = {}, startup?: { clock: FakeClock; reachable: () => boolean; models: () => string[] }) {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-a3-"));
  dirs.push(dataDir);
  // A small-looking model is listed first, so only the pin keeps every tier on fake-local-1.
  const server = fakeLocalServer({ models: ["tiny-mini", "fake-local-1"], reply });
  const fetchModel: typeof fetch = (input, init) => {
    if (startup && !startup.reachable()) return Promise.reject(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));
    if (startup && String(input).endsWith("/models")) return Promise.resolve(Response.json({ data: startup.models().map((id) => ({ id })) }));
    return server.fetch(input, init);
  };
  const rt = createRuntime({ dataDir, dbFile: ":memory:", clock: startup?.clock ?? new FakeClock(), env: { GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", GUILDHOUSE_LOCAL_MODEL: "fake-local-1", ...env }, transport: "local", requireLive: Boolean(startup), local: { fetch: fetchModel }, uiToken: TOKEN, allowedHosts: [HOST], log: () => {} });
  rts.push(rt);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await rt.app.request(`http://${HOST}/api${path}`, { method, headers: { host: HOST, "content-type": "application/json", "x-covenant-token": TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
  };
  const repo: CompanyRepo = rt.store.forCompany(rt.store.createCompany({ slug: "co", name: "Co", mission: "", limitPolicy }).id);
  const hero = repo.createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Copywriter", persona: { voice: "v", values: "v", dont: "d" }, sprite, toolAllowlist: ["workspace.write", "external.request", "memory.search"] }));
  const settle = () => rt.orchestrator.runUntilIdle();
  const card = (taskId: string) => repo.listApprovals({ status: "pending", kind: "decision" }).find((a) => a.payload.type === "quest_review" && a.payload.taskId === taskId);
  const outbox = () => (existsSync(join(dataDir, "outbox")) ? readdirSync(join(dataDir, "outbox"), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()) : []);
  const receipts = () => (rt.store.db.sqlite.prepare("SELECT count(*) AS n FROM execution_receipts").get() as { n: number }).n;
  const live = () => rt.live.setEnabled(true);
  return { rt, server, call, repo, hero, settle, card, outbox, receipts, dataDir, live };
}

/** The scripted hero: writes a draft and asks to post it; after tool results it checks its own work; after a rejection it rewrites. */
const hero = (t: FakeLocalTurn): string => {
  if (t.user.includes("## Tool results")) return "Checked: notes/draft.md was written. The post waits for the owner.";
  if (t.user.includes("rejected your last attempt")) return `Shorter draft.\n${tool("workspace.write", { path: "notes/draft.md", content: "Calm mugs. v2" })}`;
  return [
    "Understood: one post under 50 words, calm and plain.",
    tool("workspace.write", { path: "notes/draft.md", content: "Calm mugs, plainly made. v1" }),
    tool("memory.search", { query: "mugs" }),
    tool("shell.exec", { cmd: "curl https://example.com" }),
    tool("external.request", { action: "post_social", target: "@lumen", args: { message: "Calm mugs." }, reason: "the quest is a post" }),
  ].join("\n");
};

describe("A3: a quest on the local transport (fake model)", () => {
  it("holds quests until the local server is reachable and never runs them on mock", async () => {
    const clock = new FakeClock();
    let reachable = false;
    let model = "minicpm-first";
    const g = guild(() => "Read on this machine.", { GUILDHOUSE_LOCAL_MODEL: "" }, { clock, reachable: () => reachable, models: () => [model] });
    const post = (title: string) => g.call("POST", `/companies/${g.repo.companyId}/tasks`, { title, assigneeId: g.hero.id });
    const first = await post("First quest");
    expect(first.status).toBe(201);
    expect((await g.call("GET", "/live")).json).toMatchObject({
      transport: "local", adapter: "local", active: false, reason: expect.stringMatching(/not reachable.*ECONNREFUSED/),
    });
    expect((await g.call("GET", "/health")).json).toMatchObject({ adapter: "local", live: false });
    await g.settle();
    expect(g.repo.getTask(first.json.id)?.state).toBe("queued");
    expect(g.repo.listRuns({ taskId: first.json.id })).toHaveLength(0);
    expect((await g.call("POST", "/chatgpt/login")).status).toBe(404);
    expect((await g.call("POST", "/live", { enabled: false })).status).toBe(409);

    reachable = true;
    clock.advance(5_000);
    await g.rt.orchestrator.tick(); // the scheduler checks readiness even without a browser
    expect((await g.call("GET", "/live")).json).toMatchObject({ active: true, reason: null });
    expect((await g.call("GET", "/health")).json).toMatchObject({ adapter: "local", live: true });
    await g.settle();
    expect(g.repo.listRuns({ taskId: first.json.id })).toMatchObject([{ adapter: "local", output: "Read on this machine." }]);

    reachable = false;
    clock.advance(5_000);
    const second = await post("Second quest");
    expect(second.status).toBe(201);
    expect((await g.call("GET", "/live")).json).toMatchObject({ adapter: "local", active: false });
    await g.settle();
    expect(g.repo.getTask(second.json.id)?.state).toBe("queued");
    expect(g.repo.listRuns({ taskId: second.json.id })).toHaveLength(0);
    expect(g.server.turns).toHaveLength(1);

    reachable = true;
    model = "minicpm-replacement";
    clock.advance(5_000);
    expect((await g.call("GET", "/live")).json).toMatchObject({ active: true, tierModels: { standard: model } });
    await g.settle();
    expect(g.server.turns.map((turn) => turn.model)).toEqual(["minicpm-first", "minicpm-replacement"]);
  });

  it("switches on only behind the gate, as a local transport with no data egress and no cost", async () => {
    const off = createRuntime({ dataDir: mkdtempSync(join(tmpdir(), "chq-a3-off-")), dbFile: ":memory:", env: { COVENANT_HQ_ALLOW_LIVE: "1", GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1" }, transport: "local", log: () => {} });
    rts.push(off);
    dirs.push(off.dataDir);
    expect(await off.live.status()).toMatchObject({ allowed: false, reason: expect.stringMatching(/COVENANT_HQ_ALLOW_LIVE was renamed/) });
    await expect(off.live.setEnabled(true)).rejects.toThrow(/GUILDHOUSE_ALLOW_LIVE/);

    const g = guild(hero);
    const status = (await g.live()) as Record<string, unknown>;
    expect(status).toMatchObject({ active: true, adapter: "local", transport: "local", dataEgress: "none", usageUrl: null, account: { planType: "local", signedIn: true }, tierModels: { light: "fake-local-1", standard: "fake-local-1", strong: "fake-local-1" } });
    expect(g.rt.orchestrator.batching).toBe(false);
  });

  it("understand, use only the quest's tools, verify, keep evidence, and wait for the owner's review", async () => {
    const g = guild(hero);
    await g.live();
    const q = await g.call("POST", `/companies/${g.repo.companyId}/tasks`, {
      title: "Write the launch post",
      assigneeId: g.hero.id,
      acceptanceCriteria: "Under 50 words",
      allowedTools: ["workspace.write", "external.request"],
      inputs: [
        { scope: "shared", label: "Brand voice", content: "Calm and plain." },
        { scope: "private", label: "PRIVATE-CLIENTS", sha256: sha("client list") },
      ],
    });
    expect(q.json.reviewMode).toBe("human");
    await g.settle();
    const id = q.json.id as string;

    // Understand: the contract reached the model; the private input did not.
    const first = g.server.turns[0]!;
    expect(first.model).toBe("fake-local-1");
    expect(first.user).toContain("Acceptance criteria:\nUnder 50 words");
    expect(first.user).toContain("Calm and plain.");
    expect(`${first.system}${first.user}`).not.toContain("PRIVATE-CLIENTS");
    expect(`${first.system}${first.user}`).not.toContain(sha("client list"));

    // Constrained tools: the prompt lists only the quest's tools, no request carries `tools`, and every call is gated.
    const tools = first.user.slice(first.user.indexOf("## Your tools"));
    expect(tools).toContain("workspace.write");
    expect(tools).toContain("external.request");
    expect(`${first.system}${first.user}`).not.toContain("memory.search {");
    expect(g.server.requests.filter((r) => r.method === "POST").every((r) => r.body?.tools === undefined)).toBe(true);
    const calls = g.rt.store.db.sqlite.prepare("SELECT tool, outcome, code FROM tool_calls WHERE task_id = ? ORDER BY rowid").all(id) as Array<{ tool: string; outcome: string; code: string | null }>;
    expect(calls.map((c) => [c.tool, c.outcome, c.code])).toEqual([
      ["workspace.write", "ok", null],
      ["memory.search", "denied", "QUEST_SCOPE"],
      ["shell.exec", "denied", "UNKNOWN_TOOL"],
      ["external.request", "approval", null],
    ]);

    // Verify: the hero got the results back and checked its work in a second turn.
    expect(g.server.turns).toHaveLength(2);
    expect(g.server.turns[1]!.user).toContain(`wrote ${Buffer.byteLength("Calm mugs, plainly made. v1")} bytes to notes/draft.md`);
    expect(g.server.turns[1]!.user).toContain("outside this quest's tools");

    // Evidence: the run is recorded on `local` at no cost, and its files are indexed, hashed and preserved.
    const run = g.repo.listRuns({ taskId: id })[0]!;
    expect(run).toMatchObject({ adapter: "local", model: "fake-local-1", outcome: "success", costUsd: null, usageSource: "reported" });
    const detail = (await g.call("GET", `/companies/${g.repo.companyId}/tasks/${id}`)).json;
    const draft = detail.artifacts.find((a: { root: string }) => a.root === "workspace");
    expect(draft).toMatchObject({ runId: run.id, path: "notes/draft.md", sha256: sha("Calm mugs, plainly made. v1"), evidence: "intact", liveCopy: "same" });
    expect(detail.artifacts.some((a: { root: string; runId: string }) => a.root === "artifacts" && a.runId === run.id)).toBe(true);

    // Reviewed local draft: nothing is done or sent until the owner decides, each thing separately.
    expect(detail.state).toBe("review");
    expect(g.card(id)).toBeDefined();
    expect(g.outbox()).toHaveLength(0);
    expect(g.receipts()).toBe(0);
  });

  it("rework from a rejection, then acceptance; the post is a separate approval that drafts locally, once", async () => {
    const g = guild(hero);
    await g.live();
    const q = await g.call("POST", `/companies/${g.repo.companyId}/tasks`, { title: "Write the launch post", assigneeId: g.hero.id, acceptanceCriteria: "Under 50 words", allowedTools: ["workspace.write", "external.request"] });
    const id = q.json.id as string;
    await g.settle();
    const action = g.repo.pendingApprovalsForTask(id)[0]!;

    expect((await g.call("POST", `/companies/${g.repo.companyId}/approvals/${g.card(id)!.id}/reject`, { note: "Too long" })).status).toBe(200);
    await g.settle();
    expect(g.server.turns.some((t) => t.user.includes("The owner rejected your last attempt: Too long"))).toBe(true);
    expect(g.repo.getApproval(action.id)?.payload.questArtifactRejected).toMatchObject({ reason: "Too long" });

    expect((await g.call("POST", `/companies/${g.repo.companyId}/approvals/${g.card(id)!.id}/approve`, {})).status).toBe(200);
    expect(g.repo.getTask(id)?.state).toBe("done");
    expect(g.receipts()).toBe(0);
    expect(g.outbox()).toHaveLength(0);

    expect((await g.call("POST", `/companies/${g.repo.companyId}/approvals/${action.id}/approve`, {})).status).toBe(200);
    expect(g.receipts()).toBe(1);
    expect(g.outbox()).toHaveLength(1); // no webhook configured: a draft on this machine, nothing sent
    expect((await g.call("POST", `/companies/${g.repo.companyId}/approvals/${action.id}/approve`, {})).status).toBe(409);
    expect(g.receipts()).toBe(1);
  });

  it("every request the fake saw went to 127.0.0.1", async () => {
    const g = guild(hero);
    await g.live();
    await g.call("POST", `/companies/${g.repo.companyId}/tasks`, { title: "Post", assigneeId: g.hero.id });
    await g.settle();
    expect(g.server.requests.length).toBeGreaterThan(0);
    expect(g.server.requests.every((r) => new URL(r.url).hostname === "127.0.0.1")).toBe(true);
  });
});

describe("A3: choosing the local model", () => {
  /** A fake whose model list answers once (the readiness check) and then fails. */
  const flaky = () => {
    const server = fakeLocalServer({ models: ["tiny-mini", "fake-local-1"] });
    let lists = 0;
    const f = (async (u: string | URL | Request, i?: RequestInit) => (String(u).endsWith("/models") && ++lists > 1 ? new Response("{}", { status: 500 }) : server.fetch(u, i))) as typeof fetch;
    return f;
  };
  const runtime = (env: Record<string, string>, f: typeof fetch) => {
    const dataDir = mkdtempSync(join(tmpdir(), "chq-a3-tier-"));
    dirs.push(dataDir);
    const rt = createRuntime({ dataDir, dbFile: ":memory:", env: { GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", ...env }, transport: "local", local: { fetch: f }, log: () => {} });
    rts.push(rt);
    return rt;
  };

  it("with no model pinned, a model list it cannot read keeps live mode off instead of switching on with no model", async () => {
    const rt = runtime({}, flaky());
    await expect(rt.live.setEnabled(true)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Live mode stays off: .*model list could not be read/) });
    expect(rt.orchestrator.adapter.id).toBe("mock");
    expect(await rt.live.status()).toMatchObject({ active: false });
  });

  it("a model list that empties between the readiness check and switching on keeps live mode off", async () => {
    const server = fakeLocalServer({ models: ["fake-local-1"] });
    let lists = 0;
    const emptying = (async (u: string | URL | Request, i?: RequestInit) => (String(u).endsWith("/models") && ++lists > 1 ? new Response(JSON.stringify({ data: [] }), { status: 200 }) : server.fetch(u, i))) as typeof fetch;
    const rt = runtime({}, emptying);
    await expect(rt.live.setEnabled(true)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/lists no models/) });
    expect(rt.orchestrator.adapter.id).toBe("mock");
  });

  it("COVENANT_HQ_TIER_* overrides cannot stand in for a model list the server emptied after the readiness check", async () => {
    const overrides = { COVENANT_HQ_TIER_LIGHT: "a", COVENANT_HQ_TIER_STANDARD: "b", COVENANT_HQ_TIER_STRONG: "c" };
    const server = fakeLocalServer({ models: ["fake-local-1"] });
    let lists = 0;
    const emptying = (async (u: string | URL | Request, i?: RequestInit) => (String(u).endsWith("/models") && ++lists > 1 ? new Response(JSON.stringify({ data: [] }), { status: 200 }) : server.fetch(u, i))) as typeof fetch;
    const rt = runtime(overrides, emptying);
    await expect(rt.live.setEnabled(true)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/lists no models/) });
    expect(rt.orchestrator.adapter.id).toBe("mock");
    expect(await rt.live.status()).toMatchObject({ active: false });
  });

  it("live:check reports the model live mode would really run: the pin, or the reason none can be chosen", async () => {
    const pinned = await liveCheck(runtime({ GUILDHOUSE_LOCAL_MODEL: "fake-local-1" }, fakeLocalServer({ models: ["tiny-mini", "fake-local-1"] }).fetch));
    expect(pinned.tierModels).toEqual({ light: "fake-local-1", standard: "fake-local-1", strong: "fake-local-1" });
    expect(pinned.tierError).toBeNull();
    const broken = await liveCheck(runtime({}, flaky()));
    expect(broken.tierModels).toBeNull();
    expect(broken.tierError).toMatch(/model list could not be read/);
  });
});
