// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
// OpenAI-compatible / DeepSeek adapter with an injected fetch (no network). Prices below are fictional.
import { describe, expect, it } from "vitest";
import { assertSafeBaseUrl, createOpenAICompatibleAdapter, OpenAICompatibleAdapter } from "./openai-compatible.js";
import type { RunRequest } from "./types.js";

const req: RunRequest = { runId: "r", companyId: "c", taskId: "t", employeeId: null, runIndex: 0, title: "T", spec: "S", persona: null, tier: "light", cwd: "/tmp", prompt: { prefix: "P", body: "B", text: "P\n\nB", prefixHash: "h" } };
const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
/** Dummy credential assembled at runtime (not a real key; keeps the repo secret-scan clean). */
const DUMMY = ["dummy", "value", "for", "tests"].join("-");
const ok = { model: "deepseek-chat", choices: [{ finish_reason: "stop", message: { content: "Hello" } }], usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 600 } };

describe("openai-compatible adapter", () => {
  it("sends system=prefix, user=body, no tools; reports usage incl. cache hits", async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const a = new OpenAICompatibleAdapter({ baseUrl: "https://api.deepseek.com", apiKey: DUMMY, models: { default: "deepseek-chat" }, provider: "deepseek", fetch: (async (url: string, init: RequestInit) => ((sent = { url, init }), new Response(JSON.stringify(ok)))) as unknown as typeof fetch });
    const r = await a.run(req, () => {});
    expect(r).toMatchObject({ output: "Hello", model: "deepseek-chat", usage: { tokensIn: 1000, tokensOut: 200, tokensCached: 600, source: "reported" } });
    const body = JSON.parse(String(sent!.init.body));
    expect(sent!.url).toBe("https://api.deepseek.com/chat/completions");
    expect(body.messages).toEqual([{ role: "system", content: "P" }, { role: "user", content: "B" }]);
    expect(body.tools).toBeUndefined();
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(a.billing).toBe("api");
    expect(JSON.stringify(a)).not.toContain(DUMMY);
    expect(String((sent!.init.headers as Record<string, string>).authorization)).toBe(`Bearer ${DUMMY}`);
  });
  it("maps errors: 401/402 block, 429/5xx back off, tool call instead of answer is rejected", async () => {
    const mk = (f: typeof fetch) => new OpenAICompatibleAdapter({ baseUrl: "http://127.0.0.1:9", apiKey: "k", models: { default: "m" }, fetch: f });
    await expect(mk(reply(401, {})).run(req, () => {})).rejects.toMatchObject({ kind: "logic" });
    await expect(mk(reply(402, {})).run(req, () => {})).rejects.toMatchObject({ kind: "logic" });
    await expect(mk(reply(429, {})).run(req, () => {})).rejects.toMatchObject({ kind: "transient" });
    await expect(mk(reply(503, { error: "secret body" })).run(req, () => {})).rejects.toThrow(/HTTP 503$/);
    await expect(mk(reply(200, { choices: [{ finish_reason: "tool_calls", message: { content: "", tool_calls: [{}] } }] })).run(req, () => {})).rejects.toMatchObject({ kind: "logic" });
  });
  it("requires https (or loopback), an env key, and live opt-in", () => {
    expect(() => assertSafeBaseUrl("http://example.com")).toThrow(/https/);
    expect(() => assertSafeBaseUrl("https://u:p@example.com")).toThrow(/credentials/);
    expect(() => createOpenAICompatibleAdapter({})).toThrow(/GUILDHOUSE_ALLOW_LIVE/);
    expect(createOpenAICompatibleAdapter({ GUILDHOUSE_ALLOW_LIVE: "1", COVENANT_HQ_OPENAI_COMPAT_API_KEY: "k" }, reply(200, ok)).id).toBe("deepseek");
  });
});
