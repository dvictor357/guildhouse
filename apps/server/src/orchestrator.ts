// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { AdapterError, estimateImageTokens, imageAttachment, type Adapter, type ImageAttachment, type LimitWindowSnapshot, type RunResult } from "@covenant-hq/adapters";
import { Broker } from "@covenant-hq/approvals";
import { imageSize, isFormSchema, schemaSketch, wireSchema, type ImageSize, type ModelTier, type OutputSchema, type RunProgress } from "@covenant-hq/core";
import { newId, type Company, type CompanyRepo, type Employee, type RunTruncation, type Store, type Task } from "@covenant-hq/db";
import {
  accountRun,
  buildPrompt,
  measureOverhead,
  overheadForAccounting,
  tokensForChars,
  buildSummary,
  continuationBody,
  continuationCeiling,
  continuationEffort,
  DEFAULT_BOUNDS,
  DEFAULT_COMPACTION,
  DEFAULT_SYSTEM,
  planBatch,
  route,
  shouldCompact,
  splitBatchedOutput,
  toolResultsBody,
  withEffortRejected,
  type BuiltPrompt,
  type CompactionConfig,
  type OutputPlan,
  type RouteDecision,
} from "@covenant-hq/router";
import { applyMemoryProposals, parseMemoryProposals, renderItemForPrompt, scoreFor } from "@covenant-hq/score";
import { costUsd, evaluateGuard, startOfLocalDay, startOfLocalWeek, type GuardDecision } from "@covenant-hq/meter";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexArtifact } from "./evidence.js";
import { hasImages, readImage, sharedImages } from "./inputs.js";
import { cropRows, pngInfo, STRIP_OVERLAP, stripBounds } from "./png-strips.js";
import { pendingReviews, questBrief, retireReview, REVIEW_PREVIEW_CHARS, strandedReviews, type StripView } from "./quests.js";
import { BLANK_RESPONSE, blankQuestion, cardConflicts, cardFields, checkFor, checkReply, compareReadings, fieldCount, fileContent, invalidNote, mergeStripFields, tilesArtifact, type FormField, type ReportProgress, type StripConflict, type StripRecord, parseBlankAnswer, parseReading, unread, VERIFY_MAX_FIELDS, VERIFY_MAX_TOKENS, VERIFY_PROMPT, VERIFY_RESPONSE, verifyArtifact, verifyQuestion, verifySummary, type FieldCount, type Reading, type StructuredCheck, type VerifiedField, type VerifySummary } from "./structured.js";
import { MAX_TOOL_ROUNDS, parseToolCalls, questTools, toolLines, ToolRunner, type RawToolCall, type ToolTurn } from "./tools.js";
import { workspacePaths } from "./workspace.js";

export interface OrchestratorOptions {
  store: Store;
  adapter: Adapter;
  dataDir: string;
  /** A server without a ready model leaves quests queued, even when a route wakes the scheduler. */
  dispatchReady?: () => boolean;
  perCompanyConcurrency?: number;
  globalSubscriptionConcurrency?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  /** Route each task to a tier (default on). Off = the employee's configured tier. */
  routing?: boolean;
  /** Merge small light-tier tasks of one employee into one turn (default off; the runtime turns it on for mock). */
  batching?: boolean;
  compaction?: CompactionConfig;
  /**
   * Measured per-turn overhead of another transport to show as a separate comparison (never part of the
   * baseline). Default: a chatgpt-direct run is compared with a MEASURED codex app-server overhead in the same
   * data dir, if any; otherwise there is no comparison.
   */
  compareOverhead?: (adapterId: string) => number | null;
  /** Diagnostics (a refused effort, once). */
  log?: (line: string) => void;
  /** The approval broker (the runtime builds it from env). Default: outbox only. */
  broker?: Broker;
}

/** What one turn may spend on output. */
interface TurnOutput {
  effort: string | null;
  answerTokens: number | null;
  maxOutputTokens: number | null;
}

const addUsage = (a: RunResult["usage"], b: RunResult["usage"]): RunResult["usage"] => ({
  tokensIn: a.tokensIn + b.tokensIn,
  tokensOut: a.tokensOut + b.tokensOut,
  tokensCached: a.tokensCached + b.tokensCached,
  ...(a.tokensReasoning !== undefined || b.tokensReasoning !== undefined ? { tokensReasoning: (a.tokensReasoning ?? 0) + (b.tokensReasoning ?? 0) } : {}),
  source: a.source === "reported" && b.source === "reported" ? "reported" : "estimated",
});

/** Set when the shared plan reported a usage limit without a reset time (SIWC): nothing is dispatched until resumed. */
export interface UsageLimitPause {
  since: string;
  message: string;
}

/**
 * Tick-based scheduler (PLAN §8). Each tick: evaluate the limit guard per company, then claim
 * eligible tasks atomically within per-company and global concurrency caps, and run them.
 */
/** What one model turn of a run may add to the run's request. `attachments` replaces the quest's images for that turn. */
type TurnExtra = { prompt: BuiltPrompt; effort: string | null; maxOutputTokens: number | null; responseSchema?: { name: string; schema: Record<string, unknown> }; afterImages?: string; greedy?: boolean; attachments?: readonly ImageAttachment[] };

export class Orchestrator {
  readonly store: Store;
  adapter: Adapter;
  readonly broker: Broker;
  private readonly tools: ToolRunner;
  readonly perCompanyConcurrency: number;
  readonly globalSubscriptionConcurrency: number;
  readonly maxAttempts: number;
  readonly backoffBaseMs: number;
  private readonly dataDir: string;
  /** Image sizes by SHA-256 (stored inputs never change), so estimates do not re-read the file on every tick. */
  private readonly imageSizes = new Map<string, ImageSize | null>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly lastGuardLevel = new Map<string, string>();
  /** Estimated tokens of claimed-but-unfinished runs, per company (their usage is not in `runs` yet). */
  private readonly reserved = new Map<string, Map<string, number>>();
  private timer: NodeJS.Timeout | null = null;
  readonly routing: boolean;
  batching: boolean;
  readonly compaction: CompactionConfig;
  private readonly runningRuns = new Map<string, string>();
  private readonly cancelled = new Set<string>();
  private ticking = false;
  private readonly dispatchReady: OrchestratorOptions["dispatchReady"];
  /** SIWC usage limit: no reset time is inferred, so dispatch stays paused until the owner resumes. */
  usageLimitPause: UsageLimitPause | null = null;
  /** Effort and answer budget per tier (live adapters); null = none, as on the mock. */
  outputPlan: OutputPlan | null = null;
  private readonly log: (line: string) => void;
  private readonly compareOverheadFn: (adapterId: string) => number | null;
  /** Max concurrently running tasks observed (for tests/diagnostics). */
  peakGlobal = 0;
  readonly peakPerCompany = new Map<string, number>();

  constructor(opts: OrchestratorOptions) {
    this.store = opts.store;
    this.adapter = opts.adapter;
    this.dataDir = opts.dataDir;
    this.dispatchReady = opts.dispatchReady;
    this.broker = opts.broker ?? new Broker({ dataDir: opts.dataDir });
    this.tools = new ToolRunner({ store: opts.store, dataDir: opts.dataDir, broker: this.broker });
    this.perCompanyConcurrency = opts.perCompanyConcurrency ?? 2;
    this.globalSubscriptionConcurrency = opts.globalSubscriptionConcurrency ?? 1;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.routing = opts.routing ?? true;
    this.batching = opts.batching ?? false;
    this.compaction = opts.compaction ?? DEFAULT_COMPACTION;
    this.log = opts.log ?? (() => {});
    this.compareOverheadFn = opts.compareOverhead ?? ((id) => (id === "chatgpt-direct" ? (this.store.transportOverhead("codex-app-server")?.tokens ?? null) : null));
  }

  /** Owner resumes after a usage-limit pause (e.g. after checking chatgpt.com/settings/usage). */
  resumeAfterUsageLimit(): void {
    if (!this.usageLimitPause) return;
    this.usageLimitPause = null;
    this.store.appendEvent(null, "limit.resumed", "adapter", this.adapter.id, {});
  }

  /** Measured per-turn overhead of an adapter for accounting (non-negative; 0 until measured). */
  overheadFor(adapterId = this.adapter.id): number {
    return overheadForAccounting(this.store.transportOverhead(adapterId)?.tokens);
  }

  private now(): number {
    return this.store.clock.now();
  }
  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  /** Store the adapter's current limit windows (shared plan → no company id). */
  recordLimits(snaps: LimitWindowSnapshot[] = this.adapter.limits(), source?: string): void {
    for (const s of snaps) this.store.insertLimitSnapshot({ adapter: this.adapter.id, window: s.window, usedPct: s.usedPct, resetsAt: s.resetsAt, source: source ?? s.source });
    this.store.appendEvent(null, "limit.snapshot", "adapter", this.adapter.id, { windows: snaps.map((s) => ({ window: s.window, usedPct: s.usedPct, resetsAt: s.resetsAt, source: source ?? s.source })) });
  }

  /** Switch adapters (live mode). Only while nothing is in flight; batching follows the adapter (on for mock only). */
  setAdapter(adapter: Adapter, opts: { batching: boolean; outputPlan?: OutputPlan | null }): void {
    if (this.inflight.size > 0 || this.store.countInFlight() > 0) throw new Error("Cannot switch adapters while tasks are running; wait for them to finish");
    this.adapter = adapter;
    this.batching = opts.batching;
    this.outputPlan = opts.outputPlan ?? null;
    this.usageLimitPause = null;
    this.lastGuardLevel.clear();
    if (this.store.latestLimitSnapshots(adapter.id).length === 0 && adapter.limits().length > 0) this.recordLimits();
  }

  start(intervalMs = 250): void {
    if (this.timer) return;
    this.reconcile();
    if (this.store.latestLimitSnapshots(this.adapter.id).length === 0) this.recordLimits();
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  /**
   * After a restart nothing is running, whatever the rows say. A `claimed` or `running` quest was cut off, and its run
   * may already have asked for or caused side effects, so it is never requeued here: it goes to `blocked` and the owner
   * decides. Pending approvals and receipts are left alone. Returns the quests it blocked.
   */
  reconcile(): Task[] {
    if (this.inflight.size > 0) throw new Error("Cannot reconcile while tasks are running in this process");
    const blocked: Task[] = [];
    for (const company of this.store.listCompanies()) {
      const repo = this.store.forCompany(company.id);
      repo.transaction(() => {
        for (const card of strandedReviews(repo)) retireReview(repo, card, "quest left review");
      });
      for (const task of repo.listTasks()) {
        const stuck = task.state === "claimed" || task.state === "running" || (task.state === "review" && pendingReviews(repo, task.id).length === 0);
        if (!stuck) continue;
        const reason = `interrupted by a restart while ${task.state}: nothing was re-run. Unblock it to run it again, or cancel it.`;
        const next = repo.transaction(() => {
          const moved = repo.transitionTask(task.id, [task.state], "blocked", { stateReason: reason });
          if (!moved) return undefined;
          for (const run of repo.listRuns({ taskId: task.id })) {
            if (run.outcome === "running") repo.finishRun(run.id, { outcome: "cancelled", tokensIn: 0, tokensOut: 0, tokensCached: 0, costUsd: null, usageSource: "estimated", error: "interrupted by a restart; any usage of this run is unknown" });
          }
          this.blockedInbox(repo, task, reason, "interrupted");
          repo.event("quest.reconciled", "task", task.id, { from: task.state, title: task.title });
          if (task.assigneeId && repo.getEmployee(task.assigneeId)) repo.setEmployeeStatus(task.assigneeId, "blocked", { taskId: task.id, reason });
          return moved;
        });
        if (next) blocked.push(next);
      }
    }
    return blocked;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.drain();
  }

  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  guardFor(company: Company): GuardDecision {
    return evaluateGuard(this.store, company, this.store.latestLimitSnapshots(this.adapter.id), this.now(), this.adapter.windowCapacity?.() ?? {});
  }

  /** One scheduling pass. Returns the number of tasks started. */
  async tick(): Promise<number> {
    // Time passes whether or not dispatch runs, so expiry comes before every reason not to dispatch.
    const companies = this.store.listCompanies();
    for (const company of companies) this.broker.expireStale(this.store.forCompany(company.id));
    if (this.ticking || this.usageLimitPause || this.dispatchReady?.() === false) return 0;
    this.ticking = true;
    let started = 0;
    try {
      const subscription = this.adapter.billing === "subscription";
      for (const company of companies) {
        if (company.status !== "active") continue;
        const repo = this.store.forCompany(company.id);
        const guard = this.guardFor(company);
        this.applyGuardSideEffects(repo, guard);
        if (guard.allowed.length === 0) continue;
        const candidates = repo.claimableTasks(this.iso(), guard.allowed).filter((t) => t.assigneeId);
        for (const t of candidates) {
          if (repo.countInFlight() >= this.perCompanyConcurrency) break;
          if (subscription && this.store.countInFlight() >= this.globalSubscriptionConcurrency) break;
          // Hard daily/weekly caps, enforced here before claiming (not only reported by the meter).
          const est = this.estimateFor(repo, t);
          const capReason = this.hardCapReason(repo, company, est);
          if (capReason) {
            if (t.stateReason !== capReason) {
              repo.setTaskReason(t.id, capReason);
              repo.event("task.cap_held", "task", t.id, { reason: capReason, estimate: est });
            }
            continue; // stays queued; a smaller task may still fit
          }
          const claimed = repo.claimTask(t.id);
          if (!claimed) continue; // someone else claimed it
          this.reserve(repo.companyId, claimed.id, est);
          started++;
          this.observePeaks(repo);
          const p = this.execute(repo, claimed).catch((err: unknown) => {
            repo.event("task.updated", "task", claimed.id, { error: `orchestrator error: ${String(err)}` });
          });
          this.inflight.add(p);
          void p.finally(() => {
            this.inflight.delete(p);
            this.release(repo.companyId, claimed.id);
          });
        }
      }
    } finally {
      this.ticking = false;
    }
    return started;
  }

  /** Test/smoke helper: tick until nothing is runnable or in flight. */
  async runUntilIdle(maxTicks = 500): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      const n = await this.tick();
      await this.drain();
      if (n === 0 && this.inflight.size === 0) return;
    }
    throw new Error(`runUntilIdle: still busy after ${maxTicks} ticks`);
  }

  /** What the next turn of this task should cost, from the prompt it would really send: inputs, memory and handoff included. */
  estimateFor(repo: CompanyRepo, task: Task, tier: ModelTier = this.routeFor(repo, task).tier): number {
    const employee = task.assigneeId ? repo.getEmployee(task.assigneeId) : undefined;
    const { prompt } = this.buildPromptFor(repo, [task], employee, this.outputFor(repo, task, tier).answerTokens);
    const e = this.adapter.estimate({ title: task.title, spec: task.spec, tier, promptChars: prompt.text.length });
    // A tiled form quest makes one extraction call per strip, each with a strip of the image: charged as a whole call each.
    const tiles = Math.max(1, task.extractionTiles ?? 1);
    return (e.tokensIn + e.tokensOut + this.imageTokens(repo, task, tiles)) * tiles;
  }

  /**
   * The estimated prompt tokens of the shared images one turn sends, from each image's size (estimateImageTokens). With
   * `tiles` > 1 a single image is charged as one of its strips, as the tiled extraction sends it. An image whose size cannot
   * be read is charged the ceiling.
   */
  private imageTokens(repo: CompanyRepo, task: Task, tiles = 1): number {
    const images = sharedImages(repo, task.id);
    return images.reduce((n, i) => {
      const size = this.imageSizeOf(repo, i.sha256);
      const piece = size && tiles > 1 && images.length === 1 ? { width: size.width, height: stripBounds(size.height, tiles)[0]!.height } : size;
      return n + estimateImageTokens(piece);
    }, 0);
  }

  private imageSizeOf(repo: CompanyRepo, sha256: string): ImageSize | null {
    if (!this.imageSizes.has(sha256)) {
      const got = readImage(this.dataDir, repo.companyId, sha256);
      if (!got) return null; // not cached: the copy may still arrive
      this.imageSizes.set(sha256, imageSize(got.data));
    }
    return this.imageSizes.get(sha256)!;
  }

  /**
   * The images this quest's turns carry, each read back from the inputs store and re-checked against its recorded hash,
   * type and size; or why the run must not start. Images go only to a transport that keeps prompts on this machine and
   * says it can read them. Reasons name an image by label, hash prefix and size, never by its bytes.
   */
  private attachmentsFor(repo: CompanyRepo, task: Task): { attachments: ImageAttachment[] } | { refused: string } {
    const images = sharedImages(repo, task.id);
    if (!images.length) return { attachments: [] };
    const caps = this.adapter.capabilities();
    const n = `${images.length} image input${images.length === 1 ? "" : "s"}`;
    if (caps.dataEgress !== "none") return { refused: `this quest has ${n}, and the ${this.adapter.id} transport sends prompts off this machine. Images only go to the local transport.` };
    if (!caps.vision) return { refused: this.adapter.id === "local" ? `this quest has ${n}, and the local model is not marked as reading images. Set GUILDHOUSE_LOCAL_VISION=1 if it does (e.g. MiniCPM-V), then unblock.` : `this quest has ${n}, and the ${this.adapter.id} transport cannot read images.` };
    const attachments: ImageAttachment[] = [];
    for (const i of images) {
      const got = readImage(this.dataDir, repo.companyId, i.sha256);
      const name = `"${i.label}" (sha256 ${i.sha256.slice(0, 12)}…, ${i.bytes ?? "?"} bytes)`;
      if (!got || got.data.byteLength !== i.bytes || got.mediaType !== i.mediaType) return { refused: `image input ${name} is missing or no longer matches its hash, so the run was not sent. Cancel the quest, or post it again with the image re-uploaded.` };
      attachments.push(imageAttachment({ label: i.label, mediaType: got.mediaType, sha256: i.sha256, bytes: got.data.byteLength }, got.data));
    }
    return { attachments };
  }

  /** What one batched turn of these tasks should cost, estimated as it will be sent: same prompt, same title. */
  private batchEstimate(repo: CompanyRepo, tasks: Task[], employee: Employee, tier: ModelTier): number {
    const lead = tasks[0]!;
    const { prompt } = this.buildPromptFor(repo, tasks, employee, this.outputFor(repo, lead, tier).answerTokens);
    const e = this.adapter.estimate({ title: `${lead.title} (+${tasks.length - 1} batched)`, spec: lead.spec, tier, promptChars: prompt.text.length });
    return e.tokensIn + e.tokensOut;
  }

  private reserve(companyId: string, taskId: string, tokens: number): void {
    let m = this.reserved.get(companyId);
    if (!m) this.reserved.set(companyId, (m = new Map()));
    m.set(taskId, tokens);
  }
  private release(companyId: string, taskId: string): void {
    this.reserved.get(companyId)?.delete(taskId);
  }
  private reservedTokens(companyId: string, exceptTaskId?: string): number {
    let n = 0;
    for (const [id, v] of this.reserved.get(companyId) ?? []) if (id !== exceptTaskId) n += v;
    return n;
  }

  /**
   * Would starting a run with this estimate push the company past its hard daily/weekly token cap?
   * Counts recorded usage plus the estimates of runs already in flight. Returns the reason, or null.
   */
  hardCapReason(repo: CompanyRepo, company: Company, estimate: number, exceptTaskId?: string): string | null {
    const policy = company.limitPolicy;
    const inflight = this.reservedTokens(company.id, exceptTaskId);
    const caps: Array<[string, number | null, number]> = [
      ["daily", policy.dailyTokenCap, startOfLocalDay(this.now())],
      ["weekly", policy.weeklyTokenCap, startOfLocalWeek(this.now())],
    ];
    for (const [name, cap, since] of caps) {
      if (cap === null) continue;
      const used = repo.usageSum({ sinceIso: this.iso(since) }).total;
      if (used + inflight + estimate > cap) return `hard cap: ${name} token cap ${cap} would be exceeded (used ${used} + in flight ${inflight} + estimate ${estimate})`;
    }
    return null;
  }

  private observePeaks(repo: CompanyRepo): void {
    this.peakGlobal = Math.max(this.peakGlobal, this.store.countInFlight());
    this.peakPerCompany.set(repo.companyId, Math.max(this.peakPerCompany.get(repo.companyId) ?? 0, repo.countInFlight()));
  }

  private applyGuardSideEffects(repo: CompanyRepo, guard: GuardDecision): void {
    const key = `${guard.level}:${guard.window ?? ""}`;
    const prev = this.lastGuardLevel.get(repo.companyId);
    if (prev !== key) {
      this.lastGuardLevel.set(repo.companyId, key);
      if (guard.level === "warn") repo.event("limit.warning", "company", repo.companyId, { ...guard });
      if (guard.level === "pause") repo.event("limit.paused", "company", repo.companyId, { ...guard });
    }
    if (guard.level !== "ok") {
      const pending = repo.listApprovals({ status: "pending", kind: "limit_raise" }).some((a) => a.payload.window === guard.window && a.payload.level === guard.level);
      if (!pending) {
        repo.createApproval({
          kind: "limit_raise",
          payload: { window: guard.window, level: guard.level, usedPct: guard.effectivePct, planPct: guard.planPct, sharePct: guard.sharePct, resumeAt: guard.resumeAt, message: guard.reason },
          proposedBy: "system:limit-guard",
          reason: guard.reason,
        });
      }
    }
    // Explain why queued tasks are not starting (visible in the UI; no state change).
    const why = guard.level === "pause" ? `limit guard: paused until ${guard.resumeAt ?? "reset"}` : guard.level === "warn" ? "limit guard: high priority only" : null;
    for (const t of repo.listTasks({ state: "queued" })) {
      const reason = why && !guard.allowed.includes(t.priority) ? why : t.stateReason?.startsWith("limit guard") ? null : t.stateReason;
      if (reason !== t.stateReason) repo.setTaskReason(t.id, reason);
    }
  }

  /** Router decision for a task (PLAN §11). With routing off, the employee's configured tier is used. */
  routeFor(repo: CompanyRepo, task: Task): RouteDecision {
    const employee = task.assigneeId ? repo.getEmployee(task.assigneeId) : undefined;
    if (!this.routing) {
      const tier = employee?.modelPolicy.tier ?? "light";
      return { tier, kind: "drafting", escalated: false, reason: `routing off → employee tier ${tier}` };
    }
    const history = { runs: repo.listRuns({ taskId: task.id }).map((r) => ({ tier: r.tier, outcome: r.outcome })) };
    return route({ title: task.title, spec: task.spec }, { role: employee?.role ?? "", isCoordinator: employee ? employee.reportsTo === null && repo.listEmployees().length > 1 : false }, history);
  }

  /** Cancel a task. A running task's turn is interrupted through the adapter. */
  cancelTask(repo: CompanyRepo, taskId: string): Task | undefined {
    const t = repo.getTask(taskId);
    if (!t) return undefined;
    if (t.state === "running") {
      this.cancelled.add(taskId);
      const runId = this.runningRuns.get(taskId);
      if (runId) this.adapter.cancel(runId);
      return repo.getTask(taskId);
    }
    // One transaction: a review card for a cancelled quest would decide nothing, so the two can never be apart.
    return repo.transaction(() => {
      const cancelled = repo.transitionTask(t.id, ["queued", "blocked", "claimed", "review"], "cancelled", { stateReason: "cancelled by owner" });
      if (cancelled) for (const a of pendingReviews(repo, taskId)) retireReview(repo, a, "quest cancelled");
      return cancelled;
    });
  }

  /** A task the owner sent back after a cut-off answer runs without a budget, or it would just be cut off again. */
  private outputFor(repo: CompanyRepo, task: Task, tier: ModelTier): TurnOutput {
    const t = this.outputPlan?.[tier];
    const lifted = repo.listRuns({ taskId: task.id }).some((r) => r.truncation === "flagged");
    return { effort: t?.effort ?? null, answerTokens: lifted ? null : (t?.answerTokens ?? null), maxOutputTokens: lifted ? null : (t?.maxOutputTokens ?? null) };
  }

  /** The model refused an effort: remember it (across restarts) so no later turn sends it, and say so once. */
  private noteEffortRejection(model: string | null, rejected: NonNullable<RunResult["effortRejected"]>, reportedModel: string): void {
    const name = model ?? reportedModel;
    this.store.recordEffortRejection(name, rejected.effort, rejected.message);
    if (this.outputPlan) this.outputPlan = withEffortRejected(this.outputPlan, model, rejected.effort);
    this.store.appendEvent(null, "effort.rejected", "adapter", this.adapter.id, { model: name, effort: rejected.effort, message: rejected.message });
    this.log(`warning: ${name} rejected reasoning effort "${rejected.effort}"; that tier now uses the model default`);
  }

  /**
   * An answer stopped at the output ceiling. One bounded continuation, when there is text to continue and the
   * caps allow it; otherwise (or if that is cut off too) the run is flagged for the owner. A failed continuation
   * fails the run, carrying the tokens already spent.
   */
  private async finishTruncated(repo: CompanyRepo, task: Task, batch: Task[], first: RunResult, output: TurnOutput, sentEffort: string | null, runTurn: (extra: { prompt: BuiltPrompt; effort: string | null; maxOutputTokens: number | null }) => Promise<RunResult>, prompt: BuiltPrompt, model: string | null): Promise<{ result: RunResult; truncation: RunTruncation; why: string | null }> {
    const spent = first.usage.tokensIn + first.usage.tokensOut;
    const ceiling = continuationCeiling(output.maxOutputTokens);
    const estimate = spent + tokensForChars(prompt.text.length + first.output.length) + this.imageTokens(repo, task) + (ceiling ?? 0);
    const used = repo.usageSum({ taskId: task.id }).total;
    const why = batch.length > 1 ? "batched turns are not continued"
      : !first.output.trim() ? "reasoning used the whole limit, so there is no text to continue"
      : this.cancelled.has(task.id) ? "cancelled"
      : task.tokenCap !== null && used + estimate > task.tokenCap ? `a continuation would pass the task's token cap ${task.tokenCap}`
      : this.hardCapReason(repo, repo.company(), estimate, task.id);
    if (why) return { result: first, truncation: "flagged", why };
    const body = continuationBody(prompt.body, first.output);
    let next: RunResult;
    try {
      next = await runTurn({ prompt: { ...prompt, body, text: `${prompt.prefix}\n\n${body}` }, effort: continuationEffort(sentEffort), maxOutputTokens: ceiling });
    } catch (err) {
      const e = err instanceof AdapterError ? err : new AdapterError("transient", err instanceof Error ? err.message : String(err));
      throw new AdapterError(e.kind, e.message, e.resetsAt, e.usage ? addUsage(first.usage, e.usage) : first.usage, e.code);
    }
    if (next.effortRejected) this.noteEffortRejection(model, next.effortRejected, next.model);
    const merged = `${first.output}${next.output}`;
    const result: RunResult = { ...next, output: merged, usage: addUsage(first.usage, next.usage), artifacts: next.artifacts.map((a) => ({ ...a, content: merged })), proposals: [...first.proposals, ...next.proposals] };
    return next.truncated ? { result, truncation: "flagged", why: "the continuation was cut off too" } : { result, truncation: "continued", why: null };
  }

  /**
   * Every tool call of this task goes through the runner, including adapter-structured proposals. Results of fenced
   * calls go back to the model in a follow-up turn, up to MAX_TOOL_ROUNDS and within the token caps. A failed
   * follow-up fails the run, carrying the tokens already spent.
   */
  private async runTools(repo: CompanyRepo, task: Task, employee: Employee, runId: string, first: RunResult, output: TurnOutput, sentEffort: string | null, runTurn: (extra: { prompt: BuiltPrompt; effort: string | null; maxOutputTokens: number | null }) => Promise<RunResult>, prompt: BuiltPrompt, model: string | null): Promise<{ result: RunResult; cutOff: boolean; approvals: string[] }> {
    const turn: ToolTurn = { runId, taskId: task.id, employeeId: employee.id, seen: new Set() };
    const approvals: string[] = [];
    let result = first;
    let latest = first;
    let body = prompt.body;
    for (let round = 0; ; round++) {
      // An adapter may answer despite the abort, which is best-effort: this check is what stops the tools.
      if (this.cancelled.has(task.id)) return { result, cutOff: false, approvals };
      const structured: RawToolCall[] = latest.proposals.map((p) => ({ tool: "external.request", args: { action: p.action, target: p.target, args: p.args, reason: p.reason }, source: "proposal" }));
      const results = this.tools.run(repo, turn, [...structured, ...parseToolCalls(latest.output)]);
      for (const r of results) if (r.approvalId) approvals.push(r.approvalId);
      const replies = results.filter((r) => r.source === "block");
      if (replies.length === 0 || round >= MAX_TOOL_ROUNDS) return { result, cutOff: false, approvals };

      body = toolResultsBody(body, latest.output, replies);
      const spent = result.usage.tokensIn + result.usage.tokensOut;
      const estimate = spent + tokensForChars(prompt.prefix.length + body.length) + this.imageTokens(repo, task) + (output.maxOutputTokens ?? 0);
      const used = repo.usageSum({ taskId: task.id }).total;
      const capped = task.tokenCap !== null && used + estimate > task.tokenCap ? `the task's token cap ${task.tokenCap}` : this.hardCapReason(repo, repo.company(), estimate, task.id);
      if (capped) {
        repo.event("task.cap_held", "task", task.id, { reason: `no tool follow-up: ${capped}`, estimate });
        return { result, cutOff: false, approvals };
      }
      try {
        latest = await runTurn({ prompt: { ...prompt, body, text: `${prompt.prefix}\n\n${body}` }, effort: sentEffort, maxOutputTokens: output.maxOutputTokens });
      } catch (err) {
        const e = err instanceof AdapterError ? err : new AdapterError("transient", err instanceof Error ? err.message : String(err));
        throw new AdapterError(e.kind, e.message, e.resetsAt, e.usage ? addUsage(result.usage, e.usage) : result.usage, e.code);
      }
      if (latest.effortRejected) {
        sentEffort = null;
        this.noteEffortRejection(model, latest.effortRejected, latest.model);
      }
      const merged = `${result.output}\n\n${latest.output}`;
      result = { ...latest, output: merged, usage: addUsage(result.usage, latest.usage), artifacts: latest.artifacts.map((a) => ({ ...a, content: merged })), proposals: [] };
      if (latest.truncated) return { result, cutOff: true, approvals }; // a partial answer runs no tools
    }
  }

  private buildPromptFor(repo: CompanyRepo, tasks: Task[], employee: Employee | undefined, answerTokens: number | null, strip?: StripView): { prompt: BuiltPrompt; handoffChars: number } {
    const company = repo.company();
    const persona = employee ? { name: employee.name, role: employee.role, ...employee.persona, instructions: employee.personaPrompt } : { name: "Unassigned", role: "", voice: "", values: "", dont: "" };
    const goals = repo.listGoals().filter((g) => g.status === "active").map((g) => g.title);
    const score = scoreFor(this.store, repo.companyId);
    const primary = tasks[0]!;
    const summary = employee ? (score.latestSummary(employee.id)?.content ?? null) : null;
    // Retrieval query = task titles (specs are long and dilute lexical relevance).
    const items = score.topK(tasks.map((t) => t.title).join(" "), DEFAULT_BOUNDS.maxItems).map((i) => renderItemForPrompt(i, DEFAULT_BOUNDS.itemChars));
    const parent = primary.parentId ? repo.getTask(primary.parentId) : undefined;
    const rejectedRuns = new Set(parent ? repo.listReviews(parent.id).filter((r) => r.verdict === "rejected").map((r) => r.runId) : []);
    const handoff = parent ? (repo.listRuns({ taskId: parent.id }).find((r) => r.outcome === "success" && !rejectedRuns.has(r.id))?.output ?? null) : null;
    const prompt = buildPrompt({
      system: DEFAULT_SYSTEM,
      persona,
      charter: { companyName: company.name, mission: company.mission, goals },
      // A structured quest makes no tool calls: the host writes its output. So it is shown no tools, only the shape.
      tools: employee && !primary.outputSchema ? toolLines(questTools(employee.toolAllowlist, primary.allowedTools)) : [],
      context: { summary, items, handoff },
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, spec: questBrief(repo, t, strip) })),
      answerTokens,
      jsonShape: primary.outputSchema ? schemaSketch(primary.outputSchema) : null,
    });
    return { prompt, handoffChars: handoff?.length ?? 0 };
  }

  private async execute(repo: CompanyRepo, task: Task): Promise<void> {
    const employee = task.assigneeId ? repo.getEmployee(task.assigneeId) : undefined;

    // Images are checked first: a quest whose images cannot go, or no longer match, never runs without them.
    const carried = this.attachmentsFor(repo, task);
    if ("refused" in carried) {
      const reason = `image inputs: ${carried.refused}`;
      repo.transitionTask(task.id, ["claimed"], "blocked", { stateReason: reason, attemptsDelta: -1 });
      repo.event("task.input_refused", "task", task.id, { reason, images: sharedImages(repo, task.id).map((i) => ({ sha256: i.sha256, bytes: i.bytes })) });
      this.blockedInbox(repo, task, reason, "input");
      if (employee) repo.setEmployeeStatus(employee.id, "blocked", { taskId: task.id, reason });
      return;
    }
    const attachments = carried.attachments;
    // A declared output never runs as free text: not with a stored schema that no longer reads, nor on a transport that
    // cannot hold the answer to it.
    const outputRefused = task.outputPath && !task.outputSchema ? "the schema stored for this quest is unreadable or outside the supported subset, so it was not run as free text. Cancel it and post it again."
      : task.outputSchema && !this.adapter.capabilities().responseSchema ? `this quest declares an output schema, and the ${this.adapter.id} transport cannot hold an answer to one. Structured output runs on the local transport: switch to it, then unblock.`
      : null;
    if (outputRefused) {
      const reason = `output schema: ${outputRefused}`;
      repo.transitionTask(task.id, ["claimed"], "blocked", { stateReason: reason, attemptsDelta: -1 });
      repo.event("task.output_refused", "task", task.id, { reason, adapter: this.adapter.id });
      this.blockedInbox(repo, task, reason, "output");
      if (employee) repo.setEmployeeStatus(employee.id, "blocked", { taskId: task.id, reason });
      return;
    }
    const structured = task.outputSchema && task.outputPath ? { schema: task.outputSchema, path: task.outputPath } : null;
    const decision = this.routeFor(repo, task);
    const tier = decision.tier;
    const est = this.estimateFor(repo, task, tier);
    const used = repo.usageSum({ taskId: task.id }).total;

    // Hard per-task token cap, checked before the run (PLAN §15).
    if (task.tokenCap !== null && used + est > task.tokenCap) {
      const reason = `token cap ${task.tokenCap} would be exceeded (used ${used} + estimate ${est})`;
      repo.transitionTask(task.id, ["claimed"], "blocked", { stateReason: reason, attemptsDelta: -1 });
      this.blockedInbox(repo, task, reason, "token_cap");
      if (employee) repo.setEmployeeStatus(employee.id, "blocked", { taskId: task.id, reason });
      return;
    }

    // Re-check the hard daily/weekly caps right before the run (usage may have landed since the claim).
    const capReason = this.hardCapReason(repo, repo.company(), est, task.id);
    if (capReason) {
      repo.transitionTask(task.id, ["claimed"], "queued", { stateReason: capReason, attemptsDelta: -1 });
      repo.event("task.cap_held", "task", task.id, { reason: capReason, estimate: est });
      if (employee) repo.setEmployeeStatus(employee.id, "idle", { taskId: task.id, reason: capReason });
      return;
    }

    const running = repo.transitionTask(task.id, ["claimed"], "running");
    if (!running) return;

    // Batching: small light-tier tasks of the same employee from the same 5-minute window share one turn.
    const batch: Task[] = [running];
    // An employee with tools is not batched: calls and their results belong to one task. Nor is a quest a human
    // reviews: its evidence has to be its own. Size is judged on the brief, so large inputs never ride along unchecked.
    // A quest with images is not batched either: its images belong to its own turn.
    // Nor is a structured quest: its one turn answers in its own schema.
    if (this.batching && employee && tier === "light" && employee.toolAllowlist.length === 0 && running.reviewMode === "auto" && !hasImages(repo, running.id) && !running.outputSchema) {
      // A companion is held to its own cap as if it ran alone, before anything claims it.
      const cands = repo
        .claimableTasks(this.iso())
        .filter((t) => t.id !== task.id && t.assigneeId === employee.id && t.reviewMode === "auto" && !hasImages(repo, t.id) && !t.outputSchema)
        .map((t) => ({ t, tier: this.routeFor(repo, t).tier }))
        .filter(({ t, tier: tt }) => t.tokenCap === null || repo.usageSum({ taskId: t.id }).total + this.estimateFor(repo, t, tt) <= t.tokenCap);
      const plan = planBatch(
        { id: task.id, assigneeId: task.assigneeId, spec: questBrief(repo, task), title: task.title, createdAt: task.createdAt, tier },
        cands.map(({ t, tier: tt }) => ({ id: t.id, assigneeId: t.assigneeId, spec: questBrief(repo, t), title: t.title, createdAt: t.createdAt, tier: tt })),
      );
      const mates = plan.slice(1).map((m) => cands.find((c) => c.t.id === m.id)!.t);
      const cost = mates.length ? this.batchEstimate(repo, [running, ...mates], employee, tier) : null;
      if (cost !== null) {
        // The assembled turn has to fit every member's share and the company caps, or the lead runs alone.
        const share = cost - Math.floor(cost / (mates.length + 1)) * mates.length; // the largest share any member is charged
        const fits = [running, ...mates].every((t) => t.tokenCap === null || repo.usageSum({ taskId: t.id }).total + share <= t.tokenCap) && !this.hardCapReason(repo, repo.company(), cost, task.id);
        if (fits) {
          for (const m of mates) {
            const claimed = repo.claimTask(m.id);
            const r = claimed && repo.transitionTask(m.id, ["claimed"], "running");
            if (r) batch.push(r);
          }
          if (batch.length > 1) this.reserve(repo.companyId, task.id, batch.length === mates.length + 1 ? cost : this.batchEstimate(repo, batch, employee, tier));
        } else repo.event("task.cap_held", "task", task.id, { reason: "batch would pass a token cap; running alone", estimate: cost });
      }
    }
    const batchId = batch.length > 1 ? newId("bat") : null;
    if (batchId) repo.event("run.batched", "task", task.id, { batchId, taskIds: batch.map((t) => t.id), employeeId: employee?.id ?? null });

    const output = this.outputFor(repo, task, tier);
    const { prompt, handoffChars } = this.buildPromptFor(repo, batch, employee, output.answerTokens);
    // Naive baseline: the employee's entire transcript pasted in instead of summary + top-k.
    const history = employee ? repo.runsSince(employee.id, null).reduce((n, r) => n + (r.output?.length ?? 0) + 200, 0) : 0;
    const fullHistoryChars = prompt.text.length - prompt.contextChars + history + handoffChars;
    const model = this.tierModel(tier);
    const runIndex = repo.countRuns(task.id);
    const runs = batch.map((t) => repo.startRun({ taskId: t.id, employeeId: employee?.id ?? null, adapter: this.adapter.id, model: model ?? this.adapter.model, tier, batchId, promptPrefixHash: prompt.prefixHash, effort: output.effort, answerBudgetTokens: output.answerTokens }));
    const run = runs[0]!;
    const reportProgress: ReportProgress = (stage, label) => {
      if (this.cancelled.has(task.id)) return;
      const progress: RunProgress = { employeeId: employee?.id ?? null, taskId: task.id, stage, label };
      repo.event("run.progress", "run", run.id, progress);
    };
    repo.event("run.routed", "run", run.id, { taskId: task.id, tier, kind: decision.kind, escalated: decision.escalated, reason: decision.reason, model, effort: output.effort, answerTokens: output.answerTokens, maxOutputTokens: output.maxOutputTokens, promptChars: prompt.text.length, contextChars: prompt.contextChars, images: attachments.map((a) => ({ sha256: a.sha256, bytes: a.bytes })) });
    for (const t of batch) this.runningRuns.set(t.id, run.id);
    const cwd = workspacePaths(this.dataDir, repo.company().slug).files;
    mkdirSync(cwd, { recursive: true });
    const formImage = structured !== null && isFormSchema(structured.schema) && attachments.length > 0;
    const runTurn = (extra: TurnExtra): Promise<RunResult> => {
      let received = false;
      if (!formImage) reportProgress("send", "Sending prompt to model…");
      return this.adapter.run(
        {
          runId: run.id,
          companyId: repo.companyId,
          taskId: task.id,
          employeeId: employee?.id ?? null,
          runIndex,
          title: batch.length > 1 ? `${task.title} (+${batch.length - 1} batched)` : task.title,
          spec: task.spec,
          persona: employee ? { name: employee.name, role: employee.role, ...employee.persona } : null,
          tier,
          cwd,
          model,
          // Every turn of the run, follow-ups and continuations too: each chat call starts without the earlier ones.
          ...(attachments.length ? { attachments } : {}),
          ...extra,
          ...(extra.effort ? { effortFallback: true } : {}),
        },
        (e) => {
          repo.event("run.phase", "run", run.id, { phase: e.phase, taskId: task.id, employeeId: employee?.id ?? null });
          if (employee && (e.phase === "thinking" || e.phase === "working")) repo.setEmployeeStatus(employee.id, e.phase, { taskId: task.id, taskTitle: task.title });
          if (!formImage && !received && e.phase === "working") {
            received = true;
            reportProgress("receive", "Receiving response…");
          }
        },
      );
    };
    let result: RunResult;
    let firstTurn: RunResult;
    let sentEffort = output.effort;
    let truncation: RunTruncation | null = null;
    let flagReason: string | null = null;
    let approvals: string[] = [];
    let structuredCheck: StructuredCheck | null = null;
    let conflicts: StripConflict[] | null = null;
    try {
      // M3e: a form quest with extractionTiles reads its one image strip by strip; the host merges the lists.
      if (formImage) reportProgress("read_image", "Reading form image…");
      const tiles = formImage && attachments.length === 1 ? Math.max(1, task.extractionTiles ?? 1) : 1;
      if (tiles > 1) {
        const t = await this.extractTiled(repo, task, employee, run.id, attachments[0]!, tiles, output, structured!, runTurn, reportProgress);
        result = firstTurn = t.result;
        conflicts = t.conflicts;
      } else result = firstTurn = await runTurn({ prompt, effort: output.effort, maxOutputTokens: output.maxOutputTokens, ...(structured ? { responseSchema: { name: "quest_output", schema: wireSchema(structured.schema) }, greedy: true } : {}) });
      if (result.effortRejected) {
        sentEffort = null;
        this.noteEffortRejection(model, result.effortRejected, result.model);
      }
      if (structured) {
        // One turn, no continuation and no tools: a cut-off reply is checked like any other and fails the schema.
        if (!this.cancelled.has(task.id)) {
          const out = this.writeStructured(repo, task, employee, run.id, result, structured, reportProgress);
          structuredCheck = out.check;
          if (out.check.valid && isFormSchema(structured.schema)) {
            const form = out.value as { fields: Array<{ label: string } & Reading> };
            // Fewer fields than the owner expects is flagged, never filled in: the host cannot know what is missing.
            const count = fieldCount(form.fields.length, task.expectedFields);
            // A label two strips read differently is a hint on its field, from the tiles record: no extra model call.
            structuredCheck = { ...out.check, fields: count, fieldList: cardFields(form.fields), ...(conflicts?.length ? { conflicts: cardConflicts(conflicts) } : {}) };
            // A form read from an image is asked about again, field by field. Its calls and tokens land on this run's meter.
            if (attachments.length) {
              const v = await this.verifyForm(repo, task, run.id, form, count, structured.path, result.usage, runTurn, reportProgress);
              result = { ...result, usage: addUsage(result.usage, v.usage), artifacts: [...result.artifacts, { name: `${task.id}.verify.json`, content: v.artifact }] };
              structuredCheck = { ...structuredCheck, verify: v.summary };
            }
          }
        }
      } else if (result.truncated) {
        const reason = result.truncated.reason;
        const partialChars = result.output.length;
        const done = await this.finishTruncated(repo, task, batch, result, output, sentEffort, runTurn, prompt, model);
        result = done.result;
        truncation = done.truncation;
        if (done.why) flagReason = `answer cut off at the output limit: ${done.why}. The partial answer is on the run; approving runs the task again with no answer budget.`;
        repo.event("run.truncated", "run", run.id, { taskId: task.id, reason, handling: truncation, why: done.why, partialChars, maxOutputTokens: output.maxOutputTokens });
      }
      // A partial or cancelled answer runs nothing.
      if (employee && !structured && !flagReason && !this.cancelled.has(task.id)) {
        const done = await this.runTools(repo, task, employee, run.id, result, output, sentEffort, runTurn, prompt, model);
        result = done.result;
        approvals = done.approvals;
        if (done.cutOff) {
          truncation = "flagged";
          flagReason = "answer cut off at the output limit after a tool call. The partial answer is on the run; approving runs the task again with no answer budget.";
          repo.event("run.truncated", "run", run.id, { taskId: task.id, reason: "tool follow-up", handling: truncation, why: "the follow-up turn was cut off", partialChars: result.output.length, maxOutputTokens: output.maxOutputTokens });
        }
      }
    } catch (err) {
      batch.forEach((t, i) => this.handleFailure(repo, t, runs[i]!.id, employee?.id ?? null, i === 0 ? err : new AdapterError(err instanceof AdapterError ? err.kind : "transient", err instanceof Error ? err.message : String(err), err instanceof AdapterError ? err.resetsAt : null)));
      return;
    } finally {
      for (const t of batch) this.runningRuns.delete(t.id);
    }

    const price = this.adapter.billing === "api" ? this.store.priceFor(result.model, this.iso()) : undefined;
    const outputs = batch.length > 1 ? splitBatchedOutput(result.output, batch.map((t) => t.id)) : { [task.id]: result.output };
    const share = (n: number, i: number) => (i === 0 ? n - Math.floor(n / batch.length) * (batch.length - 1) : Math.floor(n / batch.length));
    // Per-turn overhead: measured once per transport from the first single-task turn with reported usage.
    // Not from a turn with images: their tokens are not prompt characters, so they would read as overhead.
    if (firstTurn.usage.source === "reported" && batch.length === 1 && !attachments.length && !this.store.transportOverhead(this.adapter.id)) {
      const measured = measureOverhead(firstTurn.usage.tokensIn, prompt.text.length);
      this.store.setTransportOverhead(this.adapter.id, measured, "first_turn");
      this.store.appendEvent(null, "transport.overhead", "adapter", this.adapter.id, { tokens: measured, source: "first_turn" });
    }
    const overhead = { actual: this.overheadFor(), batchSize: batch.length, prefixTokens: tokensForChars(prompt.prefix.length), compare: this.compareOverheadFn(this.adapter.id) };
    // Routing saves nothing when the routed tier runs on the same model as strong (live catalogs with one model).
    const tierMap = (this.adapter as { tierModels?: Partial<Record<ModelTier, string | null>> }).tierModels;
    const sameModelAsStrong = tierMap ? (tierMap[tier] ?? null) === (tierMap.strong ?? null) : false;
    if (!flagReason && task.reviewMode === "human") reportProgress("prepare_review", "Writing output & preparing owner review…");
    else reportProgress("write_output", "Writing output…");
    batch.forEach((t, i) => {
      const usage = { tokensIn: share(result.usage.tokensIn, i), tokensOut: share(result.usage.tokensOut, i), tokensCached: share(result.usage.tokensCached, i), source: result.usage.source };
      const tokensReasoning = result.usage.tokensReasoning === undefined ? null : share(result.usage.tokensReasoning, i);
      const a = accountRun(this.adapter, { title: t.title, spec: t.spec }, tier, prompt.text.length, fullHistoryChars, { overhead, actual: usage, sameModelAsStrong });
      const tAcct = { baselineTokensEst: a.baselineTokensEst, routingSavedEst: a.routingSavedEst, compactionSavedEst: a.compactionSavedEst, batchingSavedEst: a.batchingSavedEst, overheadSavedEst: a.transportComparisonEst, overheadTokens: a.overheadTokens };
      repo.finishRun(runs[i]!.id, {
        outcome: truncation === "flagged" ? "truncated" : "success",
        ...usage,
        tokensReasoning,
        effort: sentEffort,
        truncation,
        costUsd: costUsd(usage, price, this.adapter.billing),
        usageSource: usage.source,
        output: outputs[t.id] ?? result.output,
        limitSnapshot: result.limitSnapshot,
        model: result.model,
        // A batched turn saves the per-task overhead of the merged tasks; the baseline counts them separately.
        ...tAcct,
      });
    });
    if (result.limitSnapshot) this.recordLimits(result.limitSnapshot);
    for (const [i, t] of batch.entries()) this.writeArtifacts(repo, t, runs[i]!.id, result, outputs[t.id] ?? result.output);

    let reviewApproval: string | null = null;
    for (const [i, t] of batch.entries()) {
      if (this.cancelled.delete(t.id)) {
        repo.transitionTask(t.id, ["running"], "cancelled", { stateReason: "cancelled by owner" });
        continue;
      }
      if (flagReason) {
        repo.transitionTask(t.id, ["running"], "blocked", { stateReason: flagReason });
        this.blockedInbox(repo, t, flagReason, "truncated");
        continue;
      }
      reviewApproval = this.closeOrAwaitReview(repo, t, runs[i]!.id, outputs[t.id] ?? result.output, `auto-reviewed (${tier} tier${batchId ? ", batched" : ""})`, structuredCheck, reportProgress) ?? reviewApproval;
    }
    if (flagReason) {
      // A partial answer feeds nothing: no memory proposals, no summary, no external actions.
      if (employee) repo.setEmployeeStatus(employee.id, "blocked", { taskId: task.id, reason: flagReason });
      return;
    }
    if (employee) repo.setEmployeeStatus(employee.id, "done", { taskId: task.id, taskTitle: task.title, tokens: result.usage.tokensIn + result.usage.tokensOut });

    // Employee memory proposals (untrusted): claims are quote-checked, decisions go to the owner inbox. A structured
    // reply is data, not prose, and proposes nothing.
    if (employee && !structured) {
      const { proposals, invalid } = parseMemoryProposals(result.output);
      if (proposals.length || invalid.length) {
        const applied = applyMemoryProposals(scoreFor(this.store, repo.companyId), employee.id, proposals, run.id);
        if (invalid.length || applied.rejected.length) repo.event("memory.claim_rejected", "run", run.id, { invalid, rejected: applied.rejected });
      }
    }
    if (employee) {
      this.compact(repo, employee);
    }

    // Requested during the turn; "done" above must not hide that the employee is waiting on the owner.
    const waitingOn = approvals[0] ?? reviewApproval;
    if (employee && waitingOn) repo.setEmployeeStatus(employee.id, "waiting_for_owner", { approvalId: waitingOn, taskId: task.id });
  }

  /**
   * Check a structured reply and, when it matches, write it as the host: the same workspace.write a model call would
   * use, through the same gates (allowlist, quest scope, host policy, sandbox), with its evidence copy and hash. The
   * events say the host wrote it from model output. A reply that fails writes nothing.
   */
  private writeStructured(repo: CompanyRepo, task: Task, employee: Employee | undefined, runId: string, result: RunResult, s: { schema: OutputSchema; path: string }, reportProgress: ReportProgress): { check: StructuredCheck; value: unknown } {
    const { value, issues } = checkReply(s.schema, result.output, result.truncated !== undefined);
    repo.event("run.output_checked", "run", runId, { taskId: task.id, path: s.path, valid: issues.length === 0, issues, replyChars: result.output.length, truncated: result.truncated !== undefined });
    const check = (note: string | null, written: boolean): { check: StructuredCheck; value: unknown } => ({ check: { path: s.path, valid: issues.length === 0, note, written, issues }, value });
    if (issues.length) return check(invalidNote(issues), false);
    if (!employee) return check(`the output matched the schema, but the quest has no hero to write ${s.path} as`, false);
    const turn: ToolTurn = { runId, taskId: task.id, employeeId: employee.id, seen: new Set() };
    reportProgress("write_structured", "Writing structured output…");
    const [w] = this.tools.run(repo, turn, [{ tool: "workspace.write", args: { path: s.path, content: fileContent(value) }, source: "host" }]);
    if (!w?.ok) return check(`the output matched the schema, but the host could not write ${s.path}: ${w?.text ?? "nothing ran"}`, false);
    return check(null, true);
  }

  /**
   * Tiled extraction (M3e): the quest's one PNG cut into `tiles` overlapping full-width strips, one greedy extraction call
   * per strip with the same schema and a brief naming that strip. The host merges the lists (mergeStripFields) and the
   * merged list stands in for the reply, so it is checked and written like any other. The first strip whose reply does not
   * match the schema ends the extraction, and its reply is the one checked: nothing is written. The calls land on this
   * run's meter; the cut, every strip and every merge conflict go in `<task>.tiles.json`.
   */
  private async extractTiled(repo: CompanyRepo, task: Task, employee: Employee | undefined, runId: string, image: ImageAttachment, tiles: number, output: { effort: string | null; maxOutputTokens: number | null; answerTokens: number | null }, structured: { schema: OutputSchema; path: string }, runTurn: (extra: TurnExtra) => Promise<RunResult>, reportProgress: ReportProgress): Promise<{ result: RunResult; conflicts: StripConflict[] | null }> {
    reportProgress("slice", `Slicing form into ${tiles} strips…`);
    const bounds = stripBounds(pngInfo(image.data).height, tiles);
    const responseSchema = { name: "quest_output", schema: wireSchema(structured.schema) };
    const strips: StripRecord[] = [];
    const lists: FormField[][] = [];
    let usage: RunResult["usage"] | null = null;
    let last: RunResult | null = null;
    let failed: RunResult | null = null;
    for (const [i, b] of bounds.entries()) {
      const data = cropRows(image.data, b.top, b.height);
      const view: StripView = { index: i + 1, of: tiles, bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") };
      const strip = imageAttachment({ label: `${image.label} (strip ${view.index} of ${tiles})`, mediaType: "image/png", sha256: view.sha256, bytes: view.bytes }, new Uint8Array(data));
      const { prompt } = this.buildPromptFor(repo, [task], employee, output.answerTokens, view);
      reportProgress("read_strip", `Reading strip ${view.index}/${tiles}…`);
      const r = await runTurn({ prompt, effort: output.effort, maxOutputTokens: output.maxOutputTokens, responseSchema, greedy: true, attachments: [strip] });
      usage = usage ? addUsage(usage, r.usage) : r.usage;
      last = r;
      const c = checkReply(structured.schema, r.output, r.truncated !== undefined);
      const fields = c.issues.length ? null : (c.value as { fields: FormField[] }).fields;
      strips.push({ index: view.index, top: b.top, height: b.height, sha256: view.sha256, bytes: view.bytes, valid: fields !== null, fields: fields?.length ?? null, tokensIn: r.usage.tokensIn, tokensOut: r.usage.tokensOut });
      if (!fields) {
        failed = r;
        break;
      }
      lists.push(fields);
      if (this.cancelled.has(task.id)) break;
    }
    const merged = failed ? null : mergeStripFields(lists, reportProgress);
    repo.event("run.tiled", "run", runId, { taskId: task.id, tiles, overlap: STRIP_OVERLAP, strips: strips.map(({ index, top, height, valid, fields }) => ({ index, top, height, valid, fields })), fieldsMerged: merged?.fields.length ?? null, conflicts: merged?.conflicts.length ?? null, tokensIn: usage!.tokensIn, tokensOut: usage!.tokensOut });
    const artifact = { name: `${task.id}.tiles.json`, content: tilesArtifact(structured.path, image.label, STRIP_OVERLAP, strips, merged) };
    const base = failed ?? last!;
    const result: RunResult = { ...base, output: merged ? fileContent({ fields: merged.fields }) : base.output, usage: usage!, artifacts: [...base.artifacts, artifact] };
    if (merged) delete result.truncated;
    return { result, conflicts: merged?.conflicts ?? null };
  }

  /**
   * The verify pass of a form quest: one call per field, with the same system message and image, then one question. A
   * field pass 1 filled is re-read; a field pass 1 left blank gets a yes/no question. Pass 2 is compared with pass 1 and
   * never replaces it. A field that disagrees, or is not asked about (a failed call, a cancel, the token caps, more than
   * VERIFY_MAX_FIELDS fields), is marked needsHumanCheck. A failed call ends the pass rather than hammering a server that
   * is down; the tokens it burned still count.
   */
  private async verifyForm(repo: CompanyRepo, task: Task, runId: string, value: { fields: Array<{ label: string } & Reading> }, count: FieldCount, path: string, spent: RunResult["usage"], runTurn: (extra: TurnExtra) => Promise<RunResult>, reportProgress: ReportProgress): Promise<{ usage: RunResult["usage"]; summary: VerifySummary; artifact: string }> {
    const fields = value.fields;
    const attempts = Math.min(fields.length, VERIFY_MAX_FIELDS);
    const perCall = tokensForChars(VERIFY_PROMPT.text.length + verifyQuestion("x".repeat(40)).length) + this.imageTokens(repo, task) + VERIFY_MAX_TOKENS;
    const estimate = spent.tokensIn + spent.tokensOut + perCall * attempts;
    const used = repo.usageSum({ taskId: task.id }).total;
    const capped = task.tokenCap !== null && used + estimate > task.tokenCap ? `it would pass the task's token cap ${task.tokenCap}` : this.hardCapReason(repo, repo.company(), estimate, task.id);
    let usage: RunResult["usage"] = { tokensIn: 0, tokensOut: 0, tokensCached: 0, source: "reported" };
    let calls = 0;
    let stop: string | null = capped ? `not re-read: ${capped}` : null;
    const out: VerifiedField[] = [];
    if (capped && fields.length) reportProgress("verify_skipped", `Verify skipped (token cap) — flagging ${fields.length} field${fields.length === 1 ? "" : "s"} unchecked`);
    for (const [i, f] of fields.entries()) {
      if (i >= VERIFY_MAX_FIELDS) {
        out.push(unread(fields, i, `not re-read: over the ${VERIFY_MAX_FIELDS}-field verify cap`));
        continue;
      }
      if (!stop && this.cancelled.has(task.id)) stop = "not re-read: the quest was cancelled";
      if (stop) {
        out.push(unread(fields, i, stop));
        continue;
      }
      const asBlank = checkFor(f) === "blank";
      calls++;
      reportProgress("verify", `Verifying fields (${calls}/${attempts})…`);
      // The hero's prompt is not sent: the question is about the image only.
      try {
        const r = await runTurn({ prompt: VERIFY_PROMPT, effort: null, maxOutputTokens: VERIFY_MAX_TOKENS, responseSchema: asBlank ? BLANK_RESPONSE : VERIFY_RESPONSE, greedy: true, afterImages: asBlank ? blankQuestion(f.label) : verifyQuestion(f.label) });
        usage = addUsage(usage, r.usage);
        const pass2 = r.truncated ? null : asBlank ? parseBlankAnswer(r.output) : parseReading(r.output);
        out.push(compareReadings(fields, i, pass2, r.truncated ? "not re-read: the re-read was cut off" : `not re-read: the re-read was not ${asBlank ? "yes or no" : "a reading"}`));
      } catch (err) {
        const e = err instanceof AdapterError ? err : new AdapterError("transient", err instanceof Error ? err.message : String(err));
        if (e.usage) usage = addUsage(usage, e.usage);
        stop = this.cancelled.has(task.id) ? "not re-read: the quest was cancelled" : `not re-read: a re-read failed (${e.message.slice(0, 160)})`;
        out.push(unread(fields, i, stop));
      }
    }
    const skipped = capped;
    if (capped) repo.event("task.cap_held", "task", task.id, { reason: `no verify pass: ${capped}`, estimate });
    const summary = verifySummary(out, calls, skipped);
    repo.event("run.verified", "run", runId, { taskId: task.id, path, calls, checked: summary.checked, flagged: summary.flaggedTotal, invalidRereads: summary.invalidRereads, fieldsListed: count.listed, expectedFields: count.expected, possiblyIncomplete: count.possiblyIncomplete, possiblyExtra: count.possiblyExtra, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, usageSource: calls ? usage.source : null, skipped });
    return { usage, summary, artifact: verifyArtifact(path, out, count, { calls, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, skipped }) };
  }

  /**
   * A finished run moves its quest to `review`, atomically with whatever closes it: an `auto` quest passes, a `human`
   * quest gets its review card, so a crash cannot leave one in review with no card. Returns the card's approval id.
   */
  private closeOrAwaitReview(repo: CompanyRepo, task: Task, runId: string, output: string, autoReason: string, structured: StructuredCheck | null, reportProgress: ReportProgress): string | null {
    return repo.transaction(() => {
      // Structured output that failed its schema, was not written, has fields to check, lists fewer or more fields than
      // expected, or has a label two strips read differently always waits for the owner, whatever the review mode.
      const flagged = structured?.verify?.flaggedTotal ?? 0;
      const count = structured?.fields;
      const short = count?.possiblyIncomplete ? `possibly incomplete (${count.listed} of ${count.expected} expected fields listed)` : null;
      const extra = count?.possiblyExtra ? `possibly extra fields (${count.listed} listed, ${count.expected} expected)` : null;
      const split = structured?.conflicts?.length ?? 0;
      const conflict = split ? `${split} field${split === 1 ? "" : "s"} read differently in two strips` : null;
      const unsure = structured !== null && (!structured.valid || !structured.written || flagged > 0 || short !== null || extra !== null || conflict !== null);
      const human = task.reviewMode === "human" || unsure;
      const checks = [short, extra, conflict, flagged ? `${flagged} field${flagged === 1 ? "" : "s"} need${flagged === 1 ? "s" : ""} a human check` : null].filter(Boolean).join("; ");
      const why = structured && !structured.valid ? "waiting for owner review: output did not match schema"
        : structured && !structured.written ? "waiting for owner review: output was not written"
        : checks ? `waiting for owner review: ${checks}`
        : "waiting for owner review";
      if (!repo.transitionTask(task.id, ["running"], "review", { stateReason: human ? why : null })) return null;
      if (!human) {
        repo.transitionTask(task.id, ["review"], "done", { stateReason: autoReason });
        return null;
      }
      if (task.reviewMode !== "human") reportProgress("prepare_review", "Preparing owner review…");
      const approval = repo.createApproval({
        kind: "decision",
        payload: {
          type: "quest_review",
          taskId: task.id,
          runId,
          title: `Review: ${task.title}`,
          acceptanceCriteria: task.acceptanceCriteria,
          artifacts: repo.listArtifacts(task.id, runId).map(({ id, root, path, bytes, sha256 }) => ({ id, root, path, bytes, sha256 })),
          // What the hero was shown, by reference: the card loads a shared image from the store by its hash.
          imageInputs: repo.listInputs(task.id).flatMap(({ kind, scope, label, mediaType, bytes, sha256 }) => (kind === "image" ? [{ scope, label, mediaType, bytes, sha256 }] : [])),
          outputPreview: output.slice(0, REVIEW_PREVIEW_CHARS),
          pendingApprovalIds: repo.pendingApprovalsForTask(task.id).map((a) => a.id),
          ...(structured ? { structuredOutput: structured } : {}),
        },
        proposedBy: task.assigneeId ?? "system",
        reason: "Accepting closes the quest. It approves no external action.",
      });
      return approval.id;
    });
  }

  /** Rolling per-employee summary after N runs or M tokens since the last one (PLAN §11 compaction). */
  compact(repo: CompanyRepo, employee: Employee): void {
    const score = scoreFor(this.store, repo.companyId);
    const last = score.latestSummary(employee.id);
    const fresh = repo.runsSince(employee.id, last?.lastRunId ?? null);
    const tokens = fresh.reduce((n, r) => n + r.tokensIn + r.tokensOut, 0);
    if (!shouldCompact({ runs: fresh.length, tokens }, this.compaction)) return;
    const titles = new Map(repo.listTasks({ assigneeId: employee.id }).map((t) => [t.id, t.title]));
    const content = buildSummary(last?.content ?? null, fresh.map((r) => ({ title: titles.get(r.taskId) ?? r.taskId, output: r.output })), this.compaction.maxChars);
    const tail = fresh[fresh.length - 1]!;
    score.addSummary({ employeeId: employee.id, content, runCount: (last?.runCount ?? 0) + fresh.length, tokensCovered: (last?.tokensCovered ?? 0) + tokens, lastRunId: tail.id, lastRunStartedAt: tail.startedAt });
  }

  private tierModel(tier: ModelTier): string | null {
    const map = (this.adapter as { tierModels?: Partial<Record<ModelTier, string | null>> }).tierModels;
    return map?.[tier] ?? null;
  }

  private handleFailure(repo: CompanyRepo, task: Task, runId: string, employeeId: string | null, err: unknown): void {
    const e = err instanceof AdapterError ? err : new AdapterError("transient", err instanceof Error ? err.message : String(err));
    const usage = e.usage ?? { tokensIn: 0, tokensOut: 0, tokensCached: 0, source: "estimated" as const };
    const outcome = e.kind === "limit_reached" ? "limit_reached" : e.kind === "logic" ? "logic_error" : "transient_error";
    repo.finishRun(runId, { outcome, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, tokensCached: usage.tokensCached, tokensReasoning: usage.tokensReasoning ?? null, costUsd: null, usageSource: usage.source, error: e.message });
    const current = repo.getTask(task.id)!;

    if (this.cancelled.delete(task.id)) {
      repo.transitionTask(task.id, ["running"], "cancelled", { stateReason: "cancelled by owner (turn interrupted)" });
      if (employeeId) repo.setEmployeeStatus(employeeId, "idle", { taskId: task.id, reason: "cancelled" });
      return;
    }
    if (e.kind === "limit_reached" && !e.resetsAt) {
      // SIWC: no reset time is documented or inferred (an app limit set by the owner may apply). Re-queue
      // without notBefore, refund the attempt, and pause all dispatch until the owner resumes.
      const message = "usage limit reached; paused until the owner resumes (see https://chatgpt.com/settings/usage)";
      repo.transitionTask(task.id, ["running"], "queued", { notBefore: null, stateReason: message, attemptsDelta: -1 });
      if (!this.usageLimitPause) {
        this.usageLimitPause = { since: this.iso(), message: e.message };
        this.store.appendEvent(null, "limit.usage_limit", "adapter", this.adapter.id, { message: e.message });
      }
      if (employeeId) repo.setEmployeeStatus(employeeId, "idle", { taskId: task.id, reason: "usage limit reached" });
      return;
    }
    if (e.kind === "limit_reached") {
      // Not a failure: re-queue until the reported reset, refund the attempt, and pause the shared plan (PLAN §8, §11).
      const resetsAt = e.resetsAt!;
      repo.transitionTask(task.id, ["running"], "queued", { notBefore: resetsAt, stateReason: `usage limit reached; queued until ${resetsAt}`, attemptsDelta: -1 });
      this.recordLimits([{ window: "5h", usedPct: 100, resetsAt, source: "reported" }], "limit_error");
      if (employeeId) repo.setEmployeeStatus(employeeId, "idle", { taskId: task.id, reason: "usage limit reached" });
      return;
    }
    if (e.kind === "logic") {
      const reason = `logic error: ${e.message}`;
      repo.transitionTask(task.id, ["running"], "blocked", { stateReason: reason });
      this.blockedInbox(repo, task, reason, "logic_error");
      if (employeeId) repo.setEmployeeStatus(employeeId, "blocked", { taskId: task.id, reason });
      return;
    }
    // transient: back off and retry, up to maxAttempts
    if (current.attempts >= this.maxAttempts) {
      repo.transitionTask(task.id, ["running"], "failed", { stateReason: `failed after ${current.attempts} attempts: ${e.message}` });
      if (employeeId) repo.setEmployeeStatus(employeeId, "idle", { taskId: task.id, reason: "task failed" });
      return;
    }
    const delay = this.backoffBaseMs * 2 ** (current.attempts - 1);
    repo.transitionTask(task.id, ["running"], "queued", { notBefore: this.iso(this.now() + delay), stateReason: `transient error, retry ${current.attempts + 1}/${this.maxAttempts} after ${delay}ms` });
    if (employeeId) repo.setEmployeeStatus(employeeId, "idle", { taskId: task.id, reason: "retrying" });
  }

  private blockedInbox(repo: CompanyRepo, task: Task, reason: string, cause: "token_cap" | "logic_error" | "truncated" | "interrupted" | "input" | "output"): void {
    repo.createApproval({
      kind: "decision",
      payload: { type: "task_blocked", cause, taskId: task.id, title: `Blocked: ${task.title}`, reason, tokenCap: task.tokenCap },
      proposedBy: task.assigneeId ?? "system",
      reason,
    });
  }

  /** One folder per run, so rework cannot overwrite what an earlier review looked at. A batch member's file holds its own part of the answer. */
  private writeArtifacts(repo: CompanyRepo, task: Task, runId: string, result: RunResult, ownOutput: string): void {
    const dir = join(workspacePaths(this.dataDir, repo.company().slug).artifacts, runId);
    mkdirSync(dir, { recursive: true });
    for (const a of result.artifacts) {
      if (!a.content) continue; // a cut-off turn may have written nothing
      const content = a.content === result.output ? ownOutput : a.content;
      const safe = a.name.replace(/[^A-Za-z0-9._-]/g, "_");
      writeFileSync(join(dir, safe), content, "utf8");
      indexArtifact(this.dataDir, repo, { taskId: task.id, runId, employeeId: task.assigneeId, root: "artifacts", path: `${runId}/${safe}` }, content);
    }
  }
}
