// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm smoke:m2`: mock run of the Lumen Ads goal with M2 routing, compaction, batching and Score memory.
// Prints tokens per tier and saved-vs-baseline. Mock adapter only (no live calls, no network).
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CreateTaskSchema, LUMEN_COMPANY, LUMEN_GOAL } from "@covenant-hq/core";
import { scoreFor } from "@covenant-hq/score";
import { approveOrgPlan, createRuntime, ensureWorkspace, proposeOrg } from "@covenant-hq/server";

if (process.env.GUILDHOUSE_ALLOW_LIVE === "1" || process.env.COVENANT_HQ_ALLOW_LIVE === "1") throw new Error("smoke:m2 must run with the mock adapter only; unset GUILDHOUSE_ALLOW_LIVE (and the old COVENANT_HQ_ALLOW_LIVE)");

const dataDir = resolve(".data", "smoke-m2");
rmSync(dataDir, { recursive: true, force: true }); // scratch dir owned by this script
const rt = createRuntime({ dataDir, dbFile: join(dataDir, "covenant-hq.sqlite"), env: {} });
const { store, orchestrator } = rt;
const OWNER = { type: "human" as const, id: "owner" };

const company = store.createCompany(LUMEN_COMPANY);
ensureWorkspace(dataDir, company.slug);
const repo = store.forCompany(company.id);
const goal = repo.createGoal({ ...LUMEN_GOAL });
const { employeeIds } = approveOrgPlan(repo, proposeOrg(repo, goal.id).id, OWNER);
orchestrator.recordLimits();

// Owner memory: a brief (source), a verified claim, and an approved decision the employees retrieve.
const score = scoreFor(store, company.id);
const brief = score.addSource({ kind: "file", title: "kopi-senja-brief.md", uri: null, content: "Kopi Senja client brief.\nAudience: office workers in Denpasar aged 22-35.\nBudget split: Meta 60%, Google 40%.\nTone: warm, no exaggerated claims." }, OWNER).source;
const claim = score.addClaim({ text: "Meta gets 60% of the budget", sourceId: brief.id, quote: "Budget split: Meta 60%, Google 40%." }, OWNER);
const dec = score.proposeDecision({ title: "Meta and Google budget split", topic: "budget", selectedOption: "Meta 60% / Google 40%", alternatives: ["50/50"], rationale: "The audience is on Instagram during commutes", evidence: [{ recordId: claim.id, stance: "for" }], dissent: [{ by: "Astra", note: "Google search intent converts better" }], supersedesId: null }, OWNER).decision;
score.decideDecision(dec.id, "approve", null, OWNER);

await orchestrator.runUntilIdle();

// Four weeks of follow-up work (deterministic): reports, daily summaries, small light chores that batch.
const add = (key: string, title: string, spec: string, priority: "low" | "normal" | "high" = "normal") =>
  repo.createTask(CreateTaskSchema.parse({ goalId: goal.id, assigneeId: employeeIds[key] ?? null, title, spec, priority }));
for (let w = 1; w <= 4; w++) {
  add("dewi", `Weekly report week ${w}`, `Weekly report for week ${w} of the Kopi Senja campaign: leads, CPL vs the IDR 25k target, spend by channel, what changed and what is uncertain.`);
  add("nia", `Refresh Meta budget headlines week ${w}`, `Rewrite the five weakest Meta headlines from week ${w - 1 || 1} in the brand voice, bilingual ID/EN, with no exaggerated claims about the coffee.`);
  add("atlas", `Daily summary week ${w}`, "Daily summary of progress, blockers, and what needs the owner.", "low");
  add("rio", `Tag comments week ${w}`, "hot/warm/cold");
  add("rio", `Tag DMs week ${w}`, "hot/warm/cold");
  add("rio", `Tag mentions week ${w}`, "hot/warm/cold");
  await orchestrator.runUntilIdle();
}

const tasks = repo.listTasks();
const done = tasks.filter((t) => t.state === "done").length;
const s = repo.savingsSum();
const saved = s.baselineTokens - s.actualTokens;
const pct = (n: number) => `${((n / s.baselineTokens) * 100).toFixed(1)}%`;
const events = store.listEvents({ companyId: company.id, limit: 1000 });

console.log("\n== smoke:m2 — Lumen Ads on the mock adapter (all token numbers estimated) ==");
console.log(`tasks done ${done}/${tasks.length} · runs ${s.runs} · batched turns ${events.filter((e) => e.type === "run.batched").length} · summaries ${events.filter((e) => e.type === "summary.created").length} · Score items used in prompts ${events.filter((e) => e.type === "run.routed" && Number(e.data.contextChars) > 0).length} runs`);
console.log("\ntier      runs   tokens");
for (const t of s.byTier) console.log(`${t.tier.padEnd(9)} ${String(t.runs).padStart(4)} ${String(t.tokens).padStart(8)}`);
console.log("\n                          tokens    share of baseline");
console.log(`baseline (strong+history) ${String(s.baselineTokens).padStart(8)}    100.0%`);
console.log(`actual                    ${String(s.actualTokens).padStart(8)}    ${pct(s.actualTokens)}`);
console.log(`saved                     ${String(saved).padStart(8)}    ${pct(saved)}`);
console.log(`  routing (est.)          ${String(s.routingSaved).padStart(8)}    ${pct(s.routingSaved)}`);
console.log(`  compaction (est.)       ${String(s.compactionSaved).padStart(8)}    ${pct(s.compactionSaved)}`);
console.log(`  batching (est.)         ${String(s.batchingSaved).padStart(8)}    ${pct(s.batchingSaved)}`);
console.log(`per-turn overhead (mock)  ${String(orchestrator.overheadFor("mock")).padStart(8)}    (mock usage is estimated, so no overhead is measured)`);
console.log(`cache hit (simulated)     ${((s.tokensCached / Math.max(1, s.tokensIn)) * 100).toFixed(1)}% of input tokens (OpenAI rule: only prefixes ≥ 1024 tokens are cached)`);

await rt.close();
if (s.baselineInvalid) console.error("\nBASELINE INVALID: estimated baseline < measured actual");
if (done !== tasks.length || saved <= 0 || s.baselineInvalid) {
  console.error(`\nsmoke:m2 FAILED: ${done}/${tasks.length} done, saved ${saved}`);
  process.exit(1);
}
console.log(`\nsmoke:m2 OK: ${done} tasks done, ${pct(saved)} saved vs the strong-only baseline`);
