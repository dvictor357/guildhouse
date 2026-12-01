// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { LimitWindow, ModelTier, UsageSource } from "@covenant-hq/core";

export interface AdapterCapabilities {
  streaming: boolean;
  structuredOutput: boolean;
  supportsUsageReporting: boolean;
  supportsLimitWindows: boolean;
  /** True only when a run has no effects outside Covenant HQ's own database (e.g. the mock). */
  sideEffectFree: boolean;
  /** Where prompt content goes. `none`: Guildhouse sends it only to this machine (what that server does is its own). */
  dataEgress: "none" | "cloud";
  /** The transport can send a reasoning effort per turn. */
  reasoningEffort?: boolean;
  /** The transport can send a hard output ceiling per turn. */
  maxOutputTokens?: boolean;
  /** The transport can send image inputs. Only a transport with `dataEgress: "none"` may ever set this. */
  vision?: boolean;
  /**
   * The transport can make one turn's answer match a JSON Schema (`RunRequest.responseSchema`), enforced by the model
   * server while decoding. Not the same as `structuredOutput`: the host still validates whatever comes back.
   */
  responseSchema?: boolean;
}

/**
 * An image a quest carries to the model (M2). `data` is the raw file and is not enumerable, so JSON, spreads and
 * `util.inspect` of an attachment show only its label, type, hash and size. Build one with `imageAttachment`.
 */
export interface ImageAttachment {
  readonly kind: "image";
  readonly label: string;
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly sha256: string;
  readonly bytes: number;
  readonly data: Uint8Array;
}

/** `subscription` adapters share one plan across all companies (global concurrency cap applies). `local` costs no money. */
export type Billing = "subscription" | "api" | "local";

export interface RunRequest {
  runId: string;
  companyId: string;
  taskId: string;
  employeeId: string | null;
  /** Number of earlier runs of this task (0 for the first run). */
  runIndex: number;
  title: string;
  spec: string;
  persona: { name: string; role: string; voice: string; values: string; dont: string } | null;
  tier: ModelTier;
  /** Working directory inside the company workspace; adapters must not leave it. */
  cwd: string;
  /** Host-built prompt (M2): stable prefix + volatile body. Absent in M0/M1 callers. */
  prompt?: { prefix: string; body: string; text: string; prefixHash: string };
  /** Concrete model for the tier, when the adapter maps tiers to models; null = adapter default. */
  model?: string | null;
  /** Reasoning effort (Responses `reasoning.effort`), when the adapter supports it; absent = model default. */
  effort?: string | null;
  /** A model that refuses `effort` (400): retry without it and report `effortRejected`, instead of failing. */
  effortFallback?: boolean;
  /** Hard ceiling on output tokens, reasoning included, when the adapter supports it. */
  maxOutputTokens?: number | null;
  /** Images for this turn, already re-checked against their hashes. Sent again on every turn of a run. */
  attachments?: readonly ImageAttachment[];
  /** Constrain this turn's answer to a JSON Schema (only when `capabilities().responseSchema`). The reply is still untrusted. */
  responseSchema?: { name: string; schema: Record<string, unknown> };
  /** Text sent after the images (the verify pass puts its per-field question here, behind a fixed preamble and the image). */
  afterImages?: string;
  /**
   * Decode greedily, so the same prompt gets the same reply (M3d: structured turns and the verify pass). Transports that
   * cannot set sampling ignore it; on the local transport it is `temperature: 0`.
   */
  greedy?: boolean;
}

export interface EstimateRequest {
  title: string;
  spec: string;
  tier: ModelTier;
  /** Prompt size in characters, when known (M2 accounting). */
  promptChars?: number;
  /** Prompt tokens charged for the images sent with the prompt (estimateImageTokens per image). */
  imageTokens?: number;
}

/** What the owner sees about the provider account. Never tokens, emails or account ids. */
export interface AccountStatus {
  available: boolean;
  signedIn: boolean;
  /** e.g. "chatgpt" | "apiKey"; null when unknown. */
  authMode: string | null;
  planType: string | null;
  version: string | null;
  error: string | null;
}

export type RunPhaseEvent = { type: "phase"; phase: "thinking" | "working" | "done" };

export interface Usage {
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  /** Reasoning tokens (already included in tokensOut), when the provider reports them. */
  tokensReasoning?: number;
  source: UsageSource;
}

export interface LimitWindowSnapshot {
  window: LimitWindow;
  usedPct: number;
  resetsAt: string | null;
  /** `header-undocumented`: parsed from undocumented response headers (chatgpt-direct); best effort only. */
  source: "reported" | "estimated" | "header-undocumented";
}

/** A proposal for an owner-gated external action. It passes the same tool gate as any other call; adapters only propose. */
export interface ActionProposal {
  action: string;
  target: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface RunResult {
  output: string;
  model: string;
  usage: Usage;
  artifacts: Array<{ name: string; content: string }>;
  proposals: ActionProposal[];
  limitSnapshot?: LimitWindowSnapshot[];
  /** Set when the provider stopped at the output ceiling: `output` is partial (possibly empty). */
  truncated?: { reason: string };
  /** Set when `effort` was refused and the turn ran without it (only with `effortFallback`). */
  effortRejected?: { effort: string; message: string };
}

export type AdapterErrorKind = "transient" | "logic" | "limit_reached";

export class AdapterError extends Error {
  constructor(
    readonly kind: AdapterErrorKind,
    message: string,
    /** For limit_reached: when the window resets (ISO). */
    readonly resetsAt: string | null = null,
    /** Usage burned before the failure, if any. */
    readonly usage: Usage | null = null,
    /** Machine-readable cause, where callers branch on it. */
    readonly code: "effort_rejected" | null = null,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

export interface Adapter {
  readonly id: string;
  readonly billing: Billing;
  /** Default model id recorded on runs. */
  readonly model: string;
  capabilities(): AdapterCapabilities;
  estimate(req: EstimateRequest): { tokensIn: number; tokensOut: number };
  run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult>;
  cancel(runId: string): void;
  limits(): LimitWindowSnapshot[];
  /** Optional: window capacity in tokens, when the route exposes or defines it. */
  windowCapacity?(): Partial<Record<LimitWindow, number>>;
  /** Optional: account state for the Live switch (live adapters). */
  accountStatus?(): Promise<AccountStatus>;
  /** Optional: release processes/sockets. */
  close?(): Promise<void>;
}
