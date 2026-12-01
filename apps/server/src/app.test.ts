import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LUMEN_COMPANY, LUMEN_GOAL } from "@covenant-hq/core";
import { FakeClock } from "@covenant-hq/db";
import { JSON_BODY_LIMIT, SOURCE_BODY_LIMIT } from "./app.js";
import { createRuntime } from "./runtime.js";
import { createUiToken, defaultAllowedHosts } from "./security.js";
import { resolveDataDir, workspacePaths } from "./workspace.js";

const TOKEN = "t".repeat(64);

function rt() {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-app-"));
  const r = createRuntime({ dataDir, dbFile: ":memory:", clock: new FakeClock(), uiToken: TOKEN, allowedHosts: ["localhost", "127.0.0.1:4317"] });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await r.app.request(`/api${path}`, { method, headers: { "content-type": "application/json", "x-covenant-token": TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as any) : null };
  };
  return { ...r, call };
}

const company = (slug: string, extra: object = {}) => ({ slug, name: slug.toUpperCase(), mission: "m", ...extra });

describe("config", () => {
  it("data dir defaults to ~/.guildhouse and honours COVENANT_HQ_DATA_DIR (never ~/.covenant)", () => {
    expect(resolveDataDir({})).toMatch(/[/\\]\.guildhouse$/);
    expect(resolveDataDir({ COVENANT_HQ_DATA_DIR: "/tmp/x" })).toBe("/tmp/x");
    expect(resolveDataDir({ COVENANT_HQ_DATA_DIR: ".data/dev", INIT_CWD: "/repo" })).toBe("/repo/.data/dev");
  });
  it("workspace paths reject traversal slugs", () => {
    expect(() => workspacePaths("/d", "../etc")).toThrow();
  });
});

describe("REST CRUD (company-scoped)", () => {
  it("creates a company with workspace dirs and CRUDs goals/employees/tasks", async () => {
    const { call, dataDir } = rt();
    const c = await call("POST", "/companies", company("acme"));
    expect(c.status).toBe(201);
    for (const d of ["files", "docs", "artifacts"]) expect(existsSync(join(dataDir, "companies", "acme", d))).toBe(true);
    expect((await call("POST", "/companies", company("acme"))).status).toBe(409);
    expect((await call("POST", "/companies", { slug: "Bad Slug", name: "x" })).status).toBe(400);

    const cid = c.json.id;
    const g = await call("POST", `/companies/${cid}/goals`, { title: "Grow" });
    expect(g.status).toBe(201);
    expect((await call("PATCH", `/companies/${cid}/goals/${g.json.id}`, { status: "achieved" })).json.status).toBe("achieved");
    const e = await call("POST", `/companies/${cid}/employees`, { name: "Ann", role: "Writer", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } });
    expect(e.status).toBe(201);
    const t1 = await call("POST", `/companies/${cid}/tasks`, { title: "Write", assigneeId: e.json.id, goalId: g.json.id });
    expect(t1.status).toBe(201);
    const t2 = await call("POST", `/companies/${cid}/tasks`, { title: "write", assigneeId: e.json.id, goalId: g.json.id });
    expect(t2.status).toBe(200); // idempotent
    expect(t2.json.id).toBe(t1.json.id);
    expect((await call("GET", `/companies/${cid}/tasks`)).json).toHaveLength(1);
    expect((await call("PATCH", `/companies/${cid}/tasks/${t1.json.id}`, { priority: "high" })).json.priority).toBe("high");
  });

  it("returns 404 for another company's rows over HTTP", async () => {
    const { call } = rt();
    const a = (await call("POST", "/companies", company("aaa"))).json.id;
    const b = (await call("POST", "/companies", company("bbb"))).json.id;
    const g = (await call("POST", `/companies/${a}/goals`, { title: "A goal" })).json.id;
    const t = (await call("POST", `/companies/${a}/tasks`, { title: "A task" })).json.id;
    expect((await call("GET", `/companies/${b}/goals/${g}`)).status).toBe(404);
    expect((await call("GET", `/companies/${b}/tasks/${t}`)).status).toBe(404);
    expect((await call("PATCH", `/companies/${b}/tasks/${t}`, { title: "x" })).status).toBe(404);
    expect((await call("POST", `/companies/${b}/tasks`, { title: "x", goalId: g })).status).toBe(404);
    expect((await call("GET", `/companies/cmp_nope/tasks`)).status).toBe(404);
  });
});

describe("request body caps", () => {
  it("the largest quest the schema accepts fits; a body over 1 MiB is refused before parsing", async () => {
    const { call, store } = rt();
    const cid = (await call("POST", "/companies", company("caps"))).json.id;
    // every character 3 bytes in UTF-8: the worst a legal quest gets without control characters
    const big = "€".repeat(10_000);
    const inputs = Array.from({ length: 20 }, (_, i) => ({ scope: "shared", label: `in ${i}`, content: big }));
    const ok = await call("POST", `/companies/${cid}/tasks`, { title: "Largest", spec: big, inputs });
    expect(ok.status).toBe(201);
    expect(Buffer.byteLength(JSON.stringify({ title: "Largest", spec: big, inputs }))).toBeLessThan(JSON_BODY_LIMIT);

    const over = await call("POST", `/companies/${cid}/tasks`, { title: "Too big", spec: "x".repeat(JSON_BODY_LIMIT) });
    expect(over.status).toBe(413);
    expect(over.json.error).toMatch(/over the 1048576-byte limit/);
    expect(store.forCompany(cid).listTasks().map((t) => t.title)).toEqual(["Largest"]);
  });

  it("counts the bytes of a body sent without a Content-Length, and of a body that claims one", async () => {
    const { app, call, store } = rt();
    const cid = (await call("POST", "/companies", company("stream"))).json.id;
    const chunks = [new TextEncoder().encode('{"title":"Streamed","spec":"'), new TextEncoder().encode("y".repeat(JSON_BODY_LIMIT)), new TextEncoder().encode('"}')];
    const stream = new ReadableStream({ pull(ctl) { const next = chunks.shift(); if (next) ctl.enqueue(next); else ctl.close(); } });
    const res = await app.request(`/api/companies/${cid}/tasks`, { method: "POST", headers: { "content-type": "application/json", "x-covenant-token": TOKEN }, body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    const claimed = await app.request(`/api/companies/${cid}/tasks`, { method: "POST", headers: { "content-type": "application/json", "content-length": String(JSON_BODY_LIMIT + 1), "x-covenant-token": TOKEN }, body: "{}" });
    expect(claimed.status).toBe(413);
    expect(store.forCompany(cid).listTasks()).toHaveLength(0);
  });

  it("a memory source at its 1,000,000-byte limit still fits, even with JSON escaping", async () => {
    const { call } = rt();
    const cid = (await call("POST", "/companies", company("src"))).json.id;
    const content = '"\n'.repeat(333_333); // each 3-byte unit escapes to 6 bytes
    const r = await call("POST", `/companies/${cid}/memory/sources`, { title: "Escaped", content });
    expect(Buffer.byteLength(JSON.stringify({ content }))).toBeGreaterThan(JSON_BODY_LIMIT);
    expect(r.status).toBe(201);
    expect((await call("POST", `/companies/${cid}/memory/sources`, { title: "Too big", content: "z".repeat(SOURCE_BODY_LIMIT) })).status).toBe(413);
  });
});

describe("goal → org (M1)", () => {
  it("proposes the Lumen org, keeps pinned edits on re-proposal, approves into employees + tasks", async () => {
    const { call, store, orchestrator } = rt();
    const cid = (await call("POST", "/companies", LUMEN_COMPANY)).json.id;
    const goalId = (await call("POST", `/companies/${cid}/goals`, LUMEN_GOAL)).json.id;
    const p1 = await call("POST", `/companies/${cid}/org-proposals`, { goalId });
    expect(p1.status).toBe(201);
    expect(p1.json.kind).toBe("org_plan");
    expect(p1.json.payload.proposal.employees.map((e: any) => e.name)).toEqual(["Atlas", "Lyra", "Orion", "Astra", "Cygnus", "Vega"]);
    // nothing runs before approval
    expect((await call("GET", `/companies/${cid}/employees`)).json).toHaveLength(0);

    const edited = await call("PATCH", `/companies/${cid}/approvals/${p1.json.id}`, { pinned: { nia: { persona: { voice: "Playful, bilingual" } } } });
    expect(edited.status).toBe(200);
    expect(edited.json.payload.proposal.employees[1].persona.voice).toBe("Playful, bilingual");

    const p2 = await call("POST", `/companies/${cid}/org-proposals`, { goalId });
    expect(p2.json.payload.proposal.employees[1].persona.voice).toBe("Playful, bilingual"); // pinned survives
    expect((await call("GET", `/companies/${cid}/approvals`)).json.find((a: any) => a.id === p1.json.id).status).toBe("superseded");
    expect((await call("POST", `/companies/${cid}/approvals/${p1.json.id}/approve`, {})).status).toBe(409);

    const inbox = (await call("GET", "/inbox")).json;
    expect(inbox.map((a: any) => a.id)).toContain(p2.json.id);

    const ok = await call("POST", `/companies/${cid}/approvals/${p2.json.id}/approve`, {});
    expect(ok.status).toBe(200);
    await orchestrator.drain();
    const emps = (await call("GET", `/companies/${cid}/employees`)).json;
    expect(emps).toHaveLength(6);
    expect(emps.find((e: any) => e.name === "Lyra").persona.voice).toBe("Playful, bilingual");
    const atlas = emps.find((e: any) => e.name === "Atlas");
    expect(emps.filter((e: any) => e.name !== "Atlas").every((e: any) => e.reportsTo === atlas.id)).toBe(true);
    expect((await call("GET", `/companies/${cid}/tasks`)).json).toHaveLength(7);
    const evTypes = store.listEvents({ companyId: cid, limit: 1000 }).map((e) => e.type);
    expect(evTypes).toContain("org.approved");
    expect(evTypes).toContain("coordinator.woken");
  });

  it("rejecting an org plan creates nothing", async () => {
    const { call } = rt();
    const cid = (await call("POST", "/companies", company("side"))).json.id;
    const goalId = (await call("POST", `/companies/${cid}/goals`, { title: "Sell mugs" })).json.id;
    const p = await call("POST", `/companies/${cid}/org-proposals`, { goalId });
    expect((await call("POST", `/companies/${cid}/approvals/${p.json.id}/reject`, { note: "too big" })).json.status).toBe("rejected");
    expect((await call("GET", `/companies/${cid}/employees`)).json).toHaveLength(0);
  });
});

describe("external actions without an executor over HTTP", () => {
  it("publish_ads creates an approval; approving records that nothing ran", async () => {
    const { call, store } = rt();
    const cid = (await call("POST", "/companies", company("lum"))).json.id;
    const e = (await call("POST", `/companies/${cid}/employees`, { name: "Sari", role: "Media buyer", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } })).json;
    const r = await call("POST", `/companies/${cid}/external-actions`, { employeeId: e.id, action: "publish_ads", args: { campaign: "kopi-senja" } });
    expect(r.status).toBe(202);
    expect(r.json.status).toBe("pending");
    expect((await call("POST", `/companies/${cid}/external-actions`, { employeeId: e.id, action: "wire_money" })).status).toBe(400);
    const a = await call("POST", `/companies/${cid}/approvals/${r.json.id}/approve`, {});
    expect(a.json.resolution).toBe("approved, no executor configured");
    const sim = store.listEvents({ companyId: cid, limit: 1000 }).filter((x) => x.type === "external_action.simulated");
    expect(sim).toHaveLength(1);
    expect(sim[0]!.data.executed).toBe(false);
  });
});

describe("events", () => {
  it("event log is filterable by company", async () => {
    const { call } = rt();
    const a = (await call("POST", "/companies", company("ev-a"))).json.id;
    await call("POST", "/companies", company("ev-b"));
    const evs = (await call("GET", `/events?companyId=${a}`)).json;
    expect(evs.length).toBeGreaterThan(0);
    expect(evs.every((e: any) => e.companyId === a || e.companyId === null)).toBe(true);
  });

  it("SSE stream sends ready then live events", async () => {
    const { app, call } = rt();
    const res = await app.request("/api/events/stream");
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const readUntil = async (re: RegExp) => {
      while (!re.test(buf)) buf += dec.decode((await reader.read()).value);
    };
    await readUntil(/event: ready/);
    await call("POST", "/companies", company("sse-co"));
    await readUntil(/company\.created/);
    await reader.cancel();
    expect(buf).toMatch(/event: covenant/);
  });
});

describe("local UI token + Host/Origin guard (PLAN §15)", () => {
  const raw = (r: ReturnType<typeof rt>, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    r.app.request(`http://127.0.0.1:4317/api${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

  it("stores a random token in the data dir with mode 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "chq-tok-"));
    const a = createUiToken(dir);
    const b = createUiToken(dir);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).not.toBe(a); // fresh per start
    expect(readFileSync(join(dir, "ui-token"), "utf8").trim()).toBe(b);
    if (process.platform !== "win32") expect(statSync(join(dir, "ui-token")).mode & 0o777).toBe(0o600);
  });

  it("default allowed hosts are loopback on the API and dev ports only", () => {
    expect(defaultAllowedHosts({})).toEqual(["127.0.0.1:4317", "localhost:4317", "127.0.0.1:5173", "localhost:5173"]);
  });

  it("same-origin bootstrap hands out the token", async () => {
    const r = rt();
    const res = await raw(r, "GET", "/session", { origin: "http://127.0.0.1:4317" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(((await res.json()) as { token: string }).token).toBe(TOKEN);
  });

  it("mutating routes without a token or with a bad token → 401; reads still work", async () => {
    const r = rt();
    expect((await raw(r, "POST", "/companies", {}, company("no-tok"))).status).toBe(401);
    expect((await raw(r, "POST", "/companies", { "x-covenant-token": "nope" }, company("bad-tok"))).status).toBe(401);
    expect((await raw(r, "POST", "/companies", { "x-covenant-token": TOKEN.slice(0, -1) + "u" }, company("bad-tok"))).status).toBe(401);
    expect((await raw(r, "GET", "/companies")).status).toBe(200);
    expect(r.store.listCompanies()).toHaveLength(0);
    expect((await raw(r, "POST", "/companies", { "x-covenant-token": TOKEN }, company("good-tok"))).status).toBe(201);
  });

  it("approvals need the token too", async () => {
    const r = rt();
    const cid = (await r.call("POST", "/companies", company("appr"))).json.id;
    const e = (await r.call("POST", `/companies/${cid}/employees`, { name: "Sari", role: "Media buyer", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } })).json;
    const a = (await r.call("POST", `/companies/${cid}/external-actions`, { employeeId: e.id, action: "publish_ads" })).json;
    expect((await raw(r, "POST", `/companies/${cid}/approvals/${a.id}/approve`, {}, {})).status).toBe(401);
    expect(r.store.forCompany(cid).getApproval(a.id)!.status).toBe("pending");
  });

  it("foreign Origin → 403 even with a valid token", async () => {
    const r = rt();
    const res = await raw(r, "POST", "/companies", { "x-covenant-token": TOKEN, origin: "https://evil.example" }, company("evil"));
    expect(res.status).toBe(403);
    expect((await raw(r, "GET", "/session", { origin: "https://evil.example" })).status).toBe(403);
    expect((await raw(r, "GET", "/session", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(r.store.listCompanies()).toHaveLength(0);
  });

  it("foreign Host (DNS rebinding) → 403, including the token bootstrap", async () => {
    const r = rt();
    expect((await r.app.request("http://evil.example:4317/api/session")).status).toBe(403);
    expect((await r.app.request("http://127.0.0.1:4317/api/session", { headers: { host: "rebind.evil.example:4317" } })).status).toBe(403);
    expect((await r.app.request("http://127.0.0.1:9999/api/companies")).status).toBe(403); // wrong port
  });
});

describe("blocked-task decision from the inbox", () => {
  const setup = async () => {
    const r = rt();
    const cid = (await r.call("POST", "/companies", company("blk"))).json.id;
    const e = (await r.call("POST", `/companies/${cid}/employees`, { name: "Bayu", role: "Brief writer", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } })).json;
    return { ...r, cid, e };
  };

  it("unblock with a note: resolves the inbox decision, doubles the token cap, task runs to done", async () => {
    const { call, cid, e, orchestrator, store } = await setup();
    const t = (await call("POST", `/companies/${cid}/tasks`, { title: "Big brief", spec: "[[mock:tokens:2000]]", assigneeId: e.id, tokenCap: 2000, reviewMode: "auto" })).json;
    await orchestrator.runUntilIdle();
    expect((await call("GET", `/companies/${cid}/tasks/${t.id}`)).json.state).toBe("blocked");
    const item = (await call("GET", "/inbox")).json.find((a: any) => a.kind === "decision" && a.payload.taskId === t.id);
    expect(item.payload.cause).toBe("token_cap");

    expect((await call("POST", `/companies/${cid}/tasks/${t.id}/decision`, { action: "maybe" })).status).toBe(400);
    const r = await call("POST", `/companies/${cid}/tasks/${t.id}/decision`, { action: "unblock", note: "ok, spend more on this one" });
    expect(r.status).toBe(200);
    expect(r.json.task.state).toBe("queued");
    expect(r.json.task.tokenCap).toBe(4000);
    expect(r.json.task.stateReason).toBe("unblocked by owner: ok, spend more on this one");
    expect(r.json.approval).toMatchObject({ id: item.id, status: "approved", reason: "ok, spend more on this one" });
    expect((await call("GET", "/inbox")).json.some((a: any) => a.id === item.id)).toBe(false);
    await orchestrator.runUntilIdle();
    expect((await call("GET", `/companies/${cid}/tasks/${t.id}`)).json.state).toBe("done");
    expect(store.listEvents({ companyId: cid, limit: 1000 }).filter((x) => x.type === "task.decided").map((x) => x.data)).toEqual([{ action: "unblock", note: "ok, spend more on this one" }]);
    // deciding again is a conflict
    expect((await call("POST", `/companies/${cid}/tasks/${t.id}/decision`, { action: "cancel" })).status).toBe(409);
  });

  it("cancel: task cancelled, employee back to idle, other company cannot decide it", async () => {
    const { call, cid, e, orchestrator } = await setup();
    const other = (await call("POST", "/companies", company("blk-other"))).json.id;
    const t = (await call("POST", `/companies/${cid}/tasks`, { title: "Broken", spec: "[[mock:logic_error]]", assigneeId: e.id })).json;
    await orchestrator.runUntilIdle();
    expect((await call("GET", `/companies/${cid}/employees/${e.id}`)).json.status).toBe("blocked");
    expect((await call("POST", `/companies/${other}/tasks/${t.id}/decision`, { action: "cancel" })).status).toBe(404);
    const r = await call("POST", `/companies/${cid}/tasks/${t.id}/decision`, { action: "cancel" });
    expect(r.status).toBe(200);
    expect(r.json.task.state).toBe("cancelled");
    expect(r.json.approval.status).toBe("rejected");
    expect((await call("GET", `/companies/${cid}/employees/${e.id}`)).json.status).toBe("idle");
    expect((await call("GET", "/inbox")).json.filter((a: any) => a.kind === "decision")).toHaveLength(0);
  });
});
