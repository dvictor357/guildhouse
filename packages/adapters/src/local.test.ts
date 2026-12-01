// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
// A3 `local` transport against the in-process fake server: no port, no network, no real model.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertLoopbackUrl, createLocalModelAdapter, LocalModelAdapter, loopbackFetch } from "./local.js";
import { LiveAdaptersDisabledError } from "./live.js";
import { fakeLocalServer } from "./testing/fake-local.js";
import type { RunRequest } from "./types.js";

const req: RunRequest = { runId: "r", companyId: "c", taskId: "t", employeeId: null, runIndex: 0, title: "T", spec: "S", persona: null, tier: "light", cwd: "/tmp", prompt: { prefix: "P", body: "B", text: "P\n\nB", prefixHash: "h" } };
/** Dummy credential assembled at runtime (not a real key; keeps the repo secret-scan clean). */
const DUMMY = ["dummy", "local", "value"].join("-");
const BASE = "http://127.0.0.1:8080/v1";
const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("local transport: where it may connect", () => {
  it.each([
    ["http://127.0.0.1:8080/v1", "127.0.0.1"],
    ["https://127.0.0.1/v1", "127.0.0.1"],
    ["http://[::1]:11434/v1", "[::1]"],
    ["http://2130706433:8080/v1", "127.0.0.1"], // the URL parser normalises it to the literal: still no DNS
  ])("accepts %s", (url, host) => expect(assertLoopbackUrl(url).hostname).toBe(host));

  it.each([
    ["http://localhost:8080/v1", /only 127.0.0.1 or \[::1\]/],
    ["http://127.0.0.2:8080/v1", /only/],
    ["http://0.0.0.0:8080/v1", /only/],
    ["http://10.0.0.5:8080/v1", /only/],
    ["http://[::ffff:127.0.0.1]:8080/v1", /only/],
    ["http://127.0.0.1.nip.io/v1", /only/],
    ["https://api.example.com/v1", /only/],
    ["http://u:p@127.0.0.1:8080/v1", /credentials/],
    ["http://127.0.0.1:8080/v1?x=1", /query/],
    ["file:///tmp/sock", /http or https/],
    ["not a url", /not a URL/],
  ])("refuses %s", (url, why) => expect(() => assertLoopbackUrl(url)).toThrow(why));

  it("is behind GUILDHOUSE_ALLOW_LIVE; the old switch does not open it; it needs a base URL", () => {
    expect(() => createLocalModelAdapter({ GUILDHOUSE_LOCAL_BASE_URL: BASE })).toThrow(LiveAdaptersDisabledError);
    expect(() => createLocalModelAdapter({ COVENANT_HQ_ALLOW_LIVE: "1", GUILDHOUSE_LOCAL_BASE_URL: BASE })).toThrow(/was renamed/);
    expect(() => createLocalModelAdapter({ GUILDHOUSE_ALLOW_LIVE: "1" })).toThrow(/GUILDHOUSE_LOCAL_BASE_URL/);
    expect(() => createLocalModelAdapter({ GUILDHOUSE_ALLOW_LIVE: "1", GUILDHOUSE_LOCAL_BASE_URL: "http://localhost:8080/v1" })).toThrow(/only/);
    const a = createLocalModelAdapter({ GUILDHOUSE_ALLOW_LIVE: "1", GUILDHOUSE_LOCAL_BASE_URL: BASE });
    expect(a.capabilities().dataEgress).toBe("none");
    expect(a.billing).toBe("local");
  });

  it("the adapter itself is behind the switch: only an injected test fetch skips it", () => {
    expect(() => new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {} })).toThrow(LiveAdaptersDisabledError);
    expect(() => new LocalModelAdapter({ baseUrl: BASE, model: "m", env: { COVENANT_HQ_ALLOW_LIVE: "1" } })).toThrow(/was renamed/);
    expect(new LocalModelAdapter({ baseUrl: BASE, model: "m", env: { GUILDHOUSE_ALLOW_LIVE: "1" } }).id).toBe("local");
    expect(new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: fakeLocalServer().fetch }).id).toBe("local");
  });

  it("refuses a key a header cannot carry, without quoting it; transport errors never echo a credential", async () => {
    const bad = `${DUMMY}\nX-Injected: 1`;
    const err = (() => {
      try {
        new LocalModelAdapter({ baseUrl: BASE, apiKey: bad, model: "m", env: {}, fetch: fakeLocalServer().fetch });
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err?.message).toMatch(/cannot carry/);
    expect(err?.message).not.toContain(DUMMY);
    const leaky = (async () => Promise.reject(Object.assign(new TypeError(`Invalid header value: "Bearer ${DUMMY}"`), { code: "ERR_INVALID_CHAR" }))) as unknown as typeof fetch;
    const a = new LocalModelAdapter({ baseUrl: BASE, apiKey: DUMMY, model: "m", env: {}, fetch: leaky });
    const runErr = (await a.run(req, () => {}).catch((e: Error) => e)) as Error;
    expect(runErr.message).toContain("ERR_INVALID_CHAR");
    expect(runErr.message).not.toContain(DUMMY);
    const status = await a.accountStatus();
    expect(status.error).toContain("ERR_INVALID_CHAR");
    expect(status.error).not.toContain(DUMMY);
  });
});

describe("local transport: what it sends", () => {
  it("sends system=prefix, user=body, no tools, no redirects; no key means no authorization header", async () => {
    let init: RequestInit | null = null;
    const fake = fakeLocalServer();
    const a = new LocalModelAdapter({ baseUrl: BASE, model: "fake-local-1", env: {}, fetch: (async (u: string, i: RequestInit) => ((init = i), fake.fetch(u, i))) as typeof fetch });
    const r = await a.run(req, () => {});
    expect(r).toMatchObject({ output: "[fake local model] answer 1", model: "fake-local-1", usage: { source: "reported" } });
    const sent = fake.requests[0]!;
    expect(sent.url).toBe("http://127.0.0.1:8080/v1/chat/completions");
    expect(sent.body?.messages).toEqual([{ role: "system", content: "P" }, { role: "user", content: "B" }]);
    expect(sent.body?.tools).toBeUndefined();
    expect(sent.headers.authorization).toBeUndefined();
    expect(init!.redirect).toBe("error");
  });

  it("sends an optional key only as a header to the local server, and never shows it", async () => {
    const fake = fakeLocalServer();
    const a = new LocalModelAdapter({ baseUrl: BASE, apiKey: DUMMY, model: "fake-local-1", env: {}, fetch: fake.fetch });
    await a.run(req, () => {});
    expect(fake.requests[0]!.headers.authorization).toBe(`Bearer ${DUMMY}`);
    expect(JSON.stringify(a)).not.toContain(DUMMY);
    const failing = new LocalModelAdapter({ baseUrl: BASE, apiKey: DUMMY, model: "m", env: {}, fetch: reply(401, { error: DUMMY }) });
    const err = await failing.run(req, () => {}).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain(DUMMY);
  });

  it("a cut-off answer is reported as truncated; a native tool call is refused; errors never echo the body", async () => {
    const cut = new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: fakeLocalServer({ reply: () => ({ content: "half an ans", finish: "length" }) }).fetch });
    expect(await cut.run(req, () => {})).toMatchObject({ output: "half an ans", truncated: { reason: "length" } });
    const tool = new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: reply(200, { choices: [{ finish_reason: "tool_calls", message: { content: "", tool_calls: [{}] } }] }) });
    await expect(tool.run(req, () => {})).rejects.toMatchObject({ kind: "logic" });
    const finish = (f: string) => new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: reply(200, { choices: [{ finish_reason: f, message: { content: "" } }] }) }).run(req, () => {});
    await expect(finish("content_filter")).rejects.toMatchObject({ kind: "logic", message: expect.stringMatching(/content filter/) });
    await expect(finish("insufficient_system_resource")).rejects.toMatchObject({ kind: "transient" });
    const down = new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: reply(503, { error: "the prompt was P B" }) });
    await expect(down.run(req, () => {})).rejects.toThrow(/HTTP 503$/);
    await expect(down.run(req, () => {})).rejects.toMatchObject({ kind: "transient" });
  });

  it("with a streaming fetch, a body that stalls after the headers is still cancellable and retried, not a logic error", async () => {
    // Like Node's own fetch: the body stream fails when the request's signal aborts.
    const stalling = (async (_u: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"choices":['));
          init.signal?.addEventListener("abort", () => c.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const a = new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: stalling, timeoutMs: 10_000 });
    const pending = a.run(req, () => {});
    await new Promise((ok) => setTimeout(ok, 50));
    a.cancel("r");
    await expect(pending).rejects.toMatchObject({ kind: "transient", message: "Run cancelled" });
    const slow = new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: stalling, timeoutMs: 100 });
    await expect(slow.run(req, () => {})).rejects.toMatchObject({ kind: "transient", message: expect.stringMatching(/did not answer within 100 ms/) });
  });

  it("without reported usage, tokens are estimated and labelled so", async () => {
    const a = new LocalModelAdapter({ baseUrl: BASE, model: "m", env: {}, fetch: fakeLocalServer({ reply: () => ({ content: "abcd", noUsage: true }) }).fetch });
    expect((await a.run(req, () => {})).usage).toMatchObject({ source: "estimated", tokensOut: 1 });
  });
});

describe("local transport: readiness", () => {
  it("ready when reachable and serving the pinned model; says which model is missing; unreachable is not ready", async () => {
    const fake = fakeLocalServer({ models: ["qwen-small", "fake-local-1"] });
    expect(await new LocalModelAdapter({ baseUrl: BASE, model: "fake-local-1", env: {}, fetch: fake.fetch }).accountStatus()).toMatchObject({ available: true, signedIn: true, planType: "local", authMode: "none" });
    const missing = await new LocalModelAdapter({ baseUrl: BASE, model: "absent", env: {}, fetch: fake.fetch }).accountStatus();
    expect(missing).toMatchObject({ available: true, signedIn: false });
    expect(missing.error).toMatch(/"absent" is not served/);
    const empty = await new LocalModelAdapter({ baseUrl: BASE, env: {}, fetch: fakeLocalServer({ models: [] }).fetch }).accountStatus();
    expect(empty).toMatchObject({ signedIn: false });
    const gone = await new LocalModelAdapter({ baseUrl: BASE, env: {}, fetch: (async () => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch }).accountStatus();
    expect(gone).toMatchObject({ available: false, signedIn: false });
    expect(gone.error).toMatch(/not reachable/);
  });

  it("with nothing pinned, the server's first model is the default and a run without one is refused", async () => {
    const a = new LocalModelAdapter({ baseUrl: BASE, env: {}, fetch: fakeLocalServer({ models: ["first", "second"] }).fetch });
    expect(await a.modelCatalog()).toEqual([{ id: "first", isDefault: true }, { id: "second", isDefault: false }]);
    await expect(a.run(req, () => {})).rejects.toThrow(/no local model chosen/);
  });
});

describe("local transport: the real loopback client", () => {
  const servers: Server[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const sv of servers.splice(0)) {
      sv.closeAllConnections();
      sv.close();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const listen = async (handler: (path: string, res: ServerResponse, q: IncomingMessage) => void): Promise<{ base: string; hits: string[] }> => {
    const hits: string[] = [];
    const sv = createServer((q, r) => (hits.push(q.url ?? ""), handler(q.url ?? "", r, q)));
    // A proxied fetch tunnels with CONNECT: record it and refuse, so the control below fails fast instead of hanging.
    sv.on("connect", (q, socket) => (hits.push(`CONNECT ${q.url}`), socket.end("HTTP/1.1 403 Forbidden\r\n\r\n")));
    servers.push(sv);
    await new Promise<void>((ok) => sv.listen(0, "127.0.0.1", ok));
    return { base: `http://127.0.0.1:${(sv.address() as { port: number }).port}/v1`, hits };
  };
  const answer = (text: string) => JSON.stringify({ model: "m", choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });

  it("answers, follows no redirect, and refuses a non-loopback URL itself", async () => {
    const { base, hits } = await listen((path, r) => (path.endsWith("/go") ? r.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }).end() : r.end(answer("direct"))));
    const a = new LocalModelAdapter({ baseUrl: base, model: "m", env: {}, fetch: loopbackFetch });
    expect((await a.run(req, () => {})).output).toBe("direct");
    const res = await loopbackFetch(`${base}/go`);
    expect(res.status).toBe(302);
    expect(hits).toEqual(["/v1/chat/completions", "/v1/go"]);
    await expect(loopbackFetch("http://example.com/v1/models")).rejects.toThrow(/only/);
  });

  it("an HTTP 205 or 304 has no body and no crash; 204 too; a bad status is a handled error", async () => {
    for (const status of [204, 205, 304]) {
      const { base } = await listen((_, r) => r.writeHead(status).end());
      const res = await loopbackFetch(`${base}/models`);
      expect(res.status).toBe(status);
      expect(await res.text()).toBe("");
    }
    const { base } = await listen((_, r) => r.writeHead(205).end());
    const a = new LocalModelAdapter({ baseUrl: base, model: "m", env: {}, fetch: loopbackFetch });
    await expect(a.run(req, () => {})).rejects.toMatchObject({ name: "AdapterError" });
  });

  it("asks for an uncompressed body, and decodes gzip, deflate and brotli (also stacked) when a server compresses anyway", async () => {
    const seen: Array<string | string[] | undefined> = [];
    const body = Buffer.from(answer("squeezed"));
    const encoders: Record<string, (b: Buffer) => Buffer> = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync, "gzip, br": (b) => brotliCompressSync(gzipSync(b)) };
    for (const [enc, pack] of Object.entries(encoders)) {
      const { base } = await listen((_, r, q) => (seen.push(q.headers["accept-encoding"]), r.writeHead(200, { "content-type": "application/json", "content-encoding": enc }).end(pack(body))));
      const a = new LocalModelAdapter({ baseUrl: base, model: "m", env: {}, fetch: loopbackFetch });
      expect((await a.run(req, () => {})).output, enc).toBe("squeezed");
    }
    expect(seen.every((h) => h === "identity")).toBe(true);
    const { base } = await listen((_, r) => r.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.from('{"data":[{"id":"m"}]}'))));
    const res = await loopbackFetch(`${base}/models`);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.json()).toEqual({ data: [{ id: "m" }] });
  });

  it("an encoding it cannot decode, a corrupt body, and a decompression bomb are errors, not garbage or memory", async () => {
    const odd = await listen((_, r) => r.writeHead(200, { "content-encoding": "zstd" }).end("x"));
    await expect(loopbackFetch(`${odd.base}/models`)).rejects.toThrow(/unsupported content-encoding "zstd"/);
    const bad = await listen((_, r) => r.writeHead(200, { "content-encoding": "gzip" }).end("definitely not gzip"));
    await expect(loopbackFetch(`${bad.base}/models`)).rejects.toBeDefined();
    // 20 MiB of zeros squeezes to a few KiB on the wire; the cap counts decoded bytes.
    const bomb = await listen((_, r) => r.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(20 * 1024 * 1024))));
    await expect(loopbackFetch(`${bomb.base}/models`)).rejects.toThrow(/more than 16777216 bytes/);
  });

  it("a cancel or a timeout while the body is still arriving ends the run as a retryable error", async () => {
    const { base } = await listen((_, r) => (r.writeHead(200, { "content-type": "application/json" }), r.write('{"choices":[')));
    const a = new LocalModelAdapter({ baseUrl: base, model: "m", env: {}, fetch: loopbackFetch, timeoutMs: 10_000 });
    const pending = a.run(req, () => {});
    await new Promise((ok) => setTimeout(ok, 150));
    a.cancel("r");
    await expect(pending).rejects.toMatchObject({ kind: "transient", message: "Run cancelled" });
    const slow = new LocalModelAdapter({ baseUrl: base, model: "m", env: {}, fetch: loopbackFetch, timeoutMs: 200 });
    await expect(slow.run(req, () => {})).rejects.toMatchObject({ kind: "transient", message: expect.stringMatching(/did not answer within 200 ms/) });
  });

  it("never goes through a proxy, even when Node runs with --use-env-proxy and HTTP_PROXY is set", async () => {
    const target = await listen((_, r) => r.end(answer("direct")));
    const proxy = await listen((_, r) => r.end(answer("proxied")));
    const dir = mkdtempSync(join(tmpdir(), "chq-proxy-"));
    dirs.push(dir);
    const script = join(dir, "probe.mts");
    writeFileSync(script, `
import { LocalModelAdapter } from ${JSON.stringify(resolve(__dirname, "local.ts"))};
const req = ${JSON.stringify(req)};
const out = async (f?: typeof fetch) => (await new LocalModelAdapter({ baseUrl: ${JSON.stringify(target.base)}, model: "m", env: { GUILDHOUSE_ALLOW_LIVE: "1" }, ...(f ? { fetch: f } : {}) }).run(req, () => {})).output;
const ours = await out(); // the adapter's own default client
const global = await out(fetch).catch((e: Error) => "failed: " + e.message);
console.log(JSON.stringify({ ours, global }));
`);
    const env = { PATH: process.env.PATH ?? "", HTTP_PROXY: proxy.base.replace(/\/v1$/, ""), http_proxy: proxy.base.replace(/\/v1$/, ""), NO_PROXY: "", no_proxy: "" };
    const stdout = await new Promise<string>((ok, fail) => {
      const c = spawn(process.execPath, ["--use-env-proxy", "--import", "tsx", script], { env, cwd: resolve(__dirname, "../../..") });
      let o = "";
      let e = "";
      c.stdout.on("data", (d: Buffer) => (o += d));
      c.stderr.on("data", (d: Buffer) => (e += d));
      c.on("close", (code) => (code === 0 ? ok(o) : fail(new Error(`probe exited ${code}: ${e}`))));
      setTimeout(() => c.kill(), 20_000);
    });
    const r = JSON.parse(stdout.trim().split("\n").at(-1)!) as { ours: string; global: string };
    expect(r.ours).toBe("direct");
    expect(target.hits).toEqual(["/v1/chat/completions"]); // only our request reached the server, directly
    // The control: in the same process Node's own fetch went to the proxy, which is what the local transport must not do.
    expect(r.global).not.toBe("direct");
    expect(proxy.hits.length).toBeGreaterThan(0);
    expect(proxy.hits.every((h) => h.includes(target.base.replace(/^http:\/\//, "").replace(/\/v1$/, "")))).toBe(true);
  }, 30_000);
});
