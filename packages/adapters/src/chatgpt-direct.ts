// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `chatgpt-direct`: Responses API on the owner's ChatGPT plan through Sign in with ChatGPT (SIWC).
// Only `response.completed` counts; `output_item.done` supplies items for store:false. The adapter
// filters phases to the final answer, normalizes usage, maps usage limits to limit_reached without an
// inferred reset time, and caches the tier → model catalog for 10 minutes.
// It uses a prompt_cache_key per company and an opportunistic, undocumented usage meter from `x-codex-*` response
// headers (labelled `header-undocumented`; the adapter works fully without them).
// Never calls chatgpt.com/backend-api, never reads ~/.codex, never logs tokens or header values.
import { createHash } from "node:crypto";
import type { LimitWindow, ModelTier } from "@covenant-hq/core";
import { CHATGPT_USAGE_URL, ChatgptAuthError, type ChatgptStatus } from "./chatgpt-auth.js";
import { assertLiveAllowed } from "./live.js";
import { AdapterError, type AccountStatus, type Adapter, type AdapterCapabilities, type EstimateRequest, type LimitWindowSnapshot, type RunPhaseEvent, type RunRequest, type RunResult, type Usage } from "./types.js";
import { refuseAttachments } from "./attachments.js";

export const CHATGPT_API_BASE_URL = "https://api.openai.com/v1";
const CATALOG_TTL_MS = 10 * 60_000;

/** The undocumented usage headers we look for (names only are ever logged). */
export const USAGE_HEADER_PREFIX = "x-codex-";

export interface CatalogEntry {
  id: string;
  displayName?: string;
  isDefault?: boolean;
  hidden?: boolean;
}

export interface ChatgptAuthLike {
  accessToken(): Promise<string>;
  account(): string;
  status(): Promise<ChatgptStatus>;
}

export interface ChatgptDirectOptions {
  id?: string;
  auth: ChatgptAuthLike;
  baseURL?: () => string;
  /** Injected for tests and `--fake` (the in-process fake). Without it, live must be allowed. */
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  tierModels?: Partial<Record<ModelTier, string | null>>;
  turnTimeoutMs?: number;
  /** Send `prompt_cache_key` (one per company). Dropped automatically if the route rejects it. */
  promptCacheKey?: boolean;
  /** Diagnostics sink. Receives header NAMES only, never values. */
  log?: (line: string) => void;
  now?: () => number;
}

/** Responses usage → counts (input includes cached; output includes reasoning). Null when nothing is reported. */
export function normalizeResponsesUsage(u: unknown): Omit<Usage, "source"> | null {
  if (!u || typeof u !== "object") return null;
  const o = u as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const tokensIn = n(o.input_tokens);
  const tokensOut = n(o.output_tokens);
  const tokensCached = n((o.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  const tokensReasoning = n((o.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens);
  if (tokensIn === null && tokensOut === null) return null;
  return { tokensIn: tokensIn ?? 0, tokensOut: tokensOut ?? 0, tokensCached: tokensCached ?? 0, ...(tokensReasoning !== null ? { tokensReasoning } : {}) };
}

const toIso = (v: string | null): string | null => {
  if (v === null || v.trim() === "") return null;
  const num = Number(v);
  if (Number.isFinite(num) && num > 0) return new Date(num < 1e12 ? num * 1000 : num).toISOString();
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/**
 * Parse `x-codex-{primary,secondary}-{used-percent,window-minutes,reset-at}` if present. Undocumented for SIWC,
 * so the result is labelled `header-undocumented` and an empty list is the normal case.
 */
export function parseUsageHeaders(headers: Headers): LimitWindowSnapshot[] {
  const out: LimitWindowSnapshot[] = [];
  const seen = new Set<LimitWindow>();
  (["primary", "secondary"] as const).forEach((slot, i) => {
    const pct = Number(headers.get(`x-codex-${slot}-used-percent`));
    if (headers.get(`x-codex-${slot}-used-percent`) === null || !Number.isFinite(pct)) return;
    const minsRaw = headers.get(`x-codex-${slot}-window-minutes`);
    const mins = minsRaw !== null && Number.isFinite(Number(minsRaw)) ? Number(minsRaw) : null;
    let window: LimitWindow = mins !== null ? (mins <= 360 ? "5h" : mins >= 6 * 24 * 60 ? "weekly" : i === 0 ? "5h" : "weekly") : i === 0 ? "5h" : "weekly";
    if (seen.has(window)) window = window === "5h" ? "weekly" : "5h";
    seen.add(window);
    out.push({ window, usedPct: Math.max(0, Math.min(100, pct)), resetsAt: toIso(headers.get(`x-codex-${slot}-reset-at`)), source: "header-undocumented" });
  });
  return out;
}

/** ChatGPT plan catalog `{models:[{slug,display_name,visibility}]}` or Platform `{data:[{id}]}` → entries in server order. */
export function parseCatalog(body: unknown): CatalogEntry[] | null {
  const b = body as { models?: unknown; data?: unknown } | null;
  if (Array.isArray(b?.models)) {
    const list = (b.models as Array<Record<string, unknown>>).filter((m) => typeof m?.slug === "string").map((m) => ({ id: String(m.slug), displayName: typeof m.display_name === "string" ? m.display_name : String(m.slug), hidden: m.visibility !== "list" }));
    const firstVisible = list.find((m) => !m.hidden);
    return list.map((m) => ({ ...m, isDefault: m === firstVisible }));
  }
  if (Array.isArray(b?.data)) {
    const list = (b.data as Array<Record<string, unknown>>).filter((m) => typeof m?.id === "string").map((m) => ({ id: String(m.id), displayName: String(m.id), hidden: false }));
    return list.map((m, i) => ({ ...m, isDefault: i === 0 }));
  }
  return null;
}

interface ProviderError {
  code: string;
  param: string | null;
  message: string;
}
const parseError = (text: string): ProviderError => {
  try {
    const b = JSON.parse(text) as Record<string, unknown>;
    const e = (typeof b.error === "string" ? { message: b.error, code: b.code } : (b.error ?? {})) as Record<string, unknown>;
    return { code: String(e.code ?? ""), param: typeof e.param === "string" ? e.param : null, message: String(e.message ?? b.detail ?? e.code ?? "").slice(0, 300) };
  } catch {
    return { code: "", param: null, message: text.slice(0, 300) };
  }
};

const USAGE_LIMIT_MESSAGE = `ChatGPT plan usage limit reached. Review your plan or Covenant HQ's app limit at ${CHATGPT_USAGE_URL}. Paused; no reset time is inferred.`;

/** SIWC error codes (developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery). */
function planError(e: ProviderError): AdapterError | null {
  if (e.code === "subscription_sharing_usage_limit_exceeded") return new AdapterError("limit_reached", USAGE_LIMIT_MESSAGE, null);
  if (e.code === "subscription_sharing_user_not_eligible") return new AdapterError("logic", `This ChatGPT account cannot use its plan here: ${e.message}`);
  if (e.code === "subscription_sharing_unsupported_capability") return new AdapterError("logic", `ChatGPT plan does not support part of this request${e.param ? ` (${e.param})` : ""}: ${e.message}`);
  if (/^subscription_sharing_(usage|user)_unavailable$/.test(e.code)) return new AdapterError("transient", "ChatGPT plan is temporarily unavailable; retrying with backoff.");
  return null;
}

/** A 400 about this request field, whatever error code the route uses. `param` decides when the route sends one. */
const names400 = (status: number, text: string, field: RegExp): boolean => {
  if (status !== 400) return false;
  const e = parseError(text);
  return field.test(e.param ?? e.message);
};
const EFFORT_FIELD = /reasoning|effort/i;
const MAX_OUTPUT_FIELD = /max_output_tokens/i;
const CACHE_KEY_FIELD = /prompt_cache_key/i;

function httpError(status: number, text: string, effort?: string | null): AdapterError {
  const e = parseError(text);
  const suffix = e.message ? `: ${e.message}` : ".";
  // Checked first: the plan route may word this as subscription_sharing_unsupported_capability.
  if (effort && names400(status, text, EFFORT_FIELD)) return new AdapterError("logic", `ChatGPT: the model does not accept reasoning effort "${effort}"${suffix}`, null, null, "effort_rejected");
  const plan = planError(e);
  if (plan) return plan;
  if (status === 401 || status === 403) return new AdapterError("logic", `ChatGPT rejected the sign-in (${status})${suffix} Sign in again in Settings, then unblock the task.`);
  if (status === 429) return new AdapterError("transient", `ChatGPT rate limit (429)${suffix}`);
  if (status >= 500) return new AdapterError("transient", `ChatGPT returned ${status}${suffix}`);
  return new AdapterError("logic", `ChatGPT returned ${status}${suffix}`);
}

function streamFailure(e: Record<string, unknown> | undefined): AdapterError {
  const err: ProviderError = { code: String(e?.code ?? ""), param: typeof e?.param === "string" ? e.param : null, message: String(e?.message ?? e?.code ?? "unknown error").slice(0, 300) };
  return planError(err) ?? new AdapterError(/rate_limit/.test(err.code) ? "transient" : "logic", `ChatGPT response failed: ${err.message}`);
}

/**
 * Read the SSE stream until `response.completed`. A response stopped by the output ceiling (`response.incomplete`,
 * or a completed response with status incomplete) is returned with what was written so far, in `partialText`
 * (items are often unfinished then, so only the text deltas have it). Any other end is an error.
 */
async function completed(stream: ReadableStream<Uint8Array>, onFirst: () => void): Promise<Record<string, unknown>> {
  const reader = stream.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  let buffer = "";
  const items: unknown[] = [];
  const phases = new Map<number, unknown>();
  let partialText = "";
  let first = true;
  try {
    for (;;) {
      const chunk = await reader.read();
      buffer += chunk.value ?? "";
      // An event is dispatched only at its blank line; a partial one waits for the next chunk.
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      for (const raw of events) {
        const data = raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data || data === "[DONE]") continue;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(data) as Record<string, unknown>;
        } catch {
          throw new AdapterError("transient", "ChatGPT sent an unreadable stream event.");
        }
        if (first) {
          first = false;
          onFirst();
        }
        const response = event.response as Record<string, unknown> | undefined;
        if (event.type === "response.output_item.done" && event.item) items[typeof event.output_index === "number" ? event.output_index : items.length] = event.item;
        if (event.type === "response.output_item.added" && typeof event.output_index === "number") phases.set(event.output_index, (event.item as Record<string, unknown> | undefined)?.phase);
        if (event.type === "response.output_text.delta" && typeof event.delta === "string" && phases.get(event.output_index as number) !== "commentary") partialText += event.delta;
        if (event.type === "response.completed" || event.type === "response.incomplete") {
          const reason = String((response?.incomplete_details as Record<string, unknown> | undefined)?.reason ?? "unknown reason");
          const incomplete = event.type === "response.incomplete" || response?.status === "incomplete";
          if (incomplete && reason !== "max_output_tokens") throw new AdapterError("transient", `ChatGPT stopped before finishing (${reason}).`);
          const whole = Array.isArray(response?.output) && response.output.length ? response : { ...response, output: items.filter(Boolean) };
          return incomplete ? { ...whole, truncatedReason: reason, partialText } : whole;
        }
        if (event.type === "response.failed") throw streamFailure(response?.error as Record<string, unknown> | undefined);
        if (event.type === "error") throw streamFailure((event.error as Record<string, unknown> | undefined) ?? event);
      }
      if (chunk.done) throw new AdapterError("transient", "ChatGPT closed the stream before the response completed.");
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Only the final answer counts: with phases, commentary messages are dropped. Refusal → logic error. */
export function outputText(response: Record<string, unknown>): string {
  const messages = ((response.output as Array<Record<string, unknown>> | undefined) ?? []).filter((i) => i.type === "message");
  const final = messages.some((m) => m.phase) ? messages.filter((m) => m.phase === "final_answer") : messages;
  let text = "";
  for (const item of final)
    for (const part of (item.content as Array<Record<string, unknown>> | undefined) ?? []) {
      if (part.type === "refusal") throw new AdapterError("logic", `The model declined this task: ${String(part.refusal ?? "").slice(0, 300)}`);
      if (part.type === "output_text") text += String(part.text ?? "");
    }
  if (!text) throw new AdapterError("transient", "ChatGPT completed without any output.");
  return text;
}

/** What a cut-off response managed to write: finished items if any, else the streamed text. May be empty. */
function partialOutput(response: Record<string, unknown>): string {
  try {
    return outputText(response);
  } catch (e) {
    if (e instanceof AdapterError && e.kind === "transient") return String(response.partialText ?? "");
    throw e;
  }
}

export class ChatgptDirectAdapter implements Adapter {
  readonly id: string;
  readonly billing = "subscription" as const;
  readonly model = "chatgpt-default";
  private readonly auth: ChatgptAuthLike;
  private readonly baseURL: () => string;
  private readonly request: typeof fetch;
  private readonly turnTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private sendCacheKey: boolean;
  /** False once the route refused `max_output_tokens`; the answer budget is then prompt-level only. */
  maxOutputAccepted = true;
  private headerNamesLogged = false;
  private latestLimits: LimitWindowSnapshot[] = [];
  private catalog: { account: string; at: number; list: Promise<CatalogEntry[]> } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly active = new Map<string, AbortController>();
  tierModels: Record<ModelTier, string | null>;
  /** Called when a response carries usage headers (the orchestrator stores them as snapshots). */
  onLimits: ((snaps: LimitWindowSnapshot[]) => void) | null = null;

  constructor(opts: ChatgptDirectOptions) {
    const env = opts.env ?? process.env;
    if (!opts.fetch) assertLiveAllowed("chatgpt-direct", env);
    this.id = opts.id ?? "chatgpt-direct";
    this.auth = opts.auth;
    this.baseURL = opts.baseURL ?? (() => env.COVENANT_HQ_CHATGPT_API_BASE_URL || CHATGPT_API_BASE_URL);
    const f = opts.fetch ?? globalThis.fetch;
    this.request = (...a) => f(...a);
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 180_000;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.sendCacheKey = opts.promptCacheKey ?? env.COVENANT_HQ_PROMPT_CACHE_KEY !== "0";
    this.tierModels = { light: null, standard: null, strong: null, ...opts.tierModels };
  }

  capabilities(): AdapterCapabilities {
    return { streaming: true, structuredOutput: false, supportsUsageReporting: true, supportsLimitWindows: false, sideEffectFree: false, dataEgress: "cloud", reasoningEffort: true, maxOutputTokens: true };
  }

  /** Rough pre-run estimate (no tokenizer): prompt chars / 4 plus a tier-scaled answer budget. Labelled estimated. */
  estimate(req: EstimateRequest): { tokensIn: number; tokensOut: number } {
    const mul = req.tier === "strong" ? 2 : req.tier === "standard" ? 1.5 : 1;
    const chars = req.promptChars ?? 2000 + req.title.length + req.spec.length;
    return { tokensIn: Math.ceil(chars / 4) + 500, tokensOut: Math.round(800 * mul) };
  }

  /** Header-based windows, if the route ever sent them (undocumented; usually empty). */
  limits(): LimitWindowSnapshot[] {
    const now = this.now();
    return this.latestLimits.filter((l) => !l.resetsAt || Date.parse(l.resetsAt) > now);
  }

  private async token(): Promise<string> {
    try {
      return await this.auth.accessToken();
    } catch (e) {
      if (e instanceof ChatgptAuthError) throw new AdapterError(e.kind === "network" ? "transient" : "logic", e.message);
      throw e;
    }
  }

  /** Signed in + plan usage granted. Only the masked status is used; no tokens, no account ids. */
  async accountStatus(): Promise<AccountStatus> {
    try {
      const s = await this.auth.status();
      return { available: true, signedIn: s.planEnabled, authMode: s.connected ? "chatgpt" : null, planType: null, version: "responses", error: s.connected && !s.planEnabled ? "Signed in, but ChatGPT plan usage was not allowed. Sign in again and allow it." : null };
    } catch (e) {
      return { available: false, signedIn: false, authMode: null, planType: null, version: null, error: (e as Error).message };
    }
  }

  /** `GET /v1/models`, cached 10 minutes per account; a failed fetch is not cached. */
  modelCatalog(): Promise<CatalogEntry[]> {
    const account = this.auth.account();
    if (this.catalog && this.catalog.account === account && this.now() - this.catalog.at < CATALOG_TTL_MS) return this.catalog.list;
    const list = (async () => {
      const key = await this.token();
      let r: Response;
      try {
        r = await this.request(`${this.baseURL().replace(/\/+$/, "")}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
      } catch (e) {
        throw new AdapterError("transient", `ChatGPT model list could not be reached (${(e as Error).message}).`);
      }
      if (!r.ok) throw httpError(r.status, await r.text().catch(() => ""));
      const models = parseCatalog(await r.json().catch(() => null));
      if (!models) throw new AdapterError("logic", "ChatGPT returned a model list in an unknown format.");
      return models;
    })();
    const entry = { account, at: this.now(), list };
    this.catalog = entry;
    list.catch(() => {
      if (this.catalog === entry) this.catalog = null;
    });
    return list;
  }

  /** Reads limits from headers only; there is no documented window API for SIWC. */
  refreshLimits(): Promise<LimitWindowSnapshot[]> {
    return Promise.resolve(this.limits());
  }

  cancel(runId: string): void {
    this.active.get(runId)?.abort(new Error("cancelled"));
  }

  run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    try {
      refuseAttachments(req, this.id);
    } catch (err) {
      return Promise.reject(err);
    }
    const p = this.chain.then(() => this.runOne(req, onEvent, signal));
    this.chain = p.catch(() => undefined);
    return p;
  }

  private noteHeaders(headers: Headers): void {
    const names = [...headers.keys()].filter((k) => k.toLowerCase().startsWith(USAGE_HEADER_PREFIX)).sort();
    if (!this.headerNamesLogged) {
      this.headerNamesLogged = true;
      this.log(names.length ? `chatgpt-direct: undocumented usage headers present: ${names.join(", ")}` : "chatgpt-direct: no usage headers on responses (5h window not reported)");
    }
    const snaps = parseUsageHeaders(headers);
    if (snaps.length) {
      this.latestLimits = snaps;
      this.onLimits?.(snaps);
    }
  }

  private async runOne(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    if (signal?.aborted) throw new AdapterError("transient", "Run cancelled");
    const cancel = new AbortController();
    this.active.set(req.runId, cancel);
    const timeout = AbortSignal.timeout(this.turnTimeoutMs);
    const all = AbortSignal.any([cancel.signal, timeout, ...(signal ? [signal] : [])]);
    const aborted = (): AdapterError => new AdapterError("transient", timeout.aborted ? `ChatGPT turn exceeded ${this.turnTimeoutMs} ms` : "Run cancelled");
    try {
      const key = await this.token();
      const model = req.model ?? this.tierModels[req.tier] ?? (await this.modelCatalog().then((l) => l.find((m) => m.isDefault)?.id ?? l[0]?.id ?? null));
      if (!model) throw new AdapterError("logic", "ChatGPT: this account lists no models.");
      const instructions = req.prompt?.prefix ?? "You are an employee in Covenant HQ. Answer in plain text.";
      const input = req.prompt?.body ?? `${req.title}\n\n${req.spec}`;
      const cacheKey = `chq-${createHash("sha256").update(req.companyId).digest("hex").slice(0, 24)}`;
      let withKey = this.sendCacheKey;
      let effort = req.effort ?? null;
      let maxOutput = this.maxOutputAccepted ? (req.maxOutputTokens ?? null) : null;
      let effortRejected: RunResult["effortRejected"];
      const send = async (): Promise<Response> => {
        const body = { model, instructions, input: [{ role: "user", content: input }], store: false, stream: true, ...(effort ? { reasoning: { effort } } : {}), ...(maxOutput ? { max_output_tokens: maxOutput } : {}), ...(withKey ? { prompt_cache_key: cacheKey } : {}) };
        try {
          return await this.request(`${this.baseURL().replace(/\/+$/, "")}/responses`, { method: "POST", signal: all, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(body) });
        } catch (e) {
          if (all.aborted) throw aborted();
          throw new AdapterError("transient", `ChatGPT could not be reached (${(e as Error).message}).`);
        }
      };
      onEvent({ type: "phase", phase: "thinking" });
      let r = await send();
      // A 400 costs no tokens. Each pass removes one optional field, so this ends after at most three retries.
      while (!r.ok && r.status === 400) {
        const text = await r.text().catch(() => "");
        if (withKey && names400(r.status, text, CACHE_KEY_FIELD)) {
          // The route does not take prompt_cache_key: drop it for the rest of this process.
          this.sendCacheKey = withKey = false;
          this.log("chatgpt-direct: prompt_cache_key not accepted; sending without it");
        } else if (maxOutput && names400(r.status, text, MAX_OUTPUT_FIELD)) {
          this.maxOutputAccepted = false;
          maxOutput = null;
          this.log("chatgpt-direct: max_output_tokens not accepted; the answer budget is prompt-level only");
        } else if (effort && req.effortFallback && names400(r.status, text, EFFORT_FIELD)) {
          effortRejected = { effort, message: httpError(r.status, text, effort).message };
          effort = null;
        } else {
          this.noteHeaders(r.headers);
          throw httpError(r.status, text, effort);
        }
        r = await send();
      }
      this.noteHeaders(r.headers);
      if (!r.ok) throw httpError(r.status, await r.text().catch(() => ""), effort);
      if (!r.body) throw new AdapterError("transient", "ChatGPT returned no stream.");
      let response: Record<string, unknown>;
      try {
        response = await completed(r.body, () => onEvent({ type: "phase", phase: "working" }));
      } catch (e) {
        if (all.aborted) throw aborted();
        if (e instanceof AdapterError) throw e;
        throw new AdapterError("transient", `ChatGPT stream was interrupted (${(e as Error).message}).`);
      }
      const usage = normalizeResponsesUsage(response.usage);
      const truncatedReason = typeof response.truncatedReason === "string" ? response.truncatedReason : null;
      const output = truncatedReason ? partialOutput(response) : outputText(response);
      onEvent({ type: "phase", phase: "done" });
      return {
        output,
        model: typeof response.model === "string" ? response.model : model,
        usage: usage ? { ...usage, source: "reported" } : { ...this.estimate({ title: req.title, spec: req.spec, tier: req.tier, promptChars: req.prompt?.text.length }), tokensCached: 0, source: "estimated" },
        artifacts: [{ name: `${req.taskId}.md`, content: output }],
        proposals: [],
        limitSnapshot: this.limits().length ? this.limits() : undefined,
        ...(truncatedReason ? { truncated: { reason: truncatedReason } } : {}),
        ...(effortRejected ? { effortRejected } : {}),
      };
    } finally {
      this.active.delete(req.runId);
    }
  }

  close(): Promise<void> {
    for (const c of this.active.values()) c.abort(new Error("closed"));
    return Promise.resolve();
  }
}
