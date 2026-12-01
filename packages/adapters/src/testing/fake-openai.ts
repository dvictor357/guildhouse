// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// In-process stand-in for OpenAI's SIWC issuer and the Responses API, used by tests, `live:check --fake`
// and `live:g2 --fake` (transport chatgpt-direct). It is a `fetch` function, so nothing listens on a port
// and no request can leave the machine. The fake issuer provides JWKS, token and revoke endpoints.
//
// Turn behaviour is chosen by a `fake:<scenario>` marker in the request input, else `scenario`:
//   ok | usage_limit (HTTP 429) | usage_limit_stream (response.failed mid-stream) | unavailable (503)
//   | unauthorized (401) | hang (never completes; aborts with the signal) | incomplete | cut (stream ends early)
//   | long (answer too big for max_output_tokens; a continuation fits) | long_always (the continuation is cut too)
//   | reasoning_only (reasoning eats the whole ceiling: no answer text)
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { EFFORT_PROBE_TASKS } from "../effort-probe.js";

export type FakeResponsesScenario = "ok" | "usage_limit" | "usage_limit_stream" | "unavailable" | "unauthorized" | "hang" | "incomplete" | "cut" | "long" | "long_always" | "reasoning_only";

export interface FakeOpenAIOptions {
  issuer?: string;
  apiBase?: string;
  scenario?: FakeResponsesScenario;
  /** Fixed per-turn input overhead the fake bills on top of the prompt (default 0: the live M2c run measured ~0). */
  overheadTokens?: number;
  /** Send undocumented `x-codex-*` usage headers (default off, like the documented SIWC route). */
  usageHeaders?: boolean;
  /** 5h points each completed turn adds when usageHeaders is on (default 3). */
  pctStep?: number;
  startPct?: number;
  /** Reply 400 to these `reasoning.effort` values, like a model that does not take them. */
  rejectEfforts?: string[];
  /** Reply 400 to `prompt_cache_key` (to test the drop-and-retry path). */
  rejectPromptCacheKey?: boolean;
  /** Reply 400 to `max_output_tokens`. */
  rejectMaxOutputTokens?: boolean;
  /** Per-model version of rejectEfforts: `{ "gpt-fake-6": ["high"] }`. */
  rejectEffortsByModel?: Record<string, string[]>;
  /** Word the effort refusal as `subscription_sharing_unsupported_capability`. */
  effortRejectionAsPlanError?: boolean;
  /** End a cut-off turn with `response.completed` status incomplete instead of `response.incomplete`. */
  incompleteAsCompleted?: boolean;
  /** The reasoning probe answers wrongly at these efforts. */
  wrongAnswerEfforts?: string[];
  models?: Array<{ slug: string; display_name?: string; visibility?: string }>;
  accessTtlS?: number;
  now?: () => number;
}

export interface FakeRequestLog {
  path: string;
  method: string;
  auth: string | null;
  form?: Record<string, string>;
  body?: Record<string, unknown>;
}

const b64json = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const tokensOf = (chars: number) => Math.ceil(chars / 4);

export const FAKE_MODELS = [
  { slug: "gpt-fake-6", display_name: "GPT Fake 6", visibility: "list" },
  { slug: "gpt-fake-6-mini", display_name: "GPT Fake 6 mini", visibility: "list" },
  { slug: "gpt-fake-6-pro", display_name: "GPT Fake 6 pro", visibility: "list" },
  { slug: "gpt-fake-internal", display_name: "hidden", visibility: "hide" },
];

export async function createFakeOpenAI(opts: FakeOpenAIOptions = {}) {
  const issuer = (opts.issuer ?? "https://auth.fake.invalid").replace(/\/+$/, "");
  const apiBase = (opts.apiBase ?? "https://api.fake.invalid/v1").replace(/\/+$/, "");
  const now = opts.now ?? Date.now;
  const keys = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await webcrypto.subtle.exportKey("jwk", keys.publicKey)), kid: "fake-k1", alg: "RS256", use: "sig" };
  const state = {
    scenario: opts.scenario ?? ("ok" as FakeResponsesScenario),
    usedPct: opts.startPct ?? 12,
    requests: [] as FakeRequestLog[],
    codes: new Map<string, { nonce: string; clientId: string; redirectUri: string; challenge: string; scope: string }>(),
    access: new Set<string>(),
    refresh: new Map<string, string>(), // refresh token → client id
    revoked: [] as string[],
    seenPrefixes: new Set<string>(),
    clientSeq: 0,
    tokenSeq: 0,
    sub: "user-fake-1",
    email: "owner@example.invalid",
  };

  async function idToken(claims: Record<string, unknown>): Promise<string> {
    const body = `${b64json({ alg: "RS256", kid: "fake-k1" })}.${b64json(claims)}`;
    const sig = Buffer.from(await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(body))).toString("base64url");
    return `${body}.${sig}`;
  }
  const scope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
  async function issue(clientId: string, nonce: string | null, granted = scope) {
    const n = ++state.tokenSeq;
    const access = `fake-at-${n}-${randomBytes(6).toString("hex")}`;
    const refresh = `fake-rt-${n}-${randomBytes(6).toString("hex")}`;
    state.access.add(access);
    state.refresh.set(refresh, clientId);
    const claims = { iss: issuer, aud: clientId, sub: state.sub, email: state.email, name: "Fake Owner", exp: Math.floor(now() / 1000) + 3600, iat: Math.floor(now() / 1000), ...(nonce ? { nonce } : {}) };
    return { access_token: access, refresh_token: refresh, id_token: await idToken(claims), token_type: "Bearer", expires_in: opts.accessTtlS ?? 3600, scope: granted };
  }

  const sse = (events: unknown[], { hang = false, signal }: { hang?: boolean; signal?: AbortSignal | null } = {}) => {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const e of events) {
          const text = `data: ${JSON.stringify(e)}\n\n`;
          // Split every event in two chunks so partial-event buffering is exercised.
          const cut = Math.floor(text.length / 2);
          controller.enqueue(enc.encode(text.slice(0, cut)));
          controller.enqueue(enc.encode(text.slice(cut)));
        }
        if (!hang) controller.close();
        else signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
      },
    });
  };

  async function responses(req: Request, auth: string | null): Promise<Response> {
    const body = (await req.json()) as Record<string, unknown>;
    state.requests.push({ path: "/responses", method: "POST", auth, body });
    if (!auth || !state.access.has(auth.replace(/^Bearer /, ""))) return Response.json({ error: { code: "invalid_token", message: "Unauthorized" } }, { status: 401 });
    if (opts.rejectPromptCacheKey && "prompt_cache_key" in body) return Response.json({ error: { code: "unknown_parameter", param: "prompt_cache_key", message: "Unknown parameter: 'prompt_cache_key'." } }, { status: 400 });
    if (opts.rejectMaxOutputTokens && "max_output_tokens" in body) return Response.json({ error: { code: "unknown_parameter", param: "max_output_tokens", message: "Unknown parameter: 'max_output_tokens'." } }, { status: 400 });
    const effort = (body.reasoning as { effort?: string } | undefined)?.effort;
    if (effort && (opts.rejectEfforts?.includes(effort) || opts.rejectEffortsByModel?.[String(body.model)]?.includes(effort))) return Response.json({ error: { code: opts.effortRejectionAsPlanError ? "subscription_sharing_unsupported_capability" : "unsupported_value", param: "reasoning.effort", message: `Unsupported value: '${effort}' is not supported with this model.` } }, { status: 400 });
    const instructions = String(body.instructions ?? "");
    const input = JSON.stringify(body.input ?? "");
    const scenario = (/fake:([a-z_]+)/.exec(input)?.[1] as FakeResponsesScenario | undefined) ?? state.scenario;
    const headers = new Headers({ "content-type": "text/event-stream" });
    const addUsageHeaders = () => {
      if (!opts.usageHeaders) return;
      headers.set("x-codex-primary-used-percent", String(state.usedPct));
      headers.set("x-codex-primary-window-minutes", "300");
      headers.set("x-codex-primary-reset-at", String(Math.floor(now() / 1000) + 3 * 3600));
      headers.set("x-codex-secondary-used-percent", "40");
      headers.set("x-codex-secondary-window-minutes", "10080");
      headers.set("x-codex-secondary-reset-at", String(Math.floor(now() / 1000) + 3 * 86400));
    };
    switch (scenario) {
      case "usage_limit":
        addUsageHeaders();
        return Response.json({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached" } }, { status: 429, headers });
      case "unavailable":
        return Response.json({ error: { code: "subscription_sharing_usage_unavailable", message: "try later" } }, { status: 503 });
      case "unauthorized":
        return Response.json({ error: { code: "invalid_token", message: "Unauthorized" } }, { status: 401 });
      case "usage_limit_stream":
        return new Response(sse([{ type: "response.created" }, { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }]), { headers });
      case "hang":
        return new Response(sse([{ type: "response.created" }], { hang: true, signal: req.signal }), { headers });
      case "incomplete":
        return new Response(sse([{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }]), { headers });
      case "cut":
        return new Response(sse([{ type: "response.created" }]), { headers });
      default:
        break;
    }
    // Prompt cache like OpenAI's: only a repeated prefix of ≥ 1024 tokens is cached, in 128-token steps.
    const prefixKey = createHash("sha256").update(instructions).digest("hex");
    const prefixTokens = tokensOf(instructions.length);
    const cached = state.seenPrefixes.has(prefixKey) && prefixTokens >= 1024 ? Math.floor(prefixTokens / 128) * 128 : 0;
    state.seenPrefixes.add(prefixKey);
    const overhead = opts.overheadTokens ?? 0;
    const inputTokens = prefixTokens + tokensOf(input.length) + overhead;
    const model = String(body.model ?? "gpt-fake-6");
    const ack = input.includes(EFFORT_PROBE_TASKS.ack.prompt);
    const reasoningTask = input.includes(EFFORT_PROBE_TASKS.reasoning.prompt.slice(0, 40));
    const wrong = opts.wrongAnswerEfforts?.includes(effort ?? "") ?? false;
    const text = ack ? "OK" : reasoningTask ? `Worked through the candidates.\nANSWER: ${wrong ? "808" : EFFORT_PROBE_TASKS.reasoning.expected}` : `[fake-responses] answer for ${model}. ${input.includes("## Task") ? "task received" : "no task"}`;
    // Reasoning tokens grow with the effort (included in output_tokens, like the real API). A trivial "OK" spends
    // none at any effort (the live 2026-11-04 probe); the reasoning task scales more steeply.
    const scaled = effort === undefined ? 40 : effort === "low" ? 20 : effort === "high" ? 400 : effort === "minimal" || effort === "none" ? 0 : 120;
    const reasoning = ack ? 0 : reasoningTask ? scaled * 4 : scaled;
    const answerTokens = ack ? 5 : reasoningTask ? 30 : /mini/.test(model) ? 140 : /pro/.test(model) ? 380 : 260;
    const outputTokens = answerTokens + reasoning;
    state.usedPct += opts.pctStep ?? 3;
    addUsageHeaders();
    const usageFor = (out: number, thinking: number) => ({ input_tokens: inputTokens, input_tokens_details: { cached_tokens: cached }, output_tokens: out, output_tokens_details: { reasoning_tokens: thinking }, total_tokens: inputTokens + out });
    const usage = usageFor(outputTokens, reasoning);
    // Output-ceiling scenarios: `max_output_tokens` counts reasoning, like the real API.
    const ceiling = typeof body.max_output_tokens === "number" ? body.max_output_tokens : null;
    const continuing = input.includes("## Continue");
    const overflow = scenario === "reasoning_only" || scenario === "long_always" || (scenario === "long" && !continuing);
    if (ceiling !== null && overflow) {
      const thinking = scenario === "reasoning_only" ? ceiling : Math.min(reasoning, Math.floor(ceiling / 2));
      const written = "partial answer ".repeat(Math.ceil(((ceiling - thinking) * 4) / 15)).slice(0, (ceiling - thinking) * 4);
      const cutOff = { id: "resp_fake", status: "incomplete", model, incomplete_details: { reason: "max_output_tokens" }, output: [], usage: usageFor(ceiling, thinking) };
      return new Response(
        sse([
          { type: "response.created", response: { id: "resp_fake", model } },
          // Commentary must not end up in the partial answer; the cut-off message never reaches output_item.done.
          { type: "response.output_item.added", output_index: 0, item: { type: "message", phase: "commentary" } },
          { type: "response.output_text.delta", output_index: 0, delta: "thinking out loud" },
          { type: "response.output_item.added", output_index: 1, item: { type: "message", phase: "final_answer" } },
          ...(written ? [{ type: "response.output_text.delta", output_index: 1, delta: written }] : []),
          { type: opts.incompleteAsCompleted ? "response.completed" : "response.incomplete", response: cutOff },
        ]),
        { headers },
      );
    }
    const events = [
      { type: "response.created", response: { id: "resp_fake", model } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", phase: "commentary", content: [{ type: "output_text", text: "thinking out loud" }] } },
      { type: "response.output_item.done", output_index: 1, item: { type: "message", phase: "final_answer", content: [{ type: "output_text", text }] } },
      // store:false: the completed response carries an empty output list (like the real plan route).
      { type: "response.completed", response: { id: "resp_fake", status: "completed", model, output: [], usage } },
    ];
    return new Response(sse(events), { headers });
  }

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const auth = req.headers.get("authorization");
    const full = `${url.origin}${url.pathname}`;
    if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted");
    if (full === `${issuer}/.well-known/jwks.json`) {
      state.requests.push({ path: "/jwks", method: req.method, auth });
      return Response.json({ keys: [jwk] });
    }
    if (full === `${issuer}/api/accounts/oauth/token`) {
      const form = Object.fromEntries(new URLSearchParams(await req.text()));
      state.requests.push({ path: "/token", method: req.method, auth, form });
      if (form.grant_type === "authorization_code") {
        const c = state.codes.get(form.code ?? "");
        state.codes.delete(form.code ?? "");
        if (!c || c.clientId !== form.client_id || c.redirectUri !== form.redirect_uri) return Response.json({ error: "invalid_grant", error_description: "bad code" }, { status: 400 });
        if (createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== c.challenge) return Response.json({ error: "invalid_grant", error_description: "PKCE verifier mismatch" }, { status: 400 });
        return Response.json(await issue(c.clientId, c.nonce, c.scope));
      }
      if (form.grant_type === "refresh_token") {
        const clientId = state.refresh.get(form.refresh_token ?? "");
        if (!clientId) return Response.json({ error: "refresh_token_reused" }, { status: 400 });
        state.refresh.delete(form.refresh_token!); // rotation: each refresh token works once
        const t = await issue(clientId, null);
        return Response.json({ ...t, id_token: undefined });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (full === `${issuer}/api/accounts/oauth/revoke`) {
      const form = Object.fromEntries(new URLSearchParams(await req.text()));
      state.requests.push({ path: "/revoke", method: req.method, auth, form });
      if (form.token) {
        state.refresh.delete(form.token);
        state.revoked.push(form.token);
      }
      return new Response(null, { status: 200 });
    }
    if (full === `${apiBase}/models`) {
      state.requests.push({ path: "/models", method: req.method, auth });
      if (!auth || !state.access.has(auth.replace(/^Bearer /, ""))) return Response.json({ error: { code: "invalid_token", message: "Unauthorized" } }, { status: 401 });
      return Response.json({ models: opts.models ?? FAKE_MODELS });
    }
    if (full === `${apiBase}/responses`) return responses(req, auth);
    // Anything else (chatgpt.com/backend-api, real hosts…) is a test failure.
    throw new Error(`fake-openai: unexpected request to ${full}`);
  };

  /**
   * Play the browser + OpenAI consent page for an authorization URL: returns the callback query the
   * loopback callback would receive (code, state, client_id, scope).
   */
  function consent(authorizeUrl: string, { deny = false, scope: granted = scope }: { deny?: boolean; scope?: string } = {}): URLSearchParams {
    const q = new URL(authorizeUrl).searchParams;
    if (deny) return new URLSearchParams({ state: q.get("state") ?? "", error: "access_denied" });
    const clientId = q.get("client_id") === "dynamic_agent_client" ? `oaiapp_fake_${++state.clientSeq}` : q.get("client_id")!;
    const code = `fake-code-${randomBytes(6).toString("hex")}`;
    state.codes.set(code, { nonce: q.get("nonce") ?? "", clientId, redirectUri: q.get("redirect_uri") ?? "", challenge: q.get("code_challenge") ?? "", scope: granted });
    return new URLSearchParams({ code, state: q.get("state") ?? "", client_id: clientId, scope: granted });
  }

  return {
    fetch: fetchImpl as typeof fetch,
    issuer,
    apiBase,
    consent,
    state,
    setScenario: (s: FakeResponsesScenario) => (state.scenario = s),
    /** Bearer tokens the fake has issued (tests assert none of them leak). */
    issuedSecrets: () => [...state.access, ...state.refresh.keys(), ...state.revoked],
  };
}
export type FakeOpenAI = Awaited<ReturnType<typeof createFakeOpenAI>>;

/** Full fake sign-in (begin → consent → loopback callback → finish) against the fake issuer. */
export async function signInWithFake(auth: { begin(r: string): Promise<string>; finish(p: URLSearchParams): Promise<unknown> }, fake: FakeOpenAI, redirectUri = "http://127.0.0.1:4317/auth/callback"): Promise<void> {
  await auth.finish(fake.consent(await auth.begin(redirectUri)));
}
