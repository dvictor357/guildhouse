// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { LiveStatus, OutputPlan, Usage } from "../api.js";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const localReset = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }) : "unknown";
const SOURCE: Record<string, string> = { reported: "reported", estimated: "estimated", "header-undocumented": "undocumented header", limit_error: "limit error" };

export function UsagePanel({ usage, live, companyId, onForce, onResume }: { usage: Usage | null; live?: LiveStatus | null; companyId: string | null; onForce: (window: "5h" | "weekly", pct: number) => void; onResume?: () => void }) {
  if (!usage) return null;
  const co = usage.companies.find((c) => c.companyId === companyId);
  const onPlan = usage.adapter === "chatgpt-direct" || usage.adapter === "codex-app-server";
  const tierWarning = live?.active ? live.tierWarning : null;
  const local = usage.adapter === "local";
  return (
    <section aria-label="Usage" className="space-y-1 text-xs" data-testid="usage-panel">
      <header className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h2 className="guild-heading">Usage</h2>
        <p className="text-[11px] text-slate-400">
          {local ? "Local model" : usage.adapter === "mock" && live?.requireLive ? "Quests paused" : `${usage.adapter} (${usage.billing})`} · {usage.usageReported ? "reported" : "estimated"}
        </p>
      </header>
      {usage.usageLimitPause && (
        <div role="alert" className="rounded border border-red-700 bg-red-950 p-1 text-[11px]" data-testid="usage-limit-pause">
          <b>Usage limit reached.</b> Paused; no reset time is assumed. Review your plan or Covenant HQ’s app limit in{" "}
          <a className="underline" href={usage.usageUrl} target="_blank" rel="noreferrer noopener">
            ChatGPT settings → Usage
          </a>
          .{" "}
          {onResume && (
            <button type="button" className="rounded bg-slate-700 px-1.5" onClick={onResume} data-testid="usage-resume">
              Resume
            </button>
          )}
        </div>
      )}
      {usage.snapshots.map((s) => (
        <div key={s.window} data-testid={`usage-${s.window}`}>
          <div className="flex justify-between">
            <span>{s.window} window</span>
            <span>
              <b data-testid={`usage-${s.window}-pct`}>{s.usedPct}%</b> · resets {localReset(s.resetsAt)}
              {s.source === "header-undocumented" && <span className="text-slate-500"> ({SOURCE[s.source]})</span>}
            </span>
          </div>
          <div className="h-1.5 rounded bg-slate-800">
            <div className={`h-1.5 rounded ${s.usedPct >= 95 ? "bg-red-500" : s.usedPct >= 80 ? "bg-amber-400" : "bg-emerald-500"}`} style={{ width: `${Math.min(100, s.usedPct)}%` }} />
          </div>
        </div>
      ))}
      {usage.adapter === "chatgpt-direct" && usage.snapshots.length === 0 && <div className="text-slate-400" data-testid="usage-not-reported">5h window: not reported (see ChatGPT settings → Usage)</div>}
      {onPlan && (
        <div className="text-[11px] text-slate-400" data-testid="usage-manage">
          <a className="text-sky-300 underline" href={usage.usageUrl} target="_blank" rel="noreferrer noopener">
            Manage usage
          </a>{" "}
          · the 5h limit is shared with your other ChatGPT apps. Tip: set an app limit for Covenant HQ in ChatGPT settings.
        </div>
      )}
      {usage.outputPlan ? (
        <TierPlan plan={usage.outputPlan} effortSupported={usage.effortSupported} tierWarning={tierWarning} />
      ) : tierWarning && <p className="wrap-anywhere text-[11px] text-amber-300" data-testid="usage-tier-warning">{tierWarning}</p>}
      {onPlan && <div className="text-[11px] text-slate-500">overhead per turn: {usage.overheadTokens ? `${usage.overheadTokens} tok (measured)` : "not measured yet"}</div>}
      {co && (
        <div className="text-[11px]">
          <div>
            {co.name}: today <b data-testid="usage-company-today">{co.today.total}</b> tok · week {co.week.total} tok · share {Math.round(co.windowShare * 100)}%
          </div>
          <div className={co.guard.level === "ok" ? "text-slate-400" : co.guard.level === "warn" ? "text-amber-300" : "text-red-400"} data-testid="usage-guard">
            guard: {co.guard.level} — {co.guard.reason}
          </div>
          <div className="text-slate-500">cost: n/a (subscription; $ only for API adapters)</div>
        </div>
      )}
      {co && co.savings.byTier.length > 0 && <Savings s={co.savings} reported={usage.usageReported} />}
      {usage.snapshots.length > 0 && <div className="text-[10px] text-slate-500">Times in {tz}</div>}
      {usage.adapter === "mock" && live && !live.requireLive && (
        <details className="text-[11px]">
          <summary className="cursor-pointer text-slate-400">Mock controls</summary>
          <div className="mt-1 flex flex-wrap gap-1">
            {[0, 80, 96].map((p) => (
              <button key={p} type="button" className="rounded bg-slate-700 px-1.5" onClick={() => onForce("5h", p)} data-testid={`force-5h-${p}`}>
                5h → {p}%
              </button>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

function ModelName({ model }: { model: string | null }) {
  const file = model && /^(\/|[A-Za-z]:[/\\])/.test(model) ? model.split(/[/\\]/).pop() : null;
  const name = file || model || "Transport default";
  return <span className="wrap-anywhere text-slate-200" title={model ?? undefined}>{name}</span>;
}

/** Resolved model, effort and answer budget per tier. */
function TierPlan({ plan, effortSupported, tierWarning }: { plan: OutputPlan; effortSupported: boolean; tierWarning: string | null | undefined }) {
  const sharedModel = plan.light.model === plan.standard.model && plan.standard.model === plan.strong.model;
  return (
    <div className="rounded-lg border border-slate-700 bg-slate-950 p-2 text-[11px]" data-testid="usage-tier-plan">
      {sharedModel && (
        <div className="mb-2">
          <p className="mb-0.5 text-slate-400" data-testid={tierWarning ? "usage-tier-warning" : undefined}>Model for all tiers</p>
          <ModelName model={plan.light.model} />
        </div>
      )}
      {!sharedModel && tierWarning && (
        <p className="mb-2 text-slate-400" title={tierWarning} data-testid="usage-tier-warning">Some tiers share a model</p>
      )}
      <p className="mb-1 text-slate-400">Answer limits</p>
      <dl className="divide-y divide-slate-800">
        {(["light", "standard", "strong"] as const).map((tier) => {
          const t = plan[tier];
          const effort = t.effortRejected ? `Model default (${t.effortRejected} rejected)` : (t.effort ?? "Model default");
          return (
            <div key={tier} className="grid grid-cols-[1fr_auto] gap-x-2 py-1.5 first:pt-0 last:pb-0" data-testid={`usage-tier-${tier}`}>
              <dt className="font-medium capitalize text-slate-300">{tier}</dt>
              <dd className="text-right text-slate-300">{t.answerTokens === null ? "No answer cap" : `≤ ${t.answerTokens.toLocaleString()} tok`}</dd>
              {(!sharedModel || effortSupported) && (
                <dd className="col-span-2 min-w-0 text-slate-400">
                  {!sharedModel && <ModelName model={t.model} />}
                  {!sharedModel && effortSupported && " · "}
                  {effortSupported && effort}
                </dd>
              )}
            </div>
          );
        })}
      </dl>
    </div>
  );
}

/** Live (reported) runs never claim routing in tokens (see packages/router accountRun); mock numbers are synthetic. */
function Savings({ s, reported }: { s: Usage["companies"][number]["savings"]; reported: boolean }) {
  const saved = Math.max(0, s.baselineTokens - s.actualTokens);
  const pct = s.baselineTokens > 0 ? Math.round((saved / s.baselineTokens) * 100) : 0;
  const cache = s.tokensIn > 0 && s.tokensCached > 0 ? Math.round((s.tokensCached / s.tokensIn) * 100) : null;
  return (
    <div className="rounded border border-slate-800 p-1 text-[11px]" data-testid="usage-savings">
      {s.baselineInvalid ? (
        <div className="text-red-400" data-testid="usage-baseline-invalid">
          baseline invalid: the estimated baseline ({s.baselineTokens} tok) is below actual ({s.actualTokens} tok); savings not shown
        </div>
      ) : (
        <div>
          vs the same transport with every task on strong, full history, one turn per task: <b data-testid="usage-saved-pct">{pct}%</b> saved ({saved} of {s.baselineTokens} tok, est.)
        </div>
      )}
      <div className="text-slate-400">
        routing −{s.routingSaved}{reported ? " (not measurable in tokens)" : " (synthetic)"} · compaction −{s.compactionSaved} · batching −{s.batchingSaved}
        {cache !== null ? ` · cache hit ${cache}% (not counted as saved)` : " · cache: none (needs ≥ 1024-token prompts)"}
      </div>
      {s.transportComparisonRuns > 0 && (
        <div className="text-slate-500" data-testid="usage-transport-comparison">
          separately: codex app-server’s measured per-turn overhead would have added {s.transportComparison} tok over {s.transportComparisonRuns} turns (not in “saved”)
        </div>
      )}
      <div className="text-slate-400">
        tiers: {s.byTier.map((t) => `${t.tier} ${t.tokens} tok/${t.runs} runs`).join(" · ")}
      </div>
      {reported && (
        <div className="text-slate-400" data-testid="usage-output-split">
          output: {s.byTier.map((t) => `${t.tier} ${t.tokensOut} (reasoning ${t.tokensReasoning})`).join(" · ")}
        </div>
      )}
      {s.truncation.continued + s.truncation.flagged > 0 && (
        <div className="text-amber-300" data-testid="usage-truncation">
          cut off: {s.truncation.continued} continued, {s.truncation.flagged} flagged for review · {s.truncation.tokens} tok, left out of “saved”
        </div>
      )}
    </div>
  );
}
