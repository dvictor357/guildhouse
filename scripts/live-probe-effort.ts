// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm live:probe-effort` (run by the owner): a few turns per reasoning effort on chatgpt-direct, printing per
// effort: accepted, tokens in / out / reasoning, whether the answer was correct, and latency. Nothing is written
// to the database. Requires a ChatGPT sign-in in COVENANT_HQ_DATA_DIR and GUILDHOUSE_ALLOW_LIVE=1.
//   --fake                 in-process fake (no account)
//   --task=reasoning|ack   reasoning (default): a small question that needs real work, with a checkable answer.
//                          ack: "Reply with exactly: OK", which proves acceptance only
//   --repeat=<n>           turns per effort, averaged (default 1, max 10)
//   --model=<id>           model to probe (default: the account's default model)
//   --efforts=a,b,c        efforts to try (default low,medium,high)
//   --transport=<t>        chatgpt-direct only; codex is refused
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeLiveRuntime, createRuntime, formatEffortProbe, probeEfforts, resolveDataDir, transportFromEnv } from "@covenant-hq/server";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const fake = process.argv.includes("--fake");
const usage = (message: string): never => {
  console.error(message);
  process.exit(2);
};
const transport = transportFromEnv({ COVENANT_HQ_TRANSPORT: arg("transport") ?? process.env.COVENANT_HQ_TRANSPORT });
if (transport !== "chatgpt-direct") usage(`live:probe-effort is for chatgpt-direct, not ${transport}: Codex's turns do not take a reasoning effort from Covenant HQ.`);
if (!fake && process.env.GUILDHOUSE_ALLOW_LIVE !== "1") usage("live:probe-effort sends a few short requests on your ChatGPT plan. Re-run with GUILDHOUSE_ALLOW_LIVE=1, or use --fake.");
const task = arg("task") ?? "reasoning";
if (task !== "reasoning" && task !== "ack") usage(`--task=${task} is not valid. Use reasoning or ack.`);
const repeatArg = arg("repeat") ?? "1";
if (!/^\d+$/.test(repeatArg) || Number(repeatArg) < 1 || Number(repeatArg) > 10) usage(`--repeat=${repeatArg} is not valid. Use a whole number from 1 to 10.`);
const scratch = fake ? mkdtempSync(join(tmpdir(), "chq-probe-")) : null;
const rt = fake ? await createFakeLiveRuntime("chatgpt-direct", scratch!, ":memory:", { rejectEfforts: ["minimal"] }) : createRuntime({ dataDir: resolveDataDir(), transport });
try {
  const efforts = arg("efforts")?.split(",").filter(Boolean);
  const result = await probeEfforts(rt, { model: arg("model") ?? null, efforts, task: task as "reasoning" | "ack", repeat: Number(repeatArg) });
  console.log(formatEffortProbe(result));
  process.exitCode = result.rows.some((r) => r.accepted) ? 0 : 1;
} catch (err) {
  console.error(`live:probe-effort failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await rt.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}
