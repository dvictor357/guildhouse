// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// The Guildhouse shell: surfaces over a full-viewport scene. UI input must never move the camera, a key must never
// decide an inbox item the owner cannot see, and small screens always keep some of the scene in view.
// Screenshots: test-results/shell/.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const SHOTS = "test-results/shell";

async function session(request: APIRequestContext) {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  return { "x-covenant-token": token };
}

/** A fresh company with one org plan in the inbox (an item `a` would approve and `r` would reject). */
async function companyWithPlan(request: APIRequestContext): Promise<{ id: string; name: string }> {
  const headers = await session(request);
  const name = `Shell ${Date.now()}`;
  const c = (await (await request.post("/api/companies", { headers, data: { slug: `shell-${Date.now()}`, name, mission: "" } })).json()) as { id: string };
  const g = (await (await request.post(`/api/companies/${c.id}/goals`, { headers, data: { title: "Sell ten mugs" } })).json()) as { id: string };
  expect((await request.post(`/api/companies/${c.id}/org-proposals`, { headers, data: { goalId: g.id } })).ok()).toBe(true);
  return { id: c.id, name };
}

const pendingPlans = async (request: APIRequestContext, companyId: string) => {
  const items = (await (await request.get("/api/inbox")).json()) as Array<{ companyId: string; kind: string }>;
  return items.filter((i) => i.companyId === companyId && i.kind === "org_plan").length;
};

const zoomOf = (page: Page) => page.getByTestId("hall-canvas").getAttribute("data-zoom");

test("wheel and drag over any surface leave the camera alone; over the free area the wheel still zooms", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await openPanels(page);
  await expect(page.getByTestId("hall-canvas")).not.toHaveAttribute("data-zoom", "");
  const before = await zoomOf(page);
  for (const id of ["left-menu", "right-drawer", "bottom-drawer"]) {
    const b = (await page.getByTestId(id).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.wheel(0, -800);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + 30, b.y + b.height / 2 + 10);
    await page.mouse.up();
  }
  await page.waitForTimeout(200);
  expect(await zoomOf(page)).toBe(before);
  const free = (await page.getByTestId("free-area").boundingBox())!;
  await page.mouse.move(free.x + free.width / 2, free.y + free.height / 2);
  await page.mouse.wheel(0, -200);
  await expect.poll(() => zoomOf(page)).not.toBe(before);
});

test("every surface floats clear of the viewport edges and of its neighbours, open or collapsed", async ({ page }) => {
  const gap = 12;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await openPanels(page);
  await expect(page.getByTestId("left-menu")).toBeVisible();
  const box = async (id: string) => (await page.getByTestId(id).boundingBox())!;
  const left = await box("left-menu");
  const right = await box("right-drawer");
  let bottom = await box("bottom-drawer");
  expect(left.x).toBe(gap);
  expect(1440 - (right.x + right.width)).toBe(gap);
  expect(bottom.x).toBe(gap);
  expect(1440 - (bottom.x + bottom.width)).toBe(gap);
  expect(900 - (bottom.y + bottom.height)).toBe(gap);
  expect(bottom.y - (left.y + left.height)).toBe(gap);
  expect(bottom.y - (right.y + right.height)).toBe(gap);

  await page.getByTestId("ledger-toggle").click();
  await expect(page.getByTestId("task-list")).toBeHidden();
  bottom = await box("bottom-drawer");
  expect(900 - (bottom.y + bottom.height)).toBe(gap);
  expect(bottom.y - ((await box("left-menu")).y + (await box("left-menu")).height)).toBe(gap);
  await page.screenshot({ path: `${SHOTS}/islands-1440-ledger-collapsed.png` });
});

test("inbox keys do nothing while the drawer is collapsed or a dialog is up, and work again once it is visible", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { id, name } = await companyWithPlan(request);
  await page.goto("/");
  await openPanels(page);
  await expect(page.getByTestId("inbox-item").first()).toBeVisible();
  const total = async () => ((await (await request.get("/api/inbox")).json()) as unknown[]).length;
  // A new company's first scheduler tick (every 250ms) can add its limit card: count after that, not before.
  await page.waitForTimeout(600);
  const start = await total();

  // collapsed: nothing decided, in any company
  await page.getByTestId("inbox-toggle").click();
  await expect(page.getByTestId("inbox")).toBeHidden();
  for (const key of ["j", "a", "r"]) await page.keyboard.press(key);
  await page.waitForTimeout(300);
  expect(await total()).toBe(start);

  // the workspace dialog is up: nothing decided
  await page.getByTestId("inbox-toggle").click();
  await expect(page.getByTestId("inbox")).toBeVisible();
  await page.getByTestId("workspace-trigger").click();
  await expect(page.getByTestId("workspace-modal")).toBeFocused();
  for (const key of ["a", "r"]) await page.keyboard.press(key);
  await page.waitForTimeout(300);
  expect(await total()).toBe(start);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("workspace-trigger")).toBeFocused();

  // visible again: `r` on the selected item works, proving the two checks above were not vacuous
  const count = await page.getByTestId("inbox-item").count();
  for (let i = 0; i < count; i++) await page.keyboard.press("j");
  const last = page.getByTestId("inbox-item").last();
  await expect(last).toContainText(name);
  await page.keyboard.press("r");
  await expect.poll(() => pendingPlans(request, id)).toBe(0);
});

test("every surface opens and closes by keyboard; Esc collapses and returns focus to the toggle", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await openPanels(page);
  for (const [toggle, surface] of [
    ["menu-toggle", "left-menu"],
    ["inbox-toggle", "right-drawer"],
  ] as const) {
    const t = page.getByTestId(toggle);
    await t.focus();
    await expect(t).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(surface)).toBeHidden();
    await expect(t).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(surface)).toBeVisible();
    await page.getByTestId(surface).locator("button").first().focus();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(surface)).toBeHidden();
    await expect(t).toBeFocused();
    await page.keyboard.press("Enter");
  }
  const c = page.getByTestId("ledger-toggle");
  await c.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("task-list")).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("task-list")).toBeVisible();
  await c.focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("task-list")).toBeHidden();
  await expect(c).toBeFocused();
});

test("workspace modal traps focus, closes on Esc and backdrop, and picks a guild", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { name } = await companyWithPlan(request);
  await page.goto("/");
  await openPanels(page);
  const trigger = page.getByTestId("workspace-trigger");
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await trigger.click();
  const modal = page.getByRole("dialog", { name: "Choose a guild" });
  await expect(modal).toBeFocused();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    expect(await modal.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  await page.getByTestId("workspace-backdrop").click({ position: { x: 5, y: 5 } });
  await expect(modal).toHaveCount(0);
  await trigger.click();
  await modal.getByRole("button", { name: new RegExp(name) }).click();
  await expect(modal).toHaveCount(0);
  await expect(trigger).toContainText(name);
});

for (const [width, height] of [
  [390, 844],
  [800, 600],
] as const) {
  test(`at ${width}×${height} only one surface opens at a time and the scene stays in view`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await expect(page.getByTestId("inbox")).toBeHidden();
    await expect(page.getByTestId("left-menu")).toBeHidden();
    await expect(page.getByTestId("task-list")).toBeHidden();
    const uncovered = async () => {
      const boxes = [];
      for (const id of ["left-menu", "right-drawer"]) {
        const b = await page.getByTestId(id).boundingBox();
        if (b) boxes.push(b);
      }
      const ledger = (await page.getByTestId("bottom-drawer").boundingBox())!;
      const coveredW = boxes.reduce((n, b) => n + b.width, 0);
      return (1 - coveredW / width) * (ledger.y / height);
    };
    await page.getByTestId("inbox-toggle").click();
    await expect(page.getByTestId("inbox")).toBeVisible();
    expect(await uncovered()).toBeGreaterThan(0.1);
    await page.screenshot({ path: `${SHOTS}/narrow-${width}-inbox.png` });
    await page.getByTestId("ledger-toggle").click();
    await expect(page.getByTestId("task-list")).toBeVisible();
    await expect(page.getByTestId("inbox")).toBeHidden();
    expect(await uncovered()).toBeGreaterThan(0.1);
    await page.screenshot({ path: `${SHOTS}/narrow-${width}-ledger.png` });
    await page.getByTestId("menu-toggle").click();
    await expect(page.getByTestId("left-menu")).toBeVisible();
    await expect(page.getByTestId("task-list")).toBeHidden();
    expect(await uncovered()).toBeGreaterThan(0.1);
    await page.screenshot({ path: `${SHOTS}/narrow-${width}-menu.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("mobile tabs leave the menu and inbox usable above their content", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { id, name } = await companyWithPlan(request);
  await page.goto("/");
  for (const tab of ["memory", "catalog", "settings"]) {
    await page.getByTestId("menu-toggle").click();
    await page.getByTestId(`tab-${tab}`).click();
    await page.getByTestId("menu-toggle").click();
    await page.getByTestId("workspace-trigger").click();
    await expect(page.getByTestId("workspace-modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByTestId("tab-hall").click();
    await expect(page.getByTestId("left-menu")).toBeHidden();
  }

  await page.getByTestId("menu-toggle").click();
  await page.getByTestId("tab-settings").click();
  await page.getByTestId("inbox-toggle").click();
  const item = page.locator('[data-testid="inbox-item"][data-kind="org_plan"]').filter({ hasText: name });
  await item.click();
  await item.getByTestId("reject-btn").click();
  await expect.poll(() => pendingPlans(request, id)).toBe(0);
});

test("the mock adapter is labelled as simulated; labels use the guild vocabulary", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await openPanels(page);
  await expect(page.getByTestId("mock-badge")).toContainText("Simulated");
  await expect(page).toHaveTitle("Guildhouse");
  await expect(page.getByTestId("task-list")).toContainText("Questboard");
  await expect(page.getByTestId("timeline")).toContainText("Quest log");
  await expect(page.getByTestId("tab-hall")).toHaveText("Guild hall");
  await page.screenshot({ path: `${SHOTS}/wide-1440.png` });
});
