// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// OpenAI-compatible Chat Completions adapter (PLAN §12, optional), with a DeepSeek preset.
// No `tools` are sent; a tool call instead of an answer is rejected. The host computes API costs
// from the `prices` table, not inside the adapter. Provider error bodies are never stored.
// The API key comes from the environment only and is held by this object; it is never logged.
import { assertLiveAllowed } from "./live.js";
import { AdapterError, type Adapter, type AdapterCapabilities, type EstimateRequest, type LimitWindowSnapshot, type RunPhaseEvent, type RunRequest, type RunResult } from "./types.js";
import { refuseAttachments } from "./attachments.js";

export interface OpenAICompatibleOptions {
  id?: string;
  /** e.g. https://api.deepseek.com — https only, unless loopback. */
  baseUrl: string;
  apiKey: string;
  /** Model per tier (one model for all tiers is fine). */
  models: Partial<Record<"light" | "standard" | "strong", string>> & { default: string };
  provider?: "deepseek" | "generic";
  maxTokens?: number;
  timeoutMs?: number;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

/** Only https, or plain http to the local machine (local model servers, tests). */
export function assertSafeBaseUrl(raw: string): URL {
  const url = new URL(raw);
  const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error(`Refusing provider base URL ${url.origin}: use https (plain http is allowed only for loopback)`);
  if (url.username || url.password) throw new Error("Provider base URL must not contain credentials");
  return url;
}

/** HTTP status → Covenant HQ error kind. 402 (no balance) and auth errors block for the owner; 429/5xx back off. */
export function mapHttpStatus(status: number): "logic" | "transient" {
  if (status === 429 || status >= 500) return "transient";
  return "logic";
}

interface ChatCompletion {
  model?: string;
  choices?: Array<{ finish_reason?: string | null; message?: { content?: string | null; tool_calls?: unknown[] } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}

export class OpenAICompatibleAdapter implements Adapter {
  readonly id: string;
  readonly billing = "api" as const;
  readonly model: string;
  readonly tierModels: Record<"light" | "standard" | "strong", string>;
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly provider: "deepseek" | "generic";
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly aborts = new Map<string, AbortController>();

  constructor(o: OpenAICompatibleOptions) {
    if (!o.apiKey) throw new Error("openai-compatible: an API key is required (from the environment)");
    const base = assertSafeBaseUrl(o.baseUrl);
    this.endpoint = new URL("chat/completions", base.href.endsWith("/") ? base.href : `${base.href}/`).href;
    this.id = o.id ?? (o.provider === "deepseek" ? "deepseek" : "openai-compatible");
    this.apiKey = o.apiKey;
    this.model = o.models.default;
    this.tierModels = { light: o.models.light ?? o.models.default, standard: o.models.standard ?? o.models.default, strong: o.models.strong ?? o.models.default };
    this.provider = o.provider ?? "generic";
    this.maxTokens = o.maxTokens ?? 4096;
    this.timeoutMs = o.timeoutMs ?? 120_000;
    this.fetchFn = o.fetch ?? fetch;
  }

  capabilities(): AdapterCapabilities {
    return { streaming: false, structuredOutput: true, supportsUsageReporting: true, supportsLimitWindows: false, sideEffectFree: true, dataEgress: "cloud" };
  }

  /** Never include the key in anything that could be logged or displayed. */
  toJSON(): Record<string, unknown> {
    return { id: this.id, endpoint: this.endpoint, model: this.model };
  }

  estimate(req: EstimateRequest): { tokensIn: number; tokensOut: number } {
    const mul = req.tier === "strong" ? 2 : req.tier === "standard" ? 1.5 : 1;
    return { tokensIn: Math.ceil((req.promptChars ?? 2000 + req.spec.length) / 4), tokensOut: Math.round(700 * mul) };
  }

  /** API billing has no subscription windows. */
  limits(): LimitWindowSnapshot[] {
    return [];
  }

  cancel(runId: string): void {
    this.aborts.get(runId)?.abort();
  }

  async run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    refuseAttachments(req, this.id);
    const model = req.model ?? this.tierModels[req.tier];
    const ac = new AbortController();
    this.aborts.set(req.runId, ac);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signals = [ac.signal, timeout, ...(signal ? [signal] : [])];
    onEvent({ type: "phase", phase: "thinking" });
    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: req.prompt?.prefix ?? "" },
            { role: "user", content: req.prompt?.body ?? `${req.title}\n\n${req.spec}` },
          ],
          max_tokens: this.maxTokens,
          stream: false,
          ...(this.provider === "deepseek" ? { thinking: { type: "disabled" } } : {}),
        }),
        signal: AbortSignal.any(signals),
        redirect: "error",
      });
    } catch (err) {
      if (ac.signal.aborted || signal?.aborted) throw new AdapterError("transient", "Run cancelled");
      throw new AdapterError("transient", timeout.aborted ? `${this.id} did not answer within ${this.timeoutMs} ms` : `${this.id} unreachable: ${(err as Error).message}`);
    } finally {
      this.aborts.delete(req.runId);
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new AdapterError(mapHttpStatus(res.status), `${this.id} HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (check the API key in the environment)" : res.status === 402 ? " (account balance)" : ""}`);
    let completion: ChatCompletion | null;
    try {
      completion = text ? (JSON.parse(text) as ChatCompletion) : null;
    } catch {
      completion = null;
    }
    const choice = completion?.choices?.[0];
    if (!choice?.message) throw new AdapterError("logic", `${this.id} returned no message`);
    const content = choice.message.content ?? "";
    const finish = choice.finish_reason ?? "stop";
    if (!content.trim() && (finish === "tool_calls" || (choice.message.tool_calls ?? []).length > 0)) throw new AdapterError("logic", `${this.id} returned a tool call instead of an answer`);
    if (finish === "content_filter") throw new AdapterError("logic", `${this.id} withheld the answer (content filter)`);
    if (finish === "insufficient_system_resource") throw new AdapterError("transient", `${this.id} ran out of capacity mid-answer`);
    onEvent({ type: "phase", phase: "working" });
    const output = finish === "length" ? `${content}\n\n[answer truncated at the token limit]` : content;
    const u = completion?.usage;
    const tokensIn = u?.prompt_tokens ?? 0;
    const usage = u
      ? { tokensIn, tokensOut: u.completion_tokens ?? 0, tokensCached: Math.min(tokensIn, u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0), source: "reported" as const }
      : { ...this.estimate({ title: req.title, spec: req.spec, tier: req.tier, promptChars: req.prompt?.text.length }), tokensCached: 0, source: "estimated" as const };
    onEvent({ type: "phase", phase: "done" });
    return { output, model: completion?.model ?? model, usage, artifacts: output ? [{ name: `${req.taskId}.md`, content: output }] : [], proposals: [] };
  }
}

/**
 * Env-only configuration (requires GUILDHOUSE_ALLOW_LIVE=1):
 *   COVENANT_HQ_OPENAI_COMPAT_BASE_URL (default https://api.deepseek.com), COVENANT_HQ_OPENAI_COMPAT_API_KEY,
 *   COVENANT_HQ_OPENAI_COMPAT_MODEL (default deepseek-chat), COVENANT_HQ_OPENAI_COMPAT_PROVIDER (deepseek|generic).
 */
export function createOpenAICompatibleAdapter(env: Record<string, string | undefined> = process.env, fetchFn?: typeof fetch): OpenAICompatibleAdapter {
  assertLiveAllowed("openai-compatible", env);
  const baseUrl = env.COVENANT_HQ_OPENAI_COMPAT_BASE_URL || "https://api.deepseek.com";
  const provider = (env.COVENANT_HQ_OPENAI_COMPAT_PROVIDER as "deepseek" | "generic" | undefined) || (/deepseek/.test(baseUrl) ? "deepseek" : "generic");
  return new OpenAICompatibleAdapter({ baseUrl, apiKey: env.COVENANT_HQ_OPENAI_COMPAT_API_KEY ?? "", models: { default: env.COVENANT_HQ_OPENAI_COMPAT_MODEL || "deepseek-chat" }, provider, fetch: fetchFn });
}
