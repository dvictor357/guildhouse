// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// M2c: Settings → ChatGPT plan. The e2e server runs with live disabled, so the official "Continue with
// ChatGPT" button is shown but disabled, the transport is chatgpt-direct, and sign-in is refused by the API.
import { expect, test } from "@playwright/test";

test("Settings: Continue with ChatGPT is shown, disabled without ALLOW_LIVE; the API refuses sign-in", async ({ page, request }) => {
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("tab-settings").click();
  const panel = page.getByTestId("settings-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("settings-transport")).toHaveText("chatgpt-direct");
  const button = panel.getByTestId("chatgpt-continue");
  await expect(button).toHaveText("Continue with ChatGPT");
  await expect(button.locator("img")).toHaveAttribute("src", "/assets/chatgpt/chatgpt-logo-white.svg");
  await expect(button).toBeDisabled();
  await expect(panel.getByTestId("settings-live-disabled")).toContainText("GUILDHOUSE_ALLOW_LIVE=1");
  await expect(page.getByTestId("live-toggle-label")).toContainText("Live (ChatGPT)");
  await page.screenshot({ path: "test-results/settings-chatgpt.png" });

  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  const login = await request.post("/api/chatgpt/login", { headers: { "x-covenant-token": token } });
  expect(login.status()).toBe(403);
  const status = (await (await request.get("/api/chatgpt")).json()) as { connected: boolean };
  expect(status.connected).toBe(false);
  const logo = await request.get("/assets/chatgpt/chatgpt-logo-white.svg");
  expect(logo.ok()).toBe(true);
});

// A failed /api/live read must not forget the last status: Settings would flip to ChatGPT and local polling would stop.
test("Settings: one failed /api/live read keeps the local model panel and its recovery polling", async ({ page }) => {
  const account = (signedIn: boolean) => ({ available: true, signedIn, planType: signedIn ? "local" : null, version: null });
  const status = (signedIn: boolean) => ({
    allowed: true,
    active: signedIn,
    adapter: "local",
    transport: "local",
    requireLive: true,
    dataEgress: "none",
    reason: signedIn ? null : "local model server unreachable (ECONNREFUSED)",
    tierModels: { light: "m", standard: "m", strong: "m" },
    account: account(signedIn),
  });
  let mode: "not-ready" | "down" | "ready" = "not-ready";
  let reads = 0;
  await page.route("**/api/live", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    reads++;
    if (mode === "down") return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(status(mode === "ready")) });
  });
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("tab-settings").click();
  const panel = page.getByTestId("settings-panel");
  await expect(panel.getByTestId("settings-local-not-ready")).toBeVisible();

  mode = "down";
  const beforeRecheck = reads;
  await panel.getByTestId("settings-local-recheck").click();
  await expect.poll(() => reads, { message: "the failing read was made" }).toBeGreaterThan(beforeRecheck);
  await expect(panel.getByTestId("settings-local-not-ready")).toBeVisible();
  await expect(panel.getByTestId("settings-transport")).toHaveText("local");
  await expect(page.getByTestId("live-toggle-label")).toContainText("Local model server not ready");
  await expect(page.getByTestId("left-menu")).toContainText("quests paused");
  await expect(page.getByTestId("left-menu")).not.toContainText("mock mode");
  await expect(page.getByTestId("mock-badge")).toHaveCount(0);
  await page.screenshot({ path: "test-results/settings-local-unavailable.png" });

  // The backend recovers: the app's polling picks it up without a click or reload.
  mode = "ready";
  await expect(panel.getByTestId("settings-local-ready")).toBeVisible({ timeout: 12_000 });
  await expect(page.getByTestId("live-toggle-label")).toHaveText("Local model ready");
  await expect(page.getByTestId("live-toggle")).toHaveCount(0);
});

test("the live status is asked for again when the very first read failed", async ({ page }) => {
  let reads = 0;
  await page.route("**/api/live", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return ++reads <= 2 ? route.fulfill({ status: 503, contentType: "application/json", body: "{}" }) : route.continue();
  });
  await page.goto("/");
  await openPanels(page);
  // Two failed reads, then a good one: the label's tooltip leaves "loading" without a reload.
  await expect(page.getByTestId("live-toggle-label")).toHaveAttribute("title", "loading");
  await expect(page.getByTestId("live-toggle-label")).not.toHaveAttribute("title", "loading", { timeout: 12_000 });
  expect(reads).toBeGreaterThan(2);
});
