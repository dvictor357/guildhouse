// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `local` transport: an OpenAI-compatible chat server on this machine (A3). Guildhouse talks only to the IP literals
// 127.0.0.1 and [::1]: no host names (so no DNS, no rebinding), no redirects, and never through a proxy: requests go out
// on their own HTTP agent, which `--use-env-proxy`, NODE_USE_ENV_PROXY and HTTP(S)_PROXY do not touch. The optional key
// is held here and never logged or echoed. Like every adapter it sends no `tools`: a model's tool calls are text the
// host gates. A quest with an output schema gets `response_format` instead (M3b), and the host validates the reply.
// What the local server does with a prompt is its own business; Guildhouse cannot see or check that.
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import type { Readable } from "node:stream";
import { assertAttachmentIntact, attachmentTokens, describeAttachment, imageDataUrl } from "./attachments.js";
import { assertLiveAllowed } from "./live.js";
import { mapHttpStatus } from "./openai-compatible.js";
import { AdapterError, type AccountStatus, type Adapter, type AdapterCapabilities, type EstimateRequest, type LimitWindowSnapshot, type RunPhaseEvent, type RunRequest, type RunResult } from "./types.js";
import type { CatalogEntry } from "./chatgpt-direct.js";
import type { ModelTier } from "@covenant-hq/core";

export const LOCAL_HOSTS = ["127.0.0.1", "[::1]"] as const;

/** Only http(s) to 127.0.0.1 or [::1], written as IP literals. Anything else, `localhost` included, is refused. */
export function assertLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Refusing local model URL "${raw}": not a URL. Use e.g. http://127.0.0.1:8080/v1`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Refusing local model URL ${url.protocol}//…: use http or https`);
  if (!(LOCAL_HOSTS as readonly string[]).includes(url.hostname)) throw new Error(`Refusing local model host "${url.hostname}": only ${LOCAL_HOSTS.join(" or ")} (IP literals, not names) are allowed`);
  if (url.username || url.password) throw new Error("Local model URL must not contain credentials");
  if (url.search || url.hash) throw new Error("Local model URL must not have a query or fragment");
  return url;
}

/** Our own wording, safe to show. Anything else thrown on the wire is reduced to its code, never its message. */
class LocalError extends Error {}

/** Why a request failed, without echoing anything that may hold a credential or the prompt. */
function safeReason(err: unknown): string {
  if (err instanceof LocalError) return err.message;
  const e = err as { code?: unknown; cause?: { code?: unknown }; name?: unknown };
  const code = typeof e?.code === "string" ? e.code : typeof e?.cause?.code === "string" ? e.cause.code : null;
  return code && /^[A-Z0-9_]{2,40}$/.test(code) ? code : typeof e?.name === "string" && /^[A-Za-z]{2,40}$/.test(e.name) ? e.name : "request failed";
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/**
 * Largest request body sent. Four images at the 4 MiB cap are ~21.4 MiB as base64, plus a prompt well under 1 MiB.
 * llama-server (cpp-httplib) refuses bodies over 100 MiB, so this cap is ours, not the server's.
 */
export const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
// Fresh agents, not the global ones: Node points its global agents (and fetch) at HTTP(S)_PROXY when proxying is on.
const AGENTS = { "http:": new http.Agent({ keepAlive: false }), "https:": new https.Agent({ keepAlive: false }) };
/** Statuses whose `Response` must have a null body: `new Response(body, { status })` throws for any other body. */
const BODYLESS = new Set([101, 204, 205, 304]);
const DECODERS: Record<string, () => zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress> = {
  gzip: zlib.createGunzip,
  "x-gzip": zlib.createGunzip,
  deflate: zlib.createInflate,
  br: zlib.createBrotliDecompress,
};

/** Decoders for a Content-Encoding list, in the order they must be applied. Null: an encoding this client cannot decode. */
function decodersFor(header: string | undefined): Array<() => zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress> | null {
  const tokens = (header ?? "").toLowerCase().split(",").map((t) => t.trim()).filter((t) => t && t !== "identity");
  const out: Array<() => zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress> = [];
  for (const t of tokens.reverse()) {
    const d = DECODERS[t];
    if (!d) return null;
    out.push(d);
  }
  return out;
}

/**
 * The local transport's own `fetch`: loopback only (checked again here), never proxied, never redirected, and it settles
 * only once the whole body has arrived, so a cancel or timeout covers the body too. It asks for an uncompressed body but
 * decodes gzip, deflate and brotli if a server sends one anyway; the size cap counts decoded bytes.
 */
export const loopbackFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> =>
  new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = assertLoopbackUrl(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    } catch (err) {
      return reject(err);
    }
    const signal = init?.signal ?? null;
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    const body = init?.body ?? null;
    if (body !== null && typeof body !== "string") return reject(new LocalError("local model requests must have a string body"));
    const size = body === null ? 0 : Buffer.byteLength(body, "utf8");
    // Counted before connecting: an oversized request never starts.
    if (size > MAX_REQUEST_BYTES) return reject(new LocalError(`request to the local model server is ${size} bytes, over the ${MAX_REQUEST_BYTES}-byte limit`));
    const mod = url.protocol === "https:" ? https : http;
    const headers = new Headers(init?.headers);
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
    const req = mod.request(url, { method: init?.method ?? "GET", headers: Object.fromEntries(headers.entries()), agent: AGENTS[url.protocol as "http:" | "https:"] }, (res) => {
      const decoders = decodersFor(res.headers["content-encoding"]);
      if (!decoders) return req.destroy(new LocalError(`local model server sent an unsupported content-encoding "${String(res.headers["content-encoding"]).slice(0, 40)}"`));
      let src: Readable = res;
      for (const make of decoders) {
        const d = make();
        src.on("error", (e) => d.destroy(e));
        src = src.pipe(d);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      src.on("data", (c: Buffer) => {
        if (tooBig) return;
        size += c.length;
        if (size <= MAX_RESPONSE_BYTES) return void chunks.push(c);
        // Rejected here, not via `req.destroy(err)`: with a fully received (compressed) body no request error would follow.
        tooBig = true;
        chunks.length = 0;
        req.destroy();
        src.destroy();
        fail(new LocalError(`local model server sent more than ${MAX_RESPONSE_BYTES} bytes`));
      });
      src.on("end", () => {
        if (tooBig) return;
        signal?.removeEventListener("abort", onAbort);
        const status = res.statusCode ?? 502;
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : v);
        if (decoders.length) {
          out.delete("content-encoding");
          out.delete("content-length");
        }
        try {
          // Response construction can throw (a status or body it forbids); that must reject, not escape this callback.
          resolve(new Response(BODYLESS.has(status) ? null : Buffer.concat(chunks), { status: status < 200 || status > 599 ? 502 : status, headers: out }));
        } catch {
          fail(new LocalError(`local model server sent a response that could not be read (HTTP ${status})`));
        }
      });
      src.on("error", fail);
      res.on("error", fail);
    });
    function fail(err: unknown) {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    }
    function onAbort() {
      req.destroy();
      fail(signal?.reason ?? new DOMException("aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", fail);
    if (body !== null) req.write(body);
    req.end();
  })) as typeof fetch;

export interface LocalModelOptions {
  baseUrl: string;
  /** Optional; sent as a Bearer token to the local server only. */
  apiKey?: string;
  /** Pin one model for every tier. Unset: chosen from the server's model list. */
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /** Injected for tests (the in-process fake server). Without it, live must be allowed (GUILDHOUSE_ALLOW_LIVE=1). */
  fetch?: typeof fetch;
  /**
   * The served model reads images (GUILDHOUSE_LOCAL_VISION=1). Guildhouse cannot tell on its own, so it is off unless the
   * owner says so; a quest with images is then blocked with that reason, never sent without them.
   */
  vision?: boolean;
}

interface ChatCompletion {
  model?: string;
  choices?: Array<{ finish_reason?: string | null; message?: { content?: string | null; tool_calls?: unknown[] } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

const CATALOG_TIMEOUT_MS = 5_000;

export class LocalModelAdapter implements Adapter {
  readonly id = "local";
  readonly billing = "local" as const;
  readonly model: string;
  /** GUILDHOUSE_LOCAL_MODEL: every tier runs this model, whatever the catalog holds. */
  readonly pinnedModel: string | null;
  tierModels: Record<ModelTier, string | null>;
  onLimits: ((snaps: LimitWindowSnapshot[]) => void) | null = null;
  private readonly base: URL;
  private readonly apiKey: string | null;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly vision: boolean;
  private readonly aborts = new Map<string, AbortController>();

  constructor(o: LocalModelOptions) {
    // The adapter, not just the runtime, is behind the switch: only a test that injects its own fetch skips it.
    if (!o.fetch) assertLiveAllowed("local", o.env ?? process.env);
    const base = assertLoopbackUrl(o.baseUrl);
    this.base = new URL(base.href.endsWith("/") ? base.href : `${base.href}/`);
    this.apiKey = o.apiKey?.trim() || null;
    // A header cannot carry these, and Node's refusal would quote the value: refuse here, without it.
    if (this.apiKey && !/^[\x21-\x7e]+$/.test(this.apiKey)) throw new Error("GUILDHOUSE_LOCAL_API_KEY has characters an HTTP header cannot carry (spaces, line breaks or non-ASCII)");
    this.model = o.model?.trim() || "local";
    this.pinnedModel = o.model?.trim() || null;
    this.tierModels = { light: this.pinnedModel, standard: this.pinnedModel, strong: this.pinnedModel };
    this.maxTokens = o.maxTokens ?? 2048;
    this.timeoutMs = o.timeoutMs ?? 300_000;
    this.fetchFn = o.fetch ?? loopbackFetch;
    this.vision = o.vision ?? false;
  }

  capabilities(): AdapterCapabilities {
    return { streaming: false, structuredOutput: false, supportsUsageReporting: true, supportsLimitWindows: false, sideEffectFree: false, dataEgress: "none", reasoningEffort: false, maxOutputTokens: false, vision: this.vision, responseSchema: true };
  }

  /** Never include the key in anything that could be logged or displayed. */
  toJSON(): Record<string, unknown> {
    return { id: this.id, baseUrl: this.base.origin, model: this.model, key: this.apiKey ? "set" : "none", vision: this.vision };
  }

  private headers(json: boolean): Record<string, string> {
    return { ...(json ? { "content-type": "application/json" } : {}), ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) };
  }

  private url(path: string): string {
    return new URL(path, this.base).href;
  }

  estimate(req: EstimateRequest): { tokensIn: number; tokensOut: number } {
    const mul = req.tier === "strong" ? 2 : req.tier === "standard" ? 1.5 : 1;
    return { tokensIn: Math.ceil((req.promptChars ?? 2000 + req.title.length + req.spec.length) / 4) + (req.imageTokens ?? 0), tokensOut: Math.round(Math.min(this.maxTokens, 800 * mul)) };
  }

  limits(): LimitWindowSnapshot[] {
    return [];
  }
  async refreshLimits(): Promise<LimitWindowSnapshot[]> {
    return [];
  }

  async modelCatalog(): Promise<CatalogEntry[]> {
    const res = await this.fetchFn(this.url("models"), { headers: this.headers(false), redirect: "error", signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    if (!res.ok) throw new LocalError(`local model server HTTP ${res.status} on /models`);
    const body = (await res.json().catch(() => null)) as { data?: Array<{ id?: unknown }> } | null;
    const ids = (body?.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0);
    return ids.map((id, i) => ({ id, isDefault: this.pinnedModel ? id === this.pinnedModel : i === 0 }));
  }

  /** "Signed in" here means reachable and serving a model Guildhouse can use. No account exists. */
  async accountStatus(): Promise<AccountStatus> {
    return (await this.modelStatus()).account;
  }

  /** Get readiness and routing candidates from the same /models response. */
  async modelStatus(): Promise<{ account: AccountStatus; catalog: CatalogEntry[] }> {
    const base = { authMode: this.apiKey ? "apiKey" : "none", planType: "local", version: null };
    try {
      const catalog = await this.modelCatalog();
      const ids = catalog.map((m) => m.id);
      const pinned = this.pinnedModel;
      const error = ids.length === 0 ? `the local model server at ${this.base.origin} lists no models` : pinned && !ids.includes(pinned) ? `model "${pinned}" is not served at ${this.base.origin} (it has: ${ids.slice(0, 5).join(", ")})` : null;
      return { account: { ...base, available: true, signedIn: error === null, error }, catalog };
    } catch (err) {
      return { account: { ...base, available: false, signedIn: false, error: `local model server at ${this.base.origin} is not reachable (${safeReason(err)})` }, catalog: [] };
    }
  }

  cancel(runId: string): void {
    this.aborts.get(runId)?.abort();
  }

  async close(): Promise<void> {
    for (const ac of this.aborts.values()) ac.abort();
  }

  async run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    const model = req.model ?? this.tierModels[req.tier] ?? this.tierModels.light;
    if (!model) throw new AdapterError("logic", "no local model chosen: set GUILDHOUSE_LOCAL_MODEL or serve at least one model");
    const images = req.attachments ?? [];
    if (images.length && !this.vision) throw new AdapterError("logic", `this quest has ${images.length} image input(s) and the local model is not marked as reading images. Set GUILDHOUSE_LOCAL_VISION=1 if it does (e.g. MiniCPM-V); nothing was sent.`);
    for (const a of images) assertAttachmentIntact(a);
    // The array form only when there are images: some servers refuse it for text-only models.
    const user = req.prompt?.body ?? `${req.title}\n\n${req.spec}`;
    const after = req.afterImages ? [{ type: "text", text: req.afterImages }] : [];
    // An empty body sends no text before the images: the verify pass puts the image first, so system + image is one prefix.
    const lead = user ? [{ type: "text", text: user }] : [];
    const content = images.length ? [...lead, ...images.map((a) => ({ type: "image_url", image_url: { url: imageDataUrl(a) } })), ...after] : req.afterImages ? (user ? `${user}\n\n${req.afterImages}` : req.afterImages) : user;
    // A turn whose prompt has no system text sends no empty system message.
    const system = req.prompt?.prefix === "" ? [] : [{ role: "system", content: req.prompt?.prefix ?? "" }];
    const ac = new AbortController();
    this.aborts.set(req.runId, ac);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    onEvent({ type: "phase", phase: "thinking" });
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(this.url("chat/completions"), {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify({
          model,
          messages: [...system, { role: "user", content }],
          max_tokens: req.maxOutputTokens ?? this.maxTokens,
          stream: false,
          // llama-server's documented OpenAI wrapper form (tools/server README, build b1b770d90): it compiles the schema to a
          // grammar, so decoding cannot leave it. The host checks the reply anyway.
          ...(req.responseSchema ? { response_format: { type: "json_schema", json_schema: { name: req.responseSchema.name, strict: true, schema: req.responseSchema.schema } } } : {}),
          // Greedy decoding. In llama-server b1b770d90 temperature is the last sampler and keeps only the top token at <= 0,
          // so this one field is enough: top-k/top-p/min-p run before it and cannot change that token, and the penalties,
          // DRY and XTC are off unless the server was started with them. Other turns keep the server's sampling.
          ...(req.greedy ? { temperature: 0 } : {}),
        }),
        signal: AbortSignal.any([ac.signal, timeout, ...(signal ? [signal] : [])]),
        redirect: "error",
      });
      // Still inside the cancel and timeout scope: a stalled body is cancellable and retried like a stalled header.
      text = await res.text();
    } catch (err) {
      if (ac.signal.aborted || signal?.aborted) throw new AdapterError("transient", "Run cancelled");
      if (err instanceof LocalError && /over the \d+-byte limit/.test(err.message)) throw new AdapterError("logic", `${err.message}${images.length ? `; images: ${images.map(describeAttachment).join(", ")}` : ""}`);
      throw new AdapterError("transient", timeout.aborted ? `local model did not answer within ${this.timeoutMs} ms` : `local model server unreachable (${safeReason(err)})`);
    } finally {
      this.aborts.delete(req.runId);
    }
    // The body is never echoed: it may hold the prompt.
    if (!res.ok) throw new AdapterError(mapHttpStatus(res.status), `local model server HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (check GUILDHOUSE_LOCAL_API_KEY)" : res.status === 404 ? ` (is "${model}" served?)` : ""}`);
    let completion: ChatCompletion | null;
    try {
      completion = text ? (JSON.parse(text) as ChatCompletion) : null;
    } catch {
      completion = null;
    }
    const choice = completion?.choices?.[0];
    if (!choice?.message) throw new AdapterError("logic", "local model returned no message");
    const answer = choice.message.content ?? "";
    const finish = choice.finish_reason ?? "stop";
    if (!answer.trim() && (finish === "tool_calls" || (choice.message.tool_calls ?? []).length > 0)) throw new AdapterError("logic", "local model returned a native tool call instead of an answer; Guildhouse tools are text blocks the host checks");
    if (finish === "content_filter") throw new AdapterError("logic", "local model withheld the answer (content filter)");
    if (finish === "insufficient_system_resource") throw new AdapterError("transient", "local model ran out of capacity mid-answer");
    onEvent({ type: "phase", phase: "working" });
    const u = completion?.usage;
    const usage =
      u && typeof u.prompt_tokens === "number"
        ? { tokensIn: u.prompt_tokens, tokensOut: u.completion_tokens ?? 0, tokensCached: 0, source: "reported" as const }
        : { ...this.estimate({ title: req.title, spec: req.spec, tier: req.tier, promptChars: req.prompt?.text.length, imageTokens: attachmentTokens(images) }), tokensOut: Math.ceil(answer.length / 4), tokensCached: 0, source: "estimated" as const };
    onEvent({ type: "phase", phase: "done" });
    return {
      output: answer,
      model: completion?.model ?? model,
      usage,
      artifacts: answer ? [{ name: `${req.taskId}.md`, content: answer }] : [],
      proposals: [],
      ...(finish === "length" ? { truncated: { reason: "length" } } : {}),
    };
  }
}

/**
 * Env-only configuration (requires GUILDHOUSE_ALLOW_LIVE=1):
 *   GUILDHOUSE_LOCAL_BASE_URL (required, e.g. http://127.0.0.1:8080/v1), GUILDHOUSE_LOCAL_MODEL (optional),
 *   GUILDHOUSE_LOCAL_API_KEY (optional), GUILDHOUSE_LOCAL_VISION=1 (optional: the model reads images).
 */
export function localOptionsFromEnv(env: Record<string, string | undefined> = process.env): LocalModelOptions {
  const baseUrl = env.GUILDHOUSE_LOCAL_BASE_URL?.trim();
  if (!baseUrl) throw new Error("local transport needs GUILDHOUSE_LOCAL_BASE_URL, e.g. http://127.0.0.1:8080/v1 (127.0.0.1 or [::1] only)");
  return { baseUrl, apiKey: env.GUILDHOUSE_LOCAL_API_KEY, model: env.GUILDHOUSE_LOCAL_MODEL, vision: env.GUILDHOUSE_LOCAL_VISION?.trim() === "1", env };
}

/** Live factory: always behind the switch. Tests construct `LocalModelAdapter` with an injected fetch instead. */
export function createLocalModelAdapter(env: Record<string, string | undefined> = process.env): LocalModelAdapter {
  assertLiveAllowed("local", env);
  return new LocalModelAdapter(localOptionsFromEnv(env));
}
