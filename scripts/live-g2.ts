// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm live:g2` (gate G2, run by the owner): ONE Lumen Ads goal end-to-end on the live transport with hard
// stops, then print tasks done, a line per finished task, tokens per tier, budget and window use, and the
// honest savings split. Requires GUILDHOUSE_ALLOW_LIVE=1 (use a fresh COVENANT_HQ_DATA_DIR).
//   --fake                 in-process fakes (no account; measures overhead with a probe turn)
//   --transport=<t>        chatgpt-direct (default) | codex
//   --budget-tokens=<n>    token budget for this run (default 60000)
//   --cap=<pct>            5h-window points for the hard stop when a 5h reading exists (default 30)
//   --slug=<slug>          company slug (default lumen-ads-g2; auto-suffixed if taken)
//   --codex-overhead=<n>   a codex per-turn overhead measured elsewhere, shown as a separate comparison
//   --effort=tier|off      reasoning effort per tier where tiers share a model (default: COVENANT_HQ_EFFORT, off)
//   --answer-budget=on|off per-tier answer budget (default: COVENANT_HQ_ANSWER_BUDGET, on)
//   --compare=<file>       a g2-report.json from another run: adds a measured output line, separate from "saved"
//   --fake-one-model       fake only: the catalog lists one model, like the live account
// The report is also written to <data dir>/g2-report.json.
// Fake knobs: FAKE_USAGE_HEADERS=1 (chatgpt-direct sends x-codex-* headers), FAKE_START_PCT, FAKE_PCT_STEP.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareG2, createFakeLiveRuntime, createRuntime, formatG2, parseG2Report, resolveDataDir, runG2, transportFromEnv } from "@covenant-hq/server";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const fake = process.argv.includes("--fake");
const transport = transportFromEnv({ COVENANT_HQ_TRANSPORT: arg("transport") ?? process.env.COVENANT_HQ_TRANSPORT });
if (!fake && process.env.GUILDHOUSE_ALLOW_LIVE !== "1") {
  console.error(`live:g2 runs real turns on your ChatGPT plan (${transport}). Re-run with GUILDHOUSE_ALLOW_LIVE=1, or use --fake.`);
  process.exit(2);
}
const choice = <T extends string>(name: string, allowed: readonly T[]): T | undefined => {
  const v = arg(name);
  if (v === undefined || (allowed as readonly string[]).includes(v)) return v as T | undefined;
  console.error(`--${name}=${v} is not valid. Use ${allowed.join(" or ")}.`);
  process.exit(2);
};
const effort = choice("effort", ["tier", "off"] as const);
const answerBudget = choice("answer-budget", ["on", "off"] as const);
// Read before the run: a bad path must not surface after the plan has been spent.
const compareFile = arg("compare");
let other: ReturnType<typeof parseG2Report> | null = null;
if (compareFile) {
  try {
    other = parseG2Report(readFileSync(compareFile, "utf8"), compareFile);
  } catch (err) {
    console.error(`--compare: ${(err as Error).message}`);
    process.exit(2);
  }
}
const num = (v: string | undefined, d: number) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : d);
let rt;
if (fake) {
  const dataDir = resolve(".data", `g2-fake-${transport}`);
  rmSync(dataDir, { recursive: true, force: true }); // scratch dir owned by this script
  const start = process.env.FAKE_START_PCT;
  rt = await createFakeLiveRuntime(transport, dataDir, join(dataDir, "covenant-hq.sqlite"), {
    usageHeaders: process.env.FAKE_USAGE_HEADERS === "1",
    startPct: start ? Number(start) : undefined,
    pctStep: process.env.FAKE_PCT_STEP ? Number(process.env.FAKE_PCT_STEP) : undefined,
    codexEnv: { FAKE_CODEX_PCT_STEP: process.env.FAKE_PCT_STEP ?? "3", ...(start ? { FAKE_CODEX_START_PCT: start } : {}) },
    ...(process.argv.includes("--fake-one-model") ? { models: [{ slug: "gpt-fake-6", display_name: "GPT Fake 6", visibility: "list" }] } : {}),
  });
} else {
  const dataDir = resolveDataDir();
  rt = createRuntime({ dataDir, dbFile: join(dataDir, "covenant-hq.sqlite"), transport });
}
try {
  const report = await runG2(rt, { capPct: num(arg("cap"), 30), budgetTokens: num(arg("budget-tokens"), 60_000), slug: arg("slug"), probeOverhead: fake, codexOverhead: arg("codex-overhead") !== undefined ? num(arg("codex-overhead"), 0) : undefined, effort, answerBudget, log: (l) => console.log(`[g2] ${l}`) });
  console.log(`\n${formatG2(report, other ? { comparison: compareG2(report, other) } : {})}`);
  console.log(`\nreport JSON: ${JSON.stringify(report)}`);
  const reportFile = join(rt.dataDir, "g2-report.json");
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(`report file: ${reportFile}`);
  process.exitCode = report.stoppedBy === "done" && (report.window.usedPct === null || report.window.usedPct <= report.window.capPct) ? 0 : 1;
} catch (err) {
  console.error(`live:g2 failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await rt.close();
}
