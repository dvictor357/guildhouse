// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// In-process stand-in for a local OpenAI-compatible model server (A3 fixtures). It is a `fetch` function, so nothing
// listens on a port and nothing leaves the process. It refuses any URL that is not 127.0.0.1 or [::1], so a test using it
// also proves the adapter never addressed anything else. It is a fake model: its answers are scripted, not generated.

export interface FakeLocalRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

export interface FakeLocalTurn {
  model: string;
  system: string;
  /** The user message's text (the text parts, when it was sent as an array). */
  user: string;
  /** `image_url` URLs of the user message, in order; empty for a plain string message. */
  images: string[];
  /** 0 for the first chat request this fake has seen. */
  turn: number;
  /** The request's `response_format`, or null. The fake does not enforce it: its replies are scripted. */
  responseFormat: Record<string, unknown> | null;
  /** True when the request sent no system message. */
  noSystem: boolean;
  /** The request's `temperature`, or null when it sent none (the server's own sampling). */
  temperature: number | null;
}

export type FakeLocalReply = string | { content: string; finish?: "stop" | "length" | "tool_calls"; status?: number; noUsage?: boolean };

export interface FakeLocalOptions {
  models?: string[];
  reply?: (t: FakeLocalTurn) => FakeLocalReply;
}

export interface FakeLocalServer {
  fetch: typeof fetch;
  requests: FakeLocalRequest[];
  /** Chat turns only, in order. */
  turns: FakeLocalTurn[];
  reply: (t: FakeLocalTurn) => FakeLocalReply;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function fakeLocalServer(opts: FakeLocalOptions = {}): FakeLocalServer {
  const models = opts.models ?? ["fake-local-1"];
  const server: FakeLocalServer = {
    requests: [],
    turns: [],
    reply: opts.reply ?? ((t) => `[fake local model] answer ${t.turn + 1}`),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") throw new Error(`fake local server: refused non-loopback request to ${url.hostname}`);
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      server.requests.push({ url: url.href, method: init?.method ?? "GET", headers, body });
      if (url.pathname.endsWith("/models")) return json(200, { object: "list", data: models.map((id) => ({ id, object: "model" })) });
      if (!url.pathname.endsWith("/chat/completions")) return json(404, { error: "not found" });
      type Part = { type: string; text?: string; image_url?: { url: string } };
      const messages = (body?.messages ?? []) as Array<{ role: string; content: string | Part[] }>;
      const text = (c: string | Part[] | undefined) => (typeof c === "string" ? c : (c ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n"));
      const userContent = messages.find((m) => m.role === "user")?.content;
      const images = typeof userContent === "string" || !userContent ? [] : userContent.filter((p) => p.type === "image_url").map((p) => p.image_url?.url ?? "");
      const sys = messages.find((m) => m.role === "system");
      const responseFormat = (body?.response_format ?? null) as Record<string, unknown> | null;
      const turn: FakeLocalTurn = { model: String(body?.model), system: text(sys?.content), user: text(userContent), images, turn: server.turns.length, responseFormat, noSystem: !sys, temperature: typeof body?.temperature === "number" ? body.temperature : null };
      server.turns.push(turn);
      const r = server.reply(turn);
      const reply = typeof r === "string" ? { content: r } : r;
      if (reply.status && reply.status >= 400) return json(reply.status, { error: { message: `fake failure: ${turn.user.slice(0, 40)}` } });
      const usage = reply.noUsage ? undefined : { prompt_tokens: Math.ceil((turn.system.length + turn.user.length) / 4), completion_tokens: Math.ceil(reply.content.length / 4) };
      return json(200, { model: turn.model, choices: [{ finish_reason: reply.finish ?? "stop", message: { role: "assistant", content: reply.content } }], ...(usage ? { usage } : {}) });
    }) as typeof fetch,
  };
  return server;
}
