// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Codex App Server adapter (PLAN §12). Tool-bearing features are disabled at launch; the adapter
// declines server approval requests over the line-delimited JSON-RPC protocol.
//   - one pooled `codex app-server` process (lazy start, restart after exit, idle shutdown) instead of
//     one per turn: there is one shared plan and global concurrency 1, and a long-lived connection keeps
//     the `account/rateLimits/updated` subscription alive between runs;
//   - one ephemeral thread per run, cwd = the company workspace dir, read-only sandbox, no network;
//   - usage in/out/cached, rate-limit windows (`account/rateLimits/read` + `updated`, source `reported`),
//     account state (`account/read`: signed in + plan type only), and `model/list` as a tier catalog;
//   - errors mapped to the Covenant HQ AdapterError kinds (limit_reached carries resets_at).
// Covenant HQ never reads, copies, logs or stores ChatGPT/Codex tokens: Codex owns its login. We read no
// files under ~/.codex, call no private ChatGPT endpoints, and drop every account field except
// `type` and `planType` (email and account ids are never kept).
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { LimitWindow, ModelTier } from "@covenant-hq/core";
import { assertLiveAllowed } from "./live.js";
import { AdapterError, type AccountStatus, type Adapter, type AdapterCapabilities, type EstimateRequest, type LimitWindowSnapshot, type RunPhaseEvent, type RunRequest, type RunResult } from "./types.js";
import { refuseAttachments } from "./attachments.js";

/** Codex features that give the agent tools or side effects. Disabled on every launch (checked against codex-cli 0.166.0). */
export const CODEX_DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "image_generation",
  "plugins",
  "remote_plugin",
  "multi_agent",
  "memories",
  "hooks",
  "view_image",
  "skill_mcp_dependency_install",
  "tool_suggest",
  "workspace_dependencies",
  "worktrees",
  "in_app_browser",
  "in_app_local_automation",
  "sleep_tool",
  "js_repl",
  "code_mode",
] as const;

/** Config overrides (TOML values) applied with `-c` on every launch. */
export const CODEX_CONFIG_OVERRIDES = ["mcp_servers={}", 'web_search="disabled"'] as const;

/** Documented app-server methods this adapter uses (and nothing else). */
export const CODEX_METHODS = {
  requests: ["initialize", "account/read", "account/rateLimits/read", "model/list", "thread/start", "turn/start", "turn/interrupt"],
  notifications: ["initialized"],
  consumed: ["turn/started", "turn/completed", "item/started", "item/completed", "item/agentMessage/delta", "thread/tokenUsage/updated", "account/rateLimits/updated", "error"],
} as const;

type Spawn = (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;

export interface CodexAdapterOptions {
  id?: string;
  command?: string;
  /** Injected for tests (the fake app-server). Without it, live must be allowed (GUILDHOUSE_ALLOW_LIVE=1). */
  spawn?: Spawn;
  env?: Record<string, string | undefined>;
  /** Extra environment for the child process (tests). */
  childEnv?: Record<string, string>;
  turnTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Close the pooled process after this long without a run. */
  idleMs?: number;
  clientVersion?: string;
  /** Explicit tier → model map (else COVENANT_HQ_TIER_* / model/list via `resolveModels`). */
  tierModels?: Partial<Record<ModelTier, string | null>>;
  now?: () => number;
}

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

const TOOL_ITEMS: Record<string, string> = {
  commandExecution: "RUN_COMMAND",
  fileChange: "WRITE_WORKSPACE",
  webSearch: "NETWORK_READ",
  mcpToolCall: "MCP_TOOL",
  dynamicToolCall: "DYNAMIC_TOOL",
  imageGeneration: "NETWORK_WRITE",
  collabAgentToolCall: "SUBAGENT",
};

const DECLINES: Record<string, unknown> = {
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  execCommandApproval: { decision: { denied: { rejection: "Denied by Covenant HQ host policy" } } },
  applyPatchApproval: { decision: { denied: { rejection: "Denied by Covenant HQ host policy" } } },
  "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null },
  "item/tool/call": { contentItems: [], success: false },
};

export type CodexErrorClass = "limit" | "auth" | "transient" | "logic";

/** Map Codex's `codexErrorInfo` to an error class. */
export function classifyCodexError(info: unknown): CodexErrorClass {
  const key = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : undefined;
  switch (key) {
    case "usageLimitExceeded":
    case "rateLimitExceeded":
    case "sessionBudgetExceeded":
      return "limit";
    case "unauthorized":
      return "auth";
    case "httpConnectionFailed":
    case "responseStreamConnectionFailed":
    case "responseStreamDisconnected":
    case "serverOverloaded":
    case "internalServerError":
    case "flexUnavailable":
    case "policyCapacityUnavailable":
      return "transient";
    default:
      return "logic";
  }
}

/** Unix seconds or ms → ISO. */
const toIso = (v: unknown): string | null => {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  return new Date(v < 1e12 ? v * 1000 : v).toISOString();
};

/**
 * Parse a RateLimitSnapshot (`account/rateLimits/read` result `.rateLimits`, or the `updated` notification).
 * Windows are identified by their duration: ≤ 6h → "5h", ≥ 6 days → "weekly"; else primary/secondary order.
 */
export function parseRateLimits(snapshot: unknown): { windows: LimitWindowSnapshot[]; planType: string | null } {
  const s = (snapshot ?? {}) as Record<string, unknown>;
  const windows: LimitWindowSnapshot[] = [];
  const seen = new Set<LimitWindow>();
  (["primary", "secondary"] as const).forEach((slot, i) => {
    const w = s[slot] as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null | undefined;
    if (!w || typeof w.usedPercent !== "number") return;
    const mins = typeof w.windowDurationMins === "number" ? w.windowDurationMins : null;
    let window: LimitWindow = mins !== null ? (mins <= 360 ? "5h" : mins >= 6 * 24 * 60 ? "weekly" : i === 0 ? "5h" : "weekly") : i === 0 ? "5h" : "weekly";
    if (seen.has(window)) window = window === "5h" ? "weekly" : "5h";
    seen.add(window);
    windows.push({ window, usedPct: Math.max(0, Math.min(100, w.usedPercent)), resetsAt: toIso(w.resetsAt), source: "reported" });
  });
  return { windows, planType: typeof s.planType === "string" ? s.planType : null };
}

/** One pooled app-server process. */
class Connection {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly lines: Interface;
  readonly listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  readonly exitListeners = new Set<(reason: string) => void>();
  exited: string | null = null;
  stderrTail = "";
  userAgent: string | null = null;

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    private readonly requestTimeoutMs: number,
  ) {
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.onLine(line));
    child.stderr.on("data", (d: Buffer) => (this.stderrTail = (this.stderrTail + d.toString("utf8")).slice(-2000)));
    child.on("error", (err) => this.onExit(`cannot run codex: ${err.message}`));
    child.on("exit", (code) => this.onExit(`codex app-server exited (code ${code ?? "?"})`));
  }

  private onExit(reason: string): void {
    if (this.exited) return;
    this.exited = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    for (const l of this.exitListeners) l(reason);
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return; // not JSON-RPC; ignore (never log content: it may contain prompt text)
    }
    if (msg.method && msg.id !== undefined) {
      // Server → client request: decline approvals; refuse everything else (auth refresh, user input …).
      const decline = DECLINES[msg.method];
      if (decline !== undefined) this.send({ id: msg.id, result: decline });
      else this.send({ id: msg.id, error: { code: -32601, message: `Covenant HQ does not support ${msg.method}` } });
      for (const l of this.listeners) l(`request:${msg.method}`, msg.params ?? {});
    } else if (msg.method) {
      for (const l of this.listeners) l(msg.method, msg.params ?? {});
    } else if (msg.id !== undefined) {
      const w = this.pending.get(Number(msg.id));
      if (!w) return;
      this.pending.delete(Number(msg.id));
      clearTimeout(w.timer);
      if (msg.error) w.reject(new Error(msg.error.message ?? "JSON-RPC error"));
      else w.resolve(msg.result);
    }
  }

  send(msg: RpcMessage): void {
    if (!this.exited && !this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.exited) return Promise.reject(new Error(this.exited));
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${this.requestTimeoutMs} ms`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ id, method, params: params as Record<string, unknown> });
    });
  }

  close(): void {
    this.lines.close();
    this.child.stdin.end();
    if (this.child.exitCode === null) this.child.kill("SIGTERM");
  }
}

export class CodexAppServerAdapter implements Adapter {
  readonly id: string;
  readonly billing = "subscription" as const;
  readonly model = "codex-default";
  private readonly command: string;
  private readonly spawnFn: Spawn;
  private readonly childEnv: Record<string, string>;
  private readonly env: Record<string, string | undefined>;
  private readonly turnTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly idleMs: number;
  private readonly clientVersion: string;
  private readonly now: () => number;
  private conn: Connection | null = null;
  private starting: Promise<Connection> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private latestLimits: LimitWindowSnapshot[] = [];
  private planType: string | null = null;
  private readonly active = new Map<string, { threadId: string | null; turnId: string | null; abort: () => void }>();
  tierModels: Record<ModelTier, string | null>;
  /** Called on every reported rate-limit change (the orchestrator stores it as a snapshot). */
  onLimits: ((snaps: LimitWindowSnapshot[]) => void) | null = null;

  constructor(opts: CodexAdapterOptions = {}) {
    this.env = opts.env ?? process.env;
    if (!opts.spawn) assertLiveAllowed("codex-app-server", this.env);
    this.id = opts.id ?? "codex-app-server";
    this.command = opts.command ?? "codex";
    this.spawnFn = opts.spawn ?? (nodeSpawn as Spawn);
    this.childEnv = opts.childEnv ?? {};
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 300_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.clientVersion = opts.clientVersion ?? "0.2.0";
    this.now = opts.now ?? Date.now;
    this.tierModels = { light: null, standard: null, strong: null, ...opts.tierModels };
  }

  capabilities(): AdapterCapabilities {
    return { streaming: true, structuredOutput: true, supportsUsageReporting: true, supportsLimitWindows: true, sideEffectFree: false, dataEgress: "cloud" };
  }

  launchArgs(): string[] {
    return ["app-server", "--listen", "stdio://", ...CODEX_DISABLED_FEATURES.flatMap((f) => ["--disable", f]), ...CODEX_CONFIG_OVERRIDES.flatMap((c) => ["-c", c])];
  }

  /** Rough pre-run estimate (no tokenizer): prompt chars / 4 plus a tier-scaled answer budget. Labelled estimated. */
  estimate(req: EstimateRequest): { tokensIn: number; tokensOut: number } {
    const mul = req.tier === "strong" ? 2 : req.tier === "standard" ? 1.5 : 1;
    const chars = req.promptChars ?? 2000 + req.title.length + req.spec.length;
    return { tokensIn: Math.ceil(chars / 4) + 500, tokensOut: Math.round(800 * mul) };
  }

  /** Latest reported windows (empty until the first read; the host then falls back to its own counts). */
  limits(): LimitWindowSnapshot[] {
    const now = this.now();
    return this.latestLimits.filter((l) => !l.resetsAt || Date.parse(l.resetsAt) > now);
  }

  private async connection(): Promise<Connection> {
    if (this.conn && !this.conn.exited) return this.conn;
    this.starting ??= (async () => {
      const child = this.spawnFn(this.command, this.launchArgs(), { env: { ...process.env, ...this.childEnv }, stdio: ["pipe", "pipe", "pipe"] } as SpawnOptionsWithoutStdio);
      const c = new Connection(child, this.requestTimeoutMs);
      c.listeners.add((method, params) => {
        if (method === "account/rateLimits/updated") this.storeLimits(params.rateLimits);
      });
      try {
        const init = await c.request<{ userAgent?: string }>("initialize", { clientInfo: { name: "covenant_hq", title: "Covenant HQ", version: this.clientVersion }, capabilities: null });
        c.userAgent = typeof init?.userAgent === "string" ? init.userAgent : null;
        c.send({ method: "initialized" });
      } catch (err) {
        c.close();
        throw err;
      }
      this.conn = c;
      return c;
    })().finally(() => (this.starting = null));
    return this.starting;
  }

  private storeLimits(raw: unknown): void {
    const { windows, planType } = parseRateLimits(raw);
    if (planType) this.planType = planType;
    if (windows.length === 0) return;
    this.latestLimits = windows;
    this.onLimits?.(windows);
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  /** `account/rateLimits/read` → reported windows. Returns [] when the route does not expose them. */
  async refreshLimits(): Promise<LimitWindowSnapshot[]> {
    const c = await this.connection();
    this.touch();
    try {
      const r = await c.request<{ rateLimits?: unknown }>("account/rateLimits/read", {});
      this.storeLimits(r?.rateLimits);
    } catch {
      return [];
    }
    return this.limits();
  }

  /** Signed in with ChatGPT yes/no + plan type. Only `type` and `planType` are read from the account. */
  async accountStatus(): Promise<AccountStatus> {
    let c: Connection;
    try {
      c = await this.connection();
    } catch (err) {
      return { available: false, signedIn: false, authMode: null, planType: null, version: null, error: `codex app-server unavailable: ${(err as Error).message}` };
    }
    this.touch();
    try {
      const r = await c.request<{ account?: { type?: unknown; planType?: unknown } | null }>("account/read", { refreshToken: false });
      const type = typeof r?.account?.type === "string" ? r.account.type : null;
      const planType = typeof r?.account?.planType === "string" ? r.account.planType : null;
      if (planType) this.planType = planType;
      return { available: true, signedIn: type !== null, authMode: type, planType, version: c.userAgent, error: null };
    } catch (err) {
      return { available: true, signedIn: false, authMode: null, planType: null, version: c.userAgent, error: (err as Error).message };
    }
  }

  /** `model/list` — a catalog, not an entitlement. */
  async modelCatalog(): Promise<Array<{ id: string; model?: string; displayName?: string; isDefault?: boolean; hidden?: boolean }>> {
    const c = await this.connection();
    this.touch();
    const r = await c.request<{ data?: Array<Record<string, unknown>> }>("model/list", {});
    return (r?.data ?? []).map((m) => ({ id: String(m.id), model: typeof m.model === "string" ? m.model : undefined, displayName: typeof m.displayName === "string" ? m.displayName : undefined, isDefault: m.isDefault === true, hidden: m.hidden === true }));
  }

  cancel(runId: string): void {
    this.active.get(runId)?.abort();
  }

  run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    try {
      refuseAttachments(req, this.id);
    } catch (err) {
      return Promise.reject(err);
    }
    // One turn at a time on the shared plan (the orchestrator also enforces global concurrency 1).
    const p = this.chain.then(() => this.runOne(req, onEvent, signal));
    this.chain = p.catch(() => undefined);
    return p;
  }

  private async runOne(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    if (signal?.aborted) throw new AdapterError("transient", "Run cancelled");
    let c: Connection;
    try {
      c = await this.connection();
    } catch (err) {
      throw new AdapterError("transient", `codex app-server could not start: ${(err as Error).message}`);
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const model = req.model ?? this.tierModels[req.tier] ?? null;
    const state = { threadId: null as string | null, turnId: null as string | null, abort: () => {} };
    this.active.set(req.runId, state);

    let finalText: string | null = null;
    let lastText = "";
    let usage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0, reported: false };
    let working = false;

    try {
      const outcome = await new Promise<{ ok: true } | { ok: false; err: AdapterError }>((resolve) => {
        let settled = false;
        const settle = (v: { ok: true } | { ok: false; err: AdapterError }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          c.listeners.delete(onMsg);
          c.exitListeners.delete(onExit);
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        };
        const fail = (kind: "transient" | "logic" | "limit_reached", message: string, resetsAt: string | null = null) => settle({ ok: false, err: new AdapterError(kind, message, resetsAt, usage.reported ? { ...usage, source: "reported" } : null) });
        const fromInfo = (info: unknown, message: string) => {
          const cls = classifyCodexError(info);
          if (cls === "limit") {
            const reset = this.latestLimits.filter((l) => l.usedPct >= 100).map((l) => l.resetsAt).filter(Boolean).sort().pop() ?? this.latestLimits.find((l) => l.window === "5h")?.resetsAt ?? null;
            fail("limit_reached", `Codex usage limit reached: ${message}`, reset ?? null);
          } else if (cls === "auth") fail("logic", "Codex is not signed in. Run `codex login` in a terminal, then unblock the task.");
          else fail(cls, message);
        };
        const mine = (p: Record<string, unknown>) => !state.threadId || p.threadId === undefined || p.threadId === state.threadId;
        const onMsg = (method: string, p: Record<string, unknown>) => {
          if (!mine(p)) return;
          switch (method) {
            case "turn/started":
              onEvent({ type: "phase", phase: "thinking" });
              break;
            case "item/agentMessage/delta":
              if (!working) {
                working = true;
                onEvent({ type: "phase", phase: "working" });
              }
              break;
            case "item/started":
            case "item/completed": {
              const item = (p.item ?? {}) as Record<string, unknown>;
              const type = String(item.type ?? "");
              if (TOOL_ITEMS[type] && method === "item/completed" && item.status === "completed") {
                fail("logic", `Codex executed a ${type} item although Covenant HQ allows no tools`);
                return;
              }
              if (method === "item/completed" && type === "agentMessage" && typeof item.text === "string") {
                lastText = item.text;
                if (item.phase === "final_answer" || item.phase === "finalAnswer" || item.phase == null) finalText = item.text;
              }
              break;
            }
            case "thread/tokenUsage/updated": {
              const last = ((p.tokenUsage as Record<string, unknown> | undefined)?.last ?? null) as Record<string, number> | null;
              if (last) usage = { tokensIn: last.inputTokens ?? 0, tokensOut: (last.outputTokens ?? 0) + (last.reasoningOutputTokens ?? 0), tokensCached: last.cachedInputTokens ?? 0, tokensReasoning: last.reasoningOutputTokens ?? 0, reported: true };
              break;
            }
            case "error": {
              const err = (p.error ?? {}) as Record<string, unknown>;
              if (p.willRetry !== true) fromInfo(err.codexErrorInfo, String(err.message ?? "Codex reported an error").slice(0, 500));
              break;
            }
            case "turn/completed": {
              const turn = (p.turn ?? {}) as Record<string, unknown>;
              if (turn.status === "completed") settle({ ok: true });
              else if (turn.status === "interrupted") fail("transient", "Run cancelled");
              else {
                const err = (turn.error ?? {}) as Record<string, unknown>;
                fromInfo(err.codexErrorInfo, String(err.message ?? `Codex turn ${String(turn.status)}`).slice(0, 500));
              }
              break;
            }
          }
        };
        const onExit = (reason: string) => fail("transient", `${reason} before the turn completed`);
        const onAbort = () => {
          if (state.threadId && state.turnId) c.send({ id: 900_000_000 + Math.floor(Math.random() * 1e6), method: "turn/interrupt", params: { threadId: state.threadId, turnId: state.turnId } });
          fail("transient", "Run cancelled");
        };
        state.abort = onAbort;
        const timer = setTimeout(() => {
          onAbort();
          fail("transient", `Codex turn exceeded ${this.turnTimeoutMs} ms`);
        }, this.turnTimeoutMs);
        c.listeners.add(onMsg);
        c.exitListeners.add(onExit);
        signal?.addEventListener("abort", onAbort, { once: true });

        void (async () => {
          try {
            const started = await c.request<{ thread?: { id?: string } }>("thread/start", {
              model,
              cwd: req.cwd,
              approvalPolicy: "untrusted",
              sandbox: "read-only",
              ephemeral: true,
              developerInstructions: req.prompt?.prefix ?? null,
              serviceName: "covenant_hq",
            });
            state.threadId = started?.thread?.id ?? null;
            if (!state.threadId) return fail("logic", "thread/start returned no thread id");
            const text = req.prompt?.body ?? `${req.title}\n\n${req.spec}`;
            const turn = await c.request<{ turn?: { id?: string } }>("turn/start", {
              threadId: state.threadId,
              input: [{ type: "text", text, text_elements: [] }],
              cwd: req.cwd,
              approvalPolicy: "untrusted",
              sandboxPolicy: { type: "readOnly", networkAccess: false },
              ...(model ? { model } : {}),
            });
            state.turnId = turn?.turn?.id ?? null;
          } catch (err) {
            const m = (err as Error).message;
            if (/auth|login|unauthor/i.test(m)) fail("logic", "Codex is not signed in. Run `codex login` in a terminal, then unblock the task.");
            else fail("transient", `Codex request failed: ${m}`);
          }
        })();
      });
      if (!outcome.ok) throw outcome.err;
      const output = finalText ?? lastText;
      onEvent({ type: "phase", phase: "done" });
      return {
        output,
        model: model ?? "codex-default",
        usage: usage.reported ? { tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, tokensCached: usage.tokensCached, tokensReasoning: usage.tokensReasoning, source: "reported" } : { ...this.estimate({ title: req.title, spec: req.spec, tier: req.tier, promptChars: req.prompt?.text.length }), tokensCached: 0, source: "estimated" },
        artifacts: output ? [{ name: `${req.taskId}.md`, content: output }] : [],
        proposals: [],
        limitSnapshot: this.limits().length ? this.limits() : undefined,
      };
    } finally {
      this.active.delete(req.runId);
      this.touch();
    }
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.conn?.close();
    this.conn = null;
  }

  /** Planned plan type from the last account/rateLimits read. */
  get lastPlanType(): string | null {
    return this.planType;
  }
}

/** Live factory: requires GUILDHOUSE_ALLOW_LIVE=1 and uses the real `codex` binary (Codex's own login). */
export function createCodexAppServerAdapter(env: Record<string, string | undefined> = process.env, opts: Omit<CodexAdapterOptions, "env" | "spawn"> = {}): CodexAppServerAdapter {
  assertLiveAllowed("codex-app-server", env);
  return new CodexAppServerAdapter({ ...opts, env });
}
