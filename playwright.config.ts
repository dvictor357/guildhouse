import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";

export const E2E_DATA_DIR = resolve(".data", "e2e");
const PORT = 4399;
/** M4 demo (e2e/demo.spec.ts): a second Guildhouse on the local transport, against e2e/fake-llama.mjs. Both loopback only. */
const DEMO_PORT = 4397;
const FAKE_LLAMA_PORT = 4398;
const DEMO_DATA_DIR = resolve(".data", "e2e-demo");

export default defineConfig({
  testDir: "e2e",
  // Playwright empties its output folder on every run; screenshots the specs keep live next to it in test-results/.
  outputDir: "test-results/playwright",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1720, height: 960 }, trace: "retain-on-failure" },
  webServer: [
    {
      // fresh seeded data dir, then the real server (mock adapter only, live disabled)
      command: "corepack pnpm seed:demo --reset && corepack pnpm --filter @covenant-hq/server start",
      url: `http://127.0.0.1:${PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { COVENANT_HQ_DATA_DIR: E2E_DATA_DIR, COVENANT_HQ_PORT: String(PORT), COVENANT_HQ_MOCK_STEP_MS: "600", COVENANT_HQ_TRANSPORT: "mock", GUILDHOUSE_ALLOW_LIVE: "false" },
    },
    {
      // a scripted stand-in for llama-server: no model, no image reading
      command: "node e2e/fake-llama.mjs",
      url: `http://127.0.0.1:${FAKE_LLAMA_PORT}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { FAKE_LLAMA_PORT: String(FAKE_LLAMA_PORT) },
    },
    {
      // the demo's Guildhouse: empty data dir, live on the local transport with vision, pointed at the fake above
      command: `node -e "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })" "${DEMO_DATA_DIR}" && corepack pnpm --filter @covenant-hq/server start`,
      url: `http://127.0.0.1:${DEMO_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        COVENANT_HQ_DATA_DIR: DEMO_DATA_DIR,
        COVENANT_HQ_PORT: String(DEMO_PORT),
        GUILDHOUSE_ALLOW_LIVE: "",
        COVENANT_HQ_TRANSPORT: "",
        GUILDHOUSE_LOCAL_BASE_URL: `http://127.0.0.1:${FAKE_LLAMA_PORT}/v1`,
        GUILDHOUSE_LOCAL_VISION: "1",
      },
    },
  ],
});
