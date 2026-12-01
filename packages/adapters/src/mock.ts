// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { LIMIT_WINDOWS, WINDOW_DURATION_MS, type LimitWindow } from "@covenant-hq/core";
import { AdapterError, type ActionProposal, type Adapter, type AdapterCapabilities, type EstimateRequest, type LimitWindowSnapshot, type RunPhaseEvent, type RunRequest, type RunResult, type Usage } from "./types.js";

/**
 * Deterministic mock adapter (PLAN §12). Output and usage are a pure function of (seed, title, spec).
 * Spec directives drive failure modes, e.g. `[[mock:transient_error:2]]` fails the first two runs.
 *   [[mock:transient_error(:n)]]  transient failure for the first n runs (default 1)
 *   [[mock:logic_error]]          always fails with a logic error
 *   [[mock:limit_reached(:n)]]    usage-limit error for the first n runs (default 1), with resets_at
 *   [[mock:slow]]                 5× step delay
 *   [[mock:tokens:N]]             force tokens in ≈ N (for token-cap tests)
 *   [[mock:propose:<action>]]     propose an owner-gated external action (goes through the tool runner)
 */
export interface MockAdapterOptions {
  id?: string;
  seed?: number;
  billing?: "subscription" | "api";
  /** Delay between phases (ms). 0 in tests. */
  stepDelayMs?: number;
  now?: () => number;
  /** Fake window capacity in tokens. */
  capacity?: Partial<Record<LimitWindow, number>>;
  /** Restore window state (e.g. from the latest stored snapshots after a restart). */
  initial?: LimitWindowSnapshot[];
}

export const MOCK_MODEL = "mock-1";
const DEFAULT_CAPACITY: Record<LimitWindow, number> = { "5h": 200_000, weekly: 2_000_000 };

/** FNV-1a 32-bit. Stable across platforms and Node versions. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface MockDirectives {
  transientRuns: number;
  logicError: boolean;
  limitRuns: number;
  slow: boolean;
  tokens: number | null;
  propose: string[];
}

export function parseDirectives(spec: string): MockDirectives {
  const d: MockDirectives = { transientRuns: 0, logicError: false, limitRuns: 0, slow: false, tokens: null, propose: [] };
  for (const m of spec.matchAll(/\[\[mock:([a-z_]+)(?::([a-z0-9_]+))?\]\]/gi)) {
    const name = (m[1] ?? "").toLowerCase();
    const arg = m[2];
    const n = arg && /^\d+$/.test(arg) ? Number(arg) : undefined;
    if (name === "transient_error") d.transientRuns = n ?? 1;
    else if (name === "logic_error") d.logicError = true;
    else if (name === "limit_reached") d.limitRuns = n ?? 1;
    else if (name === "slow") d.slow = true;
    else if (name === "tokens" && n !== undefined) d.tokens = n;
    else if (name === "propose" && arg) d.propose.push(arg.toLowerCase());
  }
  return d;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}

export class MockAdapter implements Adapter {
  readonly id: string;
  readonly billing: "subscription" | "api";
  readonly model = MOCK_MODEL;
  readonly seed: number;
  private readonly stepDelayMs: number;
  private readonly now: () => number;
  private readonly capacity: Record<LimitWindow, number>;
  private readonly windows = new Map<LimitWindow, { used: number; startedAt: number }>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly seenPrefixes = new Set<string>();

  constructor(opts: MockAdapterOptions = {}) {
    this.id = opts.id ?? "mock";
    this.billing = opts.billing ?? "subscription";
    this.seed = opts.seed ?? 1;
    this.stepDelayMs = opts.stepDelayMs ?? 0;
    this.now = opts.now ?? Date.now;
    this.capacity = { ...DEFAULT_CAPACITY, ...opts.capacity };
    for (const w of LIMIT_WINDOWS) this.windows.set(w, { used: 0, startedAt: this.now() });
    for (const snap of opts.initial ?? []) {
      const start = snap.resetsAt ? Date.parse(snap.resetsAt) - WINDOW_DURATION_MS[snap.window] : this.now();
      this.windows.set(snap.window, { used: Math.round((snap.usedPct / 100) * this.capacity[snap.window]), startedAt: start });
    }
  }

  /** Window capacity in tokens (known for the mock; unknown for live subscription routes). */
  windowCapacity(): Record<LimitWindow, number> {
    return { ...this.capacity };
  }

  capabilities(): AdapterCapabilities {
    // Vision: the mock accepts image inputs so the whole image path (upload, hash re-check, attachment) runs offline. It
    // does not read them; its answers are scripted.
    return { streaming: true, structuredOutput: true, supportsUsageReporting: false, supportsLimitWindows: true, sideEffectFree: true, dataEgress: "none", vision: true };
  }

  /**
   * Deterministic usage for (seed, title, spec, tier[, prompt size]). With a host-built prompt (M2), input
   * tokens follow the prompt length (~4 chars/token) plus a tier-scaled overhead, so routing and
   * compaction savings show up in mock runs too.
   */
  usageFor(req: EstimateRequest): Usage {
    const d = parseDirectives(req.spec);
    const h = fnv1a(`${this.seed}|${req.title}|${req.spec}`);
    const tierMul = req.tier === "strong" ? 2 : req.tier === "standard" ? 1.5 : 1;
    const base = req.promptChars !== undefined ? Math.ceil(req.promptChars / 4) + 300 + (h % 600) : 600 + (h % 900) + req.spec.length;
    const tokensIn = d.tokens ?? Math.round(base * tierMul);
    const tokensOut = d.tokens !== null ? Math.round(d.tokens / 4) : Math.round((250 + ((h >>> 10) % 650)) * tierMul);
    return { tokensIn, tokensOut, tokensCached: Math.floor(tokensIn / 4), source: "estimated" };
  }

  estimate(req: EstimateRequest): { tokensIn: number; tokensOut: number } {
    const u = this.usageFor(req);
    return { tokensIn: u.tokensIn, tokensOut: u.tokensOut };
  }

  private rollWindows(): void {
    const now = this.now();
    for (const w of LIMIT_WINDOWS) {
      const s = this.windows.get(w)!;
      if (now >= s.startedAt + WINDOW_DURATION_MS[w]) this.windows.set(w, { used: 0, startedAt: now });
    }
  }

  limits(): LimitWindowSnapshot[] {
    this.rollWindows();
    return LIMIT_WINDOWS.map((w) => {
      const s = this.windows.get(w)!;
      const usedPct = Math.min(100, Math.round((s.used / this.capacity[w]) * 1000) / 10);
      return { window: w, usedPct, resetsAt: new Date(s.startedAt + WINDOW_DURATION_MS[w]).toISOString(), source: "estimated" as const };
    });
  }

  /** Dev/test hook: set a window's used % directly (G1 "force mock window to 80%"). */
  forceUsedPct(window: LimitWindow, pct: number): LimitWindowSnapshot[] {
    this.rollWindows();
    const s = this.windows.get(window)!;
    s.used = Math.round((Math.min(Math.max(pct, 0), 100) / 100) * this.capacity[window]);
    return this.limits();
  }

  private earliestFullReset(): string | null {
    const full = this.limits().filter((l) => l.usedPct >= 100);
    if (full.length === 0) return null;
    return full.map((l) => l.resetsAt!).sort()[full.length - 1] ?? null;
  }

  cancel(runId: string): void {
    this.aborts.get(runId)?.abort();
  }

  async run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    const ac = new AbortController();
    this.aborts.set(req.runId, ac);
    signal?.addEventListener("abort", () => ac.abort(), { once: true });
    try {
      const d = parseDirectives(req.spec);
      const delay = this.stepDelayMs * (d.slow ? 5 : 1);
      const usage = this.usageFor({ ...req, promptChars: req.prompt?.text.length });
      if (req.prompt && d.tokens === null) {
        // Simulated provider prompt cache, with OpenAI's rule: a repeated prefix of ≥ 1024 tokens, 128-token steps.
        const prefixTokens = Math.ceil(req.prompt.prefix.length / 4);
        usage.tokensCached = this.seenPrefixes.has(req.prompt.prefixHash) && prefixTokens >= 1024 ? Math.min(usage.tokensIn, Math.floor(prefixTokens / 128) * 128) : 0;
        this.seenPrefixes.add(req.prompt.prefixHash);
      }

      const resetsAtFull = this.earliestFullReset();
      if (resetsAtFull) throw new AdapterError("limit_reached", "Mock usage window exhausted", resetsAtFull);
      if (req.runIndex < d.limitRuns) {
        const fiveH = this.limits().find((l) => l.window === "5h")!;
        throw new AdapterError("limit_reached", "Mock usage limit reached (scripted)", fiveH.resetsAt);
      }

      onEvent({ type: "phase", phase: "thinking" });
      await sleep(delay, ac.signal);
      if (ac.signal.aborted) throw new AdapterError("transient", "Run cancelled");

      if (req.runIndex < d.transientRuns) {
        const partial: Usage = { tokensIn: Math.floor(usage.tokensIn / 3), tokensOut: 0, tokensCached: 0, source: "estimated" };
        this.addUsage(partial.tokensIn);
        throw new AdapterError("transient", `Mock transient error (run ${req.runIndex + 1} of ${d.transientRuns} scripted failures)`, null, partial);
      }
      if (d.logicError) {
        const partial: Usage = { tokensIn: Math.floor(usage.tokensIn / 2), tokensOut: 50, tokensCached: 0, source: "estimated" };
        this.addUsage(partial.tokensIn + partial.tokensOut);
        throw new AdapterError("logic", "Mock logic error: the spec cannot be satisfied as written", null, partial);
      }

      onEvent({ type: "phase", phase: "working" });
      await sleep(delay, ac.signal);
      if (ac.signal.aborted) throw new AdapterError("transient", "Run cancelled");

      this.addUsage(usage.tokensIn + usage.tokensOut);
      const proposals: ActionProposal[] = d.propose.map((action) => ({ action, target: "", args: { taskId: req.taskId }, reason: `${req.persona?.name ?? "Employee"} proposes ${action} for "${req.title}"` }));
      const output = renderOutput(req, this.seed);
      onEvent({ type: "phase", phase: "done" });
      return { output, model: req.model ?? MOCK_MODEL, usage, artifacts: [{ name: `${req.taskId}.md`, content: output }], proposals, limitSnapshot: this.limits() };
    } finally {
      this.aborts.delete(req.runId);
    }
  }

  private addUsage(tokens: number): void {
    this.rollWindows();
    for (const w of LIMIT_WINDOWS) this.windows.get(w)!.used += tokens;
  }
}

/** Scripted, clearly-labelled output so it is never mistaken for real model work. */
export function renderOutput(req: Pick<RunRequest, "title" | "spec" | "persona" | "tier">, seed: number): string {
  const h = fnv1a(`${seed}|${req.title}|${req.spec}`);
  const who = req.persona ? `${req.persona.name} (${req.persona.role})` : "Unassigned";
  const clean = req.spec.replace(/\[\[mock:[^\]]*\]\]/g, "").trim();
  return [
    `[mock] ${who} — ${req.title} (tier ${req.tier})`,
    clean ? `Spec: ${clean.slice(0, 240)}` : "Spec: (none)",
    `- Draft ${1 + (h % 3)} prepared following persona voice "${req.persona?.voice ?? "neutral"}".`,
    `- Open question for review #${(h >>> 4) % 97}.`,
    "Mock output: deterministic placeholder, no model was called.",
  ].join("\n");
}
