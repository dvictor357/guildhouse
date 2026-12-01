// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm live:check` (run by the owner): read-only account check for the live transport. No inference call.
//   chatgpt-direct (default): signed in with ChatGPT + plan usage allowed, model list, model per tier.
//   codex: codex version, signed in, plan type, 5h/weekly windows, model per tier.
// Requires GUILDHOUSE_ALLOW_LIVE=1. Flags: --fake (in-process fakes, no account), --transport=codex|chatgpt-direct|local.
import { join } from "node:path";
import { createFakeLiveRuntime, createRuntime, formatLiveCheck, liveCheck, resolveDataDir, transportFromEnv } from "@covenant-hq/server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const fake = process.argv.includes("--fake");
const transport = transportFromEnv({ COVENANT_HQ_TRANSPORT: arg("transport") ?? process.env.COVENANT_HQ_TRANSPORT });
if (!fake && process.env.GUILDHOUSE_ALLOW_LIVE !== "1") {
  console.error("live:check talks to your ChatGPT/Codex account or local model server (read-only). Re-run with GUILDHOUSE_ALLOW_LIVE=1, or use --fake.");
  process.exit(2);
}
const scratch = fake ? mkdtempSync(join(tmpdir(), "chq-live-check-")) : null;
const rt = fake ? await createFakeLiveRuntime(transport, scratch!, ":memory:") : createRuntime({ dataDir: resolveDataDir(), transport });
try {
  const r = await liveCheck(rt, fake ? { versionCommand: null } : {});
  console.log(formatLiveCheck(r));
  process.exitCode = r.account.signedIn ? 0 : 1;
} finally {
  await rt.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}
