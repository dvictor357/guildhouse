// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm live:check` and `pnpm live:g2` logic (PLAN §16 gate G2) for both live transports:
//   chatgpt-direct (default): Sign in with ChatGPT + Responses API. SIWC documents no usage-window API, so the
//     primary hard stop is a per-run token budget plus the usage-limit error; an undocumented `x-codex-*`
//     header reading, when present, adds the 5h window cap.
//   codex: `codex app-server` (Codex's own login), reported windows via account/rateLimits.
// Tested against the fakes; the owner runs them live. live:check spends no plan usage (no inference).
import { execFileSync } from "node:child_process";
import { AdapterError, CHATGPT_USAGE_URL, EFFORT_PROBE_TASKS, probeAnswerCorrect, type AccountStatus, type EffortProbeTask, type FakeOpenAI, type FakeOpenAIOptions, type LimitWindowSnapshot } from "@covenant-hq/adapters";
import type { ModelTier } from "@covenant-hq/core";
import { LUMEN_COMPANY, LUMEN_GOAL } from "@covenant-hq/core";
import type { CompanyRepo } from "@covenant-hq/db";
import { answerBudgetModeFromEnv, compareOutputSide, describeTierOutput, effortModeFromEnv, measureOverhead, overheadWithinError, tierRoutingWarning, type AnswerBudgetMode, type EffortMode, type OutputPlan } from "@covenant-hq/router";
import { approveOrgPlan, proposeOrg } from "./org.js";
import { liveTierModels, type Runtime } from "./runtime.js";
import { ensureWorkspace } from "./workspace.js";

const NOT_REPORTED = `not reported (see ChatGPT settings → Usage: ${CHATGPT_USAGE_URL})`;

export interface LiveCheck {
  transport: string;
  /** Why no model per tier could be chosen (the reason live mode would refuse to switch on). */
  tierError: string | null;
  codexVersion: string | null;
  account: AccountStatus;
  signIn: { connected: boolean; planEnabled: boolean; registered: boolean } | null;
  models: string[];
  tierModels: Record<ModelTier, string | null> | null;
  tierWarning: string | null;
  /** Effort and answer budget per tier, as the next live session would use them. */
  outputPlan: OutputPlan | null;
  effortSupported: boolean;
  windows: LimitWindowSnapshot[];
  limitsSource: "reported" | "header-undocumented" | "unavailable";
  overhead: { tokens: number; source: string } | null;
}

/**
 * Read-only account check for the runtime's transport: signed in, models, the resolved model per tier (with a
 * collision warning) and the current windows when the transport reports them. No inference call is made.
 */
export async function liveCheck(rt: Runtime, opts: { versionCommand?: string[] | null } = {}): Promise<LiveCheck> {
  const a = rt.getLive();
  if (!a) throw new Error("Live mode is disabled: set GUILDHOUSE_ALLOW_LIVE=1 (or use --fake).");
  let codexVersion: string | null = null;
  if (rt.transport === "codex" && opts.versionCommand !== null) {
    const [cmd, ...args] = opts.versionCommand ?? ["codex", "--version"];
    try {
      codexVersion = execFileSync(cmd!, args, { encoding: "utf8", timeout: 15_000 }).trim();
    } catch (err) {
      codexVersion = `unavailable (${(err as Error).message.split("\n")[0]})`;
    }
  }
  const account = await a.accountStatus();
  const signIn = rt.transport === "chatgpt-direct" ? await rt.auth.status().then((s) => ({ connected: s.connected, planEnabled: s.planEnabled, registered: s.registered })) : null;
  let models: string[] = [];
  let tierModels: LiveCheck["tierModels"] = null;
  let windows: LimitWindowSnapshot[] = [];
  let tierError: string | null = null;
  if (account.signedIn) {
    const catalog = await a.modelCatalog().catch(() => []);
    models = catalog.filter((m) => !m.hidden).map((m) => m.id);
    // The same rule live mode uses, so what this prints is what would run.
    tierModels = await liveTierModels(a, rt.env).catch((err: Error) => ((tierError = err.message), null));
    windows = await a.refreshLimits();
  }
  const overhead = rt.store.transportOverhead(a.id);
  return {
    transport: rt.transport,
    tierError,
    codexVersion,
    account,
    signIn,
    models,
    tierModels,
    tierWarning: tierModels ? tierRoutingWarning(tierModels) : null,
    outputPlan: tierModels ? rt.outputPlanFor(tierModels) : null,
    effortSupported: a.capabilities().reasoningEffort ?? false,
    windows,
    limitsSource: windows.length ? windows[0]!.source === "header-undocumented" ? "header-undocumented" : "reported" : "unavailable",
    overhead: overhead ? { tokens: overhead.tokens, source: overhead.source } : null,
  };
}

export function formatLiveCheck(r: LiveCheck): string {
  const lines = [`transport     : ${r.transport}${r.transport === "chatgpt-direct" ? " (Responses API, Sign in with ChatGPT)" : r.transport === "local" ? " (model server on this machine, 127.0.0.1 or [::1] only)" : " (codex app-server, Codex's own login)"}`];
  if (r.transport === "local") {
    lines.push(`server        : ${r.account.available ? "reachable" : `unreachable — ${r.account.error}`}`);
    lines.push(`ready         : ${r.account.signedIn ? `yes (key: ${r.account.authMode === "apiKey" ? "set" : "none"})` : `no — ${r.account.error}`}`);
    lines.push("data egress   : none from Guildhouse (what the local server does with prompts is not checked)");
  } else if (r.transport === "codex") {
    lines.push(`codex version : ${r.codexVersion ?? "(not checked)"}`);
    lines.push(`app-server    : ${r.account.available ? `ok (${r.account.version ?? "?"})` : `unavailable — ${r.account.error}`}`);
    lines.push(`signed in     : ${r.account.signedIn ? `yes (${r.account.authMode})` : "no — run `codex login` in a terminal"}`);
    lines.push(`plan type     : ${r.account.planType ?? "unknown"}`);
  } else {
    const s = r.signIn;
    lines.push(`signed in     : ${s?.planEnabled ? "yes, plan usage allowed" : s?.connected ? "yes, but plan usage NOT allowed — sign in again and allow it" : "no — open Settings → Continue with ChatGPT"}`);
    lines.push(`usage         : ${CHATGPT_USAGE_URL} (tip: set an app limit for Covenant HQ there)`);
  }
  if (r.models.length) lines.push(`models        : ${r.models.join(", ")}`);
  if (r.tierModels) for (const t of ["light", "standard", "strong"] as const) lines.push(`${`tier ${t}`.padEnd(14)}: ${r.tierModels[t] ?? "(transport default)"} · ${describeTierOutput(r.outputPlan?.[t], r.effortSupported)}`);
  if (r.tierError) lines.push(`ERROR         : ${r.tierError}`);
  if (r.tierWarning) lines.push(`WARNING       : ${r.tierWarning}`);
  if (r.windows.length === 0 && r.transport !== "local") lines.push(`5h window     : ${NOT_REPORTED}`);
  for (const w of r.windows) lines.push(`${`${w.window} window`.padEnd(14)}: ${w.usedPct}% used, resets ${w.resetsAt ? new Date(w.resetsAt).toLocaleString() : "unknown"} (${w.source})`);
  lines.push(`overhead/turn : ${r.overhead ? `${formatOverhead(r.overhead.tokens)} (${r.overhead.source})` : "not measured yet (measured on the first live turn)"}`);
  if (r.tierWarning) lines.push(r.transport === "local" ? "hint          : one model serves every tier; unset GUILDHOUSE_LOCAL_MODEL and serve more models to route between them" : "hint          : pin COVENANT_HQ_TIER_LIGHT / _STANDARD to a smaller model from the list above, if your plan offers one");
  return lines.join("\n");
}

/** Signed overhead → "~0 tok (measured −4, within estimate error)" or "18000 tok". */
export function formatOverhead(tokens: number): string {
  return overheadWithinError(tokens, 0) ? `~0 tok (measured ${tokens}, within the chars/4 estimate's error)` : `${tokens} tok`;
}

export type G2StopReason = "done" | "budget_cap" | "usage_limit" | "window_cap" | "guard_blocked" | "blocked" | "timeout";

export interface G2Report {
  transport: string;
  companySlug: string;
  stoppedBy: G2StopReason;
  stopDetail: string | null;
  tasks: { total: number; done: number; other: Array<{ title: string; state: string; reason: string | null }> };
  perTask: Array<{ title: string; tier: string | null; model: string; effort: string | null; tokensIn: number; tokensOut: number; tokensCached: number; tokensReasoning: number | null; truncation: string | null }>;
  tokensByTier: Array<{ tier: string; runs: number; tokens: number; tokensOut: number; tokensReasoning: number }>;
  tierModels: Record<ModelTier, string | null> | null;
  tierWarning: string | null;
  /** Output levers of this run, and the plan per tier at its end (a refused effort shows here). */
  output: {
    effortMode: EffortMode;
    answerBudget: AnswerBudgetMode;
    plan: OutputPlan | null;
    effortSupported: boolean;
    /** False when the route refused `max_output_tokens`, so the budget was prompt-level only. */
    maxOutputAccepted: boolean;
    tokensOut: number;
    tokensReasoning: number;
    truncation: { continued: number; flagged: number; tokens: number };
  };
  budget: { budgetTokens: number; usedTokens: number };
  window: { reported: boolean; source: string | null; before: number | null; after: number | null; usedPct: number | null; capPct: number; resetsAt: string | null };
  /** Signed measured per-turn overhead of this transport (null = not measured). */
  overhead: { measuredPerTurn: number | null; source: string | null };
  /** Separate comparison with a MEASURED other transport (codex); never part of "saved". */
  transportComparison: { against: string; perTurn: number; source: string; extraTokens: number; runs: number } | null;
  baseline: {
    baselineTokens: number;
    actualTokens: number;
    savedTokens: number;
    savedPct: number;
    baselineInvalid: boolean;
    routingSaved: number;
    compactionSaved: number;
    batchingSaved: number;
    /** True when all tiers ran on one model: routing then saves nothing. */
    routingInactive: boolean;
    cachedTokens: number;
    cacheHitPct: number | null;
  };
}

export interface G2Options {
  /** Hard stop when the run has used this many points of a reported 5h window. */
  capPct?: number;
  /** Hard stop: total tokens (in + out) this run may use. Default 60 000. */
  budgetTokens?: number;
  timeoutMs?: number;
  slug?: string;
  /** Fake only: measure the transport's per-turn overhead with a minimal probe turn first. */
  probeOverhead?: boolean;
  /**
   * A codex app-server per-turn overhead measured elsewhere (e.g. the M2b live run), recorded as source
   * `manual` so chatgpt-direct runs show a separate comparison. Never added to the baseline.
   */
  codexOverhead?: number;
  /** `tier`: reasoning effort per tier where tiers share a model. `off`: no effort at all, pins included. */
  effort?: EffortMode;
  /** `on`: per-tier answer budget. `off`: none. */
  answerBudget?: AnswerBudgetMode;
  log?: (line: string) => void;
}

const PROBE_PROMPT = "Reply with OK.";

/**
 * G2: one Lumen Ads goal end-to-end on the live transport. Approve the Lumen org as the owner, then run until
 * every task is terminal or a hard stop fires:
 *   budget_cap    – this run's tokens reached --budget-tokens, or the next task's estimate would pass it;
 *   usage_limit   – the plan reported a usage limit (no reset time is inferred);
 *   window_cap    – a 5h reading (reported, or undocumented header) shows ≥ capPct points used by this run;
 *   guard_blocked – the limit guard blocks every remaining task (exits at once instead of waiting).
 */
export async function runG2(rt: Runtime, opts: G2Options = {}): Promise<G2Report> {
  if (rt.transport === "local") throw new Error("live:g2 measures savings on a ChatGPT plan; it does not apply to the local transport");
  const capPct = opts.capPct ?? 30;
  const budgetTokens = opts.budgetTokens ?? 60_000;
  const log = opts.log ?? (() => {});
  const effortMode = opts.effort ?? effortModeFromEnv(rt.env);
  const answerBudget = opts.answerBudget ?? answerBudgetModeFromEnv(rt.env);
  const status = (await rt.live.setEnabled(true, { effort: effortMode, answerBudget })) as { active?: boolean; tierModels?: Record<ModelTier, string | null>; tierWarning?: string | null; effortSupported?: boolean };
  if (!status.active) throw new Error("live mode did not switch on");
  const adapter = rt.getLive()!;
  const tierModels = status.tierModels ?? null;
  const tierWarning = status.tierWarning ?? null;
  log(`transport ${rt.transport} · tiers light=${tierModels?.light ?? "default"} standard=${tierModels?.standard ?? "default"} strong=${tierModels?.strong ?? "default"}`);
  if (tierWarning) log(`WARNING: ${tierWarning}`);
  const effortSupported = status.effortSupported ?? false;
  log(`output levers: effort=${effortMode} answer-budget=${answerBudget}`);
  for (const t of ["light", "standard", "strong"] as const) if (rt.orchestrator.outputPlan) log(`  ${t}: ${describeTierOutput(rt.orchestrator.outputPlan[t], effortSupported)}`);

  if (opts.codexOverhead !== undefined && rt.transport === "chatgpt-direct") {
    rt.store.setTransportOverhead("codex-app-server", opts.codexOverhead, "manual");
    log(`codex comparison: ${opts.codexOverhead} tok per turn (manual, from --codex-overhead)`);
  }
  if (opts.probeOverhead) {
    const r = await adapter.run({ runId: "probe", companyId: "probe", taskId: "probe", employeeId: null, runIndex: 0, title: "probe", spec: PROBE_PROMPT, persona: null, tier: "light", cwd: rt.dataDir, prompt: { prefix: "", body: PROBE_PROMPT, text: PROBE_PROMPT, prefixHash: "probe" }, model: tierModels?.light ?? null }, () => {});
    const tokens = measureOverhead(r.usage.tokensIn, PROBE_PROMPT.length);
    rt.store.setTransportOverhead(adapter.id, tokens, "probe");
    log(`overhead probe: ${tokens} tok per turn (${r.usage.tokensIn} input for a ${PROBE_PROMPT.length}-char prompt)`);
  }

  let first5h = (await adapter.refreshLimits()).find((w) => w.window === "5h") ?? null;
  log(first5h ? `5h window before: ${first5h.usedPct}% (${first5h.source}, resets ${first5h.resetsAt ?? "?"})` : `5h window: ${NOT_REPORTED}; running on the token budget (${budgetTokens} tok)`);

  let slug = opts.slug ?? `${LUMEN_COMPANY.slug}-g2`;
  for (let n = 2; rt.store.getCompanyBySlug(slug); n++) slug = `${opts.slug ?? `${LUMEN_COMPANY.slug}-g2`}-${n}`;
  if (slug !== (opts.slug ?? `${LUMEN_COMPANY.slug}-g2`)) log(`slug taken; using ${slug}`);
  const company = rt.store.createCompany({ ...LUMEN_COMPANY, slug, name: `${LUMEN_COMPANY.name} (G2)`, limitPolicy: { ...LUMEN_COMPANY.limitPolicy, windowShare: 1 } });
  ensureWorkspace(rt.dataDir, slug);
  const repo: CompanyRepo = rt.store.forCompany(company.id);
  const goal = repo.createGoal({ ...LUMEN_GOAL });
  const { taskIds } = approveOrgPlan(repo, proposeOrg(repo, goal.id).id, { type: "human", id: "owner" });
  log(`org approved: ${taskIds.length} tasks`);

  let current5h: number | null = first5h?.usedPct ?? null;
  let stoppedBy: G2StopReason | null = null;
  let stopDetail: string | null = null;
  const stop = (why: G2StopReason, detail: string) => {
    if (stoppedBy) return;
    stoppedBy = why;
    stopDetail = detail;
    log(detail);
  };
  const perTask: G2Report["perTask"] = [];
  const titles = new Map(repo.listTasks().map((t) => [t.id, t.title]));
  const unsub = rt.store.subscribe((e) => {
    if (e.type === "effort.rejected") log(`effort rejected: ${String(e.data.model)} refused "${String(e.data.effort)}"; that tier now uses the model default (recorded, not retried)`);
    if (e.type === "run.truncated" && e.companyId === company.id) log(`answer cut off (${String(e.data.reason)}): ${e.data.handling === "continued" ? "finished by one continuation" : `flagged for review: ${String(e.data.why)}`}`);
    if (e.type === "run.finished" && e.companyId === company.id && (e.data.outcome === "success" || e.data.outcome === "truncated")) {
      const d = e.data as { taskId: string; tier: string | null; model: string; effort: string | null; tokensIn: number; tokensOut: number; tokensCached: number; tokensReasoning: number | null; truncation: string | null };
      const line = { title: titles.get(d.taskId) ?? d.taskId, tier: d.tier, model: d.model, effort: d.effort, tokensIn: d.tokensIn, tokensOut: d.tokensOut, tokensCached: d.tokensCached, tokensReasoning: d.tokensReasoning, truncation: d.truncation };
      perTask.push(line);
      log(`task ${line.truncation === "flagged" ? "cut off" : "done"}: ${line.title} · ${line.tier ?? "?"} · ${line.model} · in ${line.tokensIn} / out ${line.tokensOut} / cached ${line.tokensCached} / reasoning ${line.tokensReasoning ?? "n/a"} · effort ${line.effort ?? "default"}${line.truncation ? ` · ${line.truncation}` : ""}`);
    }
    if (e.type !== "limit.snapshot") return;
    const w = (e.data.windows as Array<{ window: string; usedPct: number; source: string; resetsAt: string | null }> | undefined)?.find((x) => x.window === "5h");
    if (!w) return;
    if (!first5h) {
      // First reading arrives with the first response (headers): it already includes that turn.
      first5h = { window: "5h", usedPct: w.usedPct, resetsAt: w.resetsAt, source: w.source as LimitWindowSnapshot["source"] };
      log(`5h window first reported: ${w.usedPct}% (${w.source}); window cap active from here`);
    }
    current5h = w.usedPct;
    if (current5h - first5h.usedPct >= capPct) {
      stop("window_cap", `hard stop: 5h window at ${current5h}% (used ${current5h - first5h.usedPct} ≥ ${capPct} points)`);
      for (const t of repo.listTasks({ state: "running" })) rt.orchestrator.cancelTask(repo, t.id);
    }
  });

  const used = () => repo.usageSum({}).total;
  const deadline = Date.now() + (opts.timeoutMs ?? 4 * 3600_000);
  try {
    while (!stoppedBy) {
      const tasks = repo.listTasks();
      const states = tasks.map((t) => t.state);
      if (states.every((s) => ["done", "failed", "cancelled"].includes(s))) stoppedBy = "done";
      else if (rt.orchestrator.usageLimitPause) stop("usage_limit", `hard stop: ChatGPT plan usage limit reached; no reset time inferred. Check ${CHATGPT_USAGE_URL}`);
      else if (used() >= budgetTokens) stop("budget_cap", `hard stop: token budget reached (${used()} ≥ ${budgetTokens})`);
      else if (states.every((s) => ["done", "failed", "cancelled", "blocked"].includes(s))) stoppedBy = "blocked";
      else if (Date.now() > deadline) stoppedBy = "timeout";
      if (stoppedBy) break;
      const queued = tasks.filter((t) => t.state === "queued");
      const inFlight = tasks.some((t) => ["claimed", "running"].includes(t.state));
      if (!inFlight && queued.length) {
        const guard = rt.orchestrator.guardFor(rt.store.getCompany(company.id)!);
        if (queued.every((t) => !guard.allowed.includes(t.priority))) {
          stop("guard_blocked", `blocked by limit guard: ${guard.reason}`);
          break;
        }
        // Budget pre-check: the next task's estimate (plus measured per-turn overhead) must still fit.
        const next = queued.find((t) => guard.allowed.includes(t.priority))!;
        const estimate = rt.orchestrator.estimateFor(repo, next) + rt.orchestrator.overheadFor(adapter.id);
        if (used() + estimate > budgetTokens) {
          stop("budget_cap", `hard stop: next task "${next.title}" (~${estimate} tok est.) would pass the token budget (${used()} used of ${budgetTokens})`);
          break;
        }
      }
      const started = await rt.orchestrator.tick();
      await rt.orchestrator.drain();
      if (started === 0) await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    unsub();
    await rt.orchestrator.drain();
  }
  const after5h = (await adapter.refreshLimits()).find((w) => w.window === "5h") ?? (current5h !== null ? { usedPct: current5h, resetsAt: first5h?.resetsAt ?? null, source: first5h?.source ?? "reported" } : null);
  const s = repo.savingsSum();
  const tasks = repo.listTasks();
  const saved = Math.max(0, s.baselineTokens - s.actualTokens);
  const ov = rt.store.transportOverhead(adapter.id);
  const codexOv = rt.store.transportOverhead("codex-app-server");
  const before5h = first5h as LimitWindowSnapshot | null;
  return {
    transport: rt.transport,
    companySlug: slug,
    stoppedBy: stoppedBy ?? "done",
    stopDetail,
    tasks: { total: tasks.length, done: tasks.filter((t) => t.state === "done").length, other: tasks.filter((t) => t.state !== "done").map((t) => ({ title: t.title, state: t.state, reason: t.stateReason })) },
    perTask,
    tokensByTier: s.byTier,
    tierModels,
    tierWarning,
    output: {
      effortMode,
      answerBudget,
      plan: rt.orchestrator.outputPlan,
      effortSupported,
      maxOutputAccepted: (adapter as { maxOutputAccepted?: boolean }).maxOutputAccepted ?? true,
      tokensOut: s.byTier.reduce((n, t) => n + t.tokensOut, 0),
      tokensReasoning: s.byTier.reduce((n, t) => n + t.tokensReasoning, 0),
      truncation: s.truncation,
    },
    budget: { budgetTokens, usedTokens: used() },
    window: {
      reported: before5h !== null,
      source: before5h?.source ?? null,
      before: before5h?.usedPct ?? null,
      after: after5h?.usedPct ?? null,
      usedPct: before5h && after5h ? Math.round((after5h.usedPct - before5h.usedPct) * 10) / 10 : null,
      capPct,
      resetsAt: after5h?.resetsAt ?? null,
    },
    overhead: { measuredPerTurn: ov?.tokens ?? null, source: ov?.source ?? null },
    transportComparison:
      rt.transport === "chatgpt-direct" && codexOv && s.transportComparisonRuns > 0
        ? { against: "codex-app-server", perTurn: codexOv.tokens, source: codexOv.source, extraTokens: s.transportComparison, runs: s.transportComparisonRuns }
        : null,
    baseline: {
      baselineTokens: s.baselineTokens,
      actualTokens: s.actualTokens,
      savedTokens: saved,
      savedPct: s.baselineTokens ? Math.round((saved / s.baselineTokens) * 1000) / 10 : 0,
      baselineInvalid: s.baselineInvalid,
      routingSaved: s.routingSaved,
      compactionSaved: s.compactionSaved,
      batchingSaved: s.batchingSaved,
      routingInactive: tierWarning?.startsWith("tier routing inactive") ?? false,
      cachedTokens: s.tokensCached,
      cacheHitPct: s.tokensIn > 0 ? Math.round((s.tokensCached / s.tokensIn) * 1000) / 10 : null,
    },
  };
}

/**
 * Measured A/B line against another G2 run's report (`<data dir>/g2-report.json`). Separate from "saved". Returns
 * why not, when the two runs are not on the same transport.
 */
export function compareG2(r: Pick<G2Report, "transport" | "tasks" | "output">, other: Pick<G2Report, "transport" | "tasks" | "output">): string {
  const label = `effort=${other.output.effortMode} answer-budget=${other.output.answerBudget}`;
  if (r.transport !== other.transport) return `vs ${label}: not comparable (${other.transport} there, ${r.transport} here)`;
  const side = (x: typeof r, l: string) => ({ tasksDone: x.tasks.done, tasksTotal: x.tasks.total, tokensOut: x.output.tokensOut, tokensReasoning: x.output.tokensReasoning, label: l });
  return compareOutputSide(side(r, "this run"), side(other, label));
}

/** A saved report, checked before any turn is spent on the run that compares with it. */
export function parseG2Report(text: string, path: string): Pick<G2Report, "transport" | "tasks" | "output"> {
  let r: Partial<G2Report>;
  try {
    r = JSON.parse(text) as Partial<G2Report>;
  } catch {
    throw new Error(`${path} is not a G2 report (not JSON).`);
  }
  if (typeof r.transport !== "string" || typeof r.tasks?.done !== "number" || typeof r.output?.tokensOut !== "number") throw new Error(`${path} is not an M2d G2 report (no output section). Compare against a report from this version.`);
  return r as Pick<G2Report, "transport" | "tasks" | "output">;
}

export function formatG2(r: G2Report, opts: { comparison?: string } = {}): string {
  const tiers = r.tokensByTier.map((t) => `  ${t.tier.padEnd(9)} ${String(t.runs).padStart(3)} runs  ${String(t.tokens).padStart(8)} tok`).join("\n");
  const w = r.window;
  const pct = (n: number) => (r.baseline.baselineTokens ? `${((n / r.baseline.baselineTokens) * 100).toFixed(1)}%` : "n/a");
  const row = (label: string, n: number, note = "") => `  ${label.padEnd(26)}${String(n).padStart(9)}   ${pct(n).padStart(6)}${note}`;
  const tc = r.transportComparison;
  const o = r.output;
  const cut = o.truncation;
  const outputRows = r.tokensByTier.map((t) => `  ${t.tier.padEnd(9)} out ${String(t.tokensOut).padStart(7)} = answer ${String(t.tokensOut - t.tokensReasoning).padStart(7)} + reasoning ${String(t.tokensReasoning).padStart(7)}`).join("\n");
  return [
    `G2 report — ${r.companySlug} on ${r.transport}  (stopped: ${r.stoppedBy})`,
    ...(r.stopDetail ? [`stop reason     : ${r.stopDetail}`] : []),
    `tasks done      : ${r.tasks.done}/${r.tasks.total}`,
    ...r.tasks.other.map((t) => `  not done: ${t.title} — ${t.state}${t.reason ? ` (${t.reason})` : ""}`),
    `tokens per tier :\n${tiers || "  (no runs)"}`,
    `tier models     : light=${r.tierModels?.light ?? "default"} standard=${r.tierModels?.standard ?? "default"} strong=${r.tierModels?.strong ?? "default"}${r.tierWarning ? `  (WARNING: ${r.tierWarning})` : ""}`,
    `output levers   : effort=${o.effortMode} answer-budget=${o.answerBudget}${o.answerBudget === "on" && !o.maxOutputAccepted ? " (route refused max_output_tokens: prompt-level only)" : ""}`,
    ...(o.plan ? (["light", "standard", "strong"] as const).map((t) => `  ${t.padEnd(9)} ${describeTierOutput(o.plan![t], o.effortSupported)}`) : []),
    `output per tier :\n${outputRows || "  (no runs)"}`,
    `  total     out ${o.tokensOut} (reasoning ${o.tokensReasoning})`,
    `cut-off answers : ${cut.continued + cut.flagged === 0 ? "none" : `${cut.continued} continued, ${cut.flagged} flagged for review · ${cut.tokens} tok, left out of baseline, actual and saved`}`,
    `token budget    : ${r.budget.usedTokens} / ${r.budget.budgetTokens} tok`,
    w.reported && w.usedPct !== null
      ? `5h window       : ${w.before}% → ${w.after}%  = ${w.usedPct} points used (cap ${w.capPct}, ${w.source}) ${w.usedPct <= w.capPct ? "WITHIN" : "OVER"} target`
      : `5h window       : ${NOT_REPORTED}`,
    `overhead / turn : ${r.overhead.measuredPerTurn === null ? "not measured" : `${formatOverhead(r.overhead.measuredPerTurn)} (${r.overhead.source})`} on ${r.transport}`,
    "",
    `baseline = same transport, every task on the strong tier, full history, one turn per task`,
    `                            tokens   of baseline`,
    row("baseline", r.baseline.baselineTokens),
    row("actual (reported)", r.baseline.actualTokens),
    row("saved", r.baseline.savedTokens),
    r.baseline.routingInactive
      ? `  routing                         —        —   all tiers on one model: nothing routed`
      : `  routing                         —        —   not measurable in tokens (a lighter model's plan cost is not reported)`,
    row("  compaction (est.)", r.baseline.compactionSaved),
    row("  batching (est.)", r.baseline.batchingSaved),
    `  effort / answer budget          —        —   not in "saved": the baseline uses this run's own output (compare two runs with --compare)`,
    `  cache                     ${String(r.baseline.cachedTokens).padStart(9)} cached input tok (${r.baseline.cacheHitPct ?? "n/a"}% of input; not counted as saved; caching starts at 1024-token prompts)`,
    ...(r.baseline.baselineInvalid ? ["BASELINE INVALID: the estimated baseline is below the measured actual; savings figures are not trustworthy."] : []),
    ...(r.transport === "chatgpt-direct"
      ? [
          "",
          tc
            ? `vs ${tc.against}   : its ${tc.perTurn} tok/turn overhead (${tc.source}) would have added ${tc.extraTokens} tok over ${tc.runs} turns — a separate comparison, not in "saved"`
            : `vs codex app-server: no measured codex overhead in this data dir (pass --codex-overhead=<tok/turn> from a measured run to compare)`,
        ]
      : []),
    ...(opts.comparison ? ["", opts.comparison] : []),
  ].join("\n");
}

export interface FakeLiveOptions {
  /** chatgpt-direct fake: send undocumented usage headers (default off, like the documented route). */
  usageHeaders?: boolean;
  startPct?: number;
  pctStep?: number;
  /** codex fake: extra child env (FAKE_CODEX_*). */
  codexEnv?: Record<string, string>;
  turnTimeoutMs?: number;
  /** chatgpt-direct fake: reasoning efforts the fake model rejects. */
  rejectEfforts?: string[];
  /** chatgpt-direct fake: catalog override (e.g. one model, like the live M2c account). */
  models?: Array<{ slug: string; display_name?: string; visibility?: string }>;
  /** chatgpt-direct fake: any other fake behaviour. */
  openai?: Partial<FakeOpenAIOptions>;
  /** Runtime env (default empty). */
  env?: Record<string, string | undefined>;
}

/**
 * A runtime on the in-process fakes (no account, no network): chatgpt-direct signs in through the fake issuer
 * (full PKCE flow), codex spawns the scripted fake app-server with an 18k per-turn overhead.
 */
export async function createFakeLiveRuntime(transport: "chatgpt-direct" | "codex" | "local", dataDir: string, dbFile: string, o: FakeLiveOptions = {}): Promise<Runtime & { fake?: FakeOpenAI; fakeLog?: string[] }> {
  const { createRuntime } = await import("./runtime.js");
  if (transport === "local") {
    const { fakeLocalServer } = await import("@covenant-hq/adapters");
    return createRuntime({ dataDir, dbFile, env: { GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", ...o.env }, transport, log: () => {}, local: { fetch: fakeLocalServer().fetch } });
  }
  if (transport === "codex") {
    const { fakeAppServerSpawn } = await import("@covenant-hq/adapters");
    return createRuntime({ dataDir, dbFile, env: o.env ?? {}, transport, log: () => {}, codex: { spawn: fakeAppServerSpawn(), turnTimeoutMs: o.turnTimeoutMs ?? 10_000, childEnv: { FAKE_CODEX_OVERHEAD: "18000", ...o.codexEnv } } });
  }
  const { createFakeOpenAI, signInWithFake } = await import("@covenant-hq/adapters");
  const fake = await createFakeOpenAI({ usageHeaders: o.usageHeaders, startPct: o.startPct, pctStep: o.pctStep, ...(o.models ? { models: o.models } : {}), ...(o.rejectEfforts ? { rejectEfforts: o.rejectEfforts } : {}), ...o.openai });
  const lines: string[] = [];
  const rt = createRuntime({ dataDir, dbFile, env: o.env ?? {}, transport, log: (l) => lines.push(l), chatgpt: { fetch: fake.fetch, issuer: fake.issuer, apiBase: fake.apiBase, turnTimeoutMs: o.turnTimeoutMs ?? 10_000 } });
  await signInWithFake(rt.auth, fake);
  return Object.assign(rt, { fake, fakeLog: lines });
}

export interface EffortProbeRow {
  effort: string;
  /** null = unknown: the turn failed for another reason (see `error`). */
  accepted: boolean | null;
  /** Turns that completed; the numbers below are averages over them. */
  runs: number;
  tokensIn: number | null;
  tokensOut: number | null;
  tokensReasoning: number | null;
  /** Completed turns with the expected answer. */
  correct: number;
  latencyMs: number | null;
  error: string | null;
}

export interface EffortProbeResult {
  model: string;
  task: EffortProbeTask;
  repeat: number;
  rows: EffortProbeRow[];
}

const mean = (xs: number[]): number | null => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

/**
 * Effort probe (chatgpt-direct): `repeat` turns per reasoning effort on one model. `reasoning` (default) asks a
 * small question that needs real work, with a checkable answer, so the tokens show what effort does; `ack` only
 * proves the effort is accepted. Nothing is stored in the database. Each turn is a real request on the plan; a
 * usage limit stops the probe.
 */
export async function probeEfforts(rt: Runtime, opts: { model?: string | null; efforts?: string[]; task?: EffortProbeTask; repeat?: number; log?: (l: string) => void } = {}): Promise<EffortProbeResult> {
  if (rt.transport !== "chatgpt-direct") throw new Error("The effort probe is for chatgpt-direct (COVENANT_HQ_TRANSPORT=chatgpt-direct).");
  const a = rt.getLive();
  if (!a) throw new Error("Live mode is disabled: set GUILDHOUSE_ALLOW_LIVE=1 (or use --fake).");
  const account = await a.accountStatus();
  if (!account.signedIn) throw new Error(account.error ?? "Not signed in with ChatGPT. Open Settings → Continue with ChatGPT.");
  const catalog = await (a as { modelCatalog(): Promise<Array<{ id: string; isDefault?: boolean }>> }).modelCatalog();
  const model = opts.model ?? catalog.find((m) => m.isDefault)?.id ?? catalog[0]?.id;
  if (!model) throw new Error("This account lists no models.");
  const task = opts.task ?? "reasoning";
  const repeat = Math.max(1, opts.repeat ?? 1);
  const prompt = EFFORT_PROBE_TASKS[task].prompt;
  const rows: EffortProbeRow[] = [];
  let stop = false;
  for (const effort of opts.efforts ?? ["low", "medium", "high"]) {
    if (stop) break;
    const turns: Array<{ tokensIn: number; tokensOut: number; tokensReasoning: number | null; latencyMs: number; correct: boolean }> = [];
    let accepted: boolean | null = null;
    let error: string | null = null;
    for (let i = 0; i < repeat; i++) {
      const started = performance.now();
      try {
        const r = await a.run({ runId: `probe-${effort}-${i}`, companyId: "probe", taskId: "probe", employeeId: null, runIndex: 0, title: "probe", spec: prompt, persona: null, tier: "light", cwd: rt.dataDir, prompt: { prefix: "Answer briefly.", body: prompt, text: `Answer briefly.\n\n${prompt}`, prefixHash: "probe" }, model, effort }, () => {});
        accepted = true;
        turns.push({ tokensIn: r.usage.tokensIn, tokensOut: r.usage.tokensOut, tokensReasoning: r.usage.tokensReasoning ?? null, latencyMs: performance.now() - started, correct: probeAnswerCorrect(task, r.output) });
      } catch (err) {
        error = (err as Error).message.slice(0, 200);
        if (err instanceof AdapterError && err.code === "effort_rejected") accepted = false;
        if (err instanceof AdapterError && err.kind === "limit_reached") stop = true;
        break;
      }
    }
    const reasoning = turns.flatMap((t) => (t.tokensReasoning === null ? [] : [t.tokensReasoning]));
    rows.push({ effort, accepted, runs: turns.length, tokensIn: mean(turns.map((t) => t.tokensIn)), tokensOut: mean(turns.map((t) => t.tokensOut)), tokensReasoning: mean(reasoning), correct: turns.filter((t) => t.correct).length, latencyMs: mean(turns.map((t) => t.latencyMs)), error });
    opts.log?.(`effort ${effort}: ${accepted === true ? "accepted" : accepted === false ? `rejected — ${error}` : `failed — ${error}`}`);
  }
  return { model, task, repeat, rows };
}

export function formatEffortProbe(p: EffortProbeResult): string {
  const n = (v: number | null) => (v === null ? "—" : String(v)).padStart(9);
  const accepted = (r: EffortProbeRow) => (r.accepted === true ? "yes" : r.accepted === false ? "no" : "error");
  const correct = (r: EffortProbeRow) => (r.runs === 0 ? "—" : p.repeat === 1 ? (r.correct === 1 ? "yes" : "no") : `${r.correct}/${r.runs}`);
  return [
    `model: ${p.model} · task: ${p.task}${p.task === "ack" ? " (proves acceptance only, not effect)" : ""}${p.repeat > 1 ? ` · average of ${p.repeat} turns` : ""}`,
    `effort      accepted        in       out  reasoning  correct  latency ms`,
    ...p.rows.map((r) => `${r.effort.padEnd(10)}  ${accepted(r).padEnd(8)}${n(r.tokensIn)} ${n(r.tokensOut)} ${n(r.tokensReasoning).padStart(10)}  ${correct(r).padEnd(7)}${n(r.latencyMs).padStart(12)}${r.error ? `  (${r.error})` : ""}`),
  ].join("\n");
}
