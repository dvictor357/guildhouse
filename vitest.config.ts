import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "scripts/**/*.test.ts"],
    setupFiles: ["./scripts/test-setup-no-network.ts"],
    env: { GUILDHOUSE_ALLOW_LIVE: "false", COVENANT_HQ_TRANSPORT: "chatgpt-direct" },
    environment: "node",
  },
});
