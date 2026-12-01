// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createRuntime, transportFromEnv } from "./runtime.js";
import { createUiToken, TOKEN_FILE } from "./security.js";
import { resolveDataDir } from "./workspace.js";

const HOST = "127.0.0.1"; // never bind publicly (PLAN §15)
const port = Number(process.env.COVENANT_HQ_PORT || 4317);
const mockStepMs = Number(process.env.COVENANT_HQ_MOCK_STEP_MS || 700);
const configuredTransport = process.env.COVENANT_HQ_TRANSPORT?.trim();
const mock = configuredTransport === "mock";
const transport = mock ? "chatgpt-direct" : configuredTransport ? transportFromEnv() : "local";
const env = mock ? { ...process.env, GUILDHOUSE_ALLOW_LIVE: "false" } : transport === "local" ? {
  ...process.env,
  GUILDHOUSE_ALLOW_LIVE: process.env.GUILDHOUSE_ALLOW_LIVE?.trim() || "1",
  GUILDHOUSE_LOCAL_BASE_URL: process.env.GUILDHOUSE_LOCAL_BASE_URL?.trim() || "http://127.0.0.1:8080/v1",
} : process.env;

const dataDir = resolveDataDir();
const uiToken = createUiToken(dataDir); // fresh per start, stored 0600 in the data dir
const rt = createRuntime({ dataDir, env, transport, requireLive: !mock, mockStepMs, uiToken });
const webDist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "dist");
if (existsSync(webDist)) {
  const root = relative(process.cwd(), webDist) || ".";
  rt.app.use("/*", serveStatic({ root }));
  rt.app.get("*", serveStatic({ root, path: "index.html" }));
}
rt.orchestrator.start(250);

const server = serve({ fetch: rt.app.fetch, hostname: HOST, port }, (info) => {
  console.log(`[covenant-hq] http://${HOST}:${info.port}  data=${rt.dataDir}  token=${join(rt.dataDir, TOKEN_FILE)} (0600)  transport=${mock ? "mock (simulated)" : rt.transport}`);
});

const shutdown = async () => {
  server.close();
  await rt.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
