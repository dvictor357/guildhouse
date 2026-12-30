// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// Shell layout: the scene fills the viewport, the free area between the surfaces is the hero, the employee drawer
// opens in that area (never over the inbox), the pixel look toggles, and wheel zoom stays clamped.
// Screenshots: artifacts/hall-1440.png, artifacts/hall-1024.png.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

/** Make sure Lumen Ads has employees (approve the seeded org plan through the API if G1 hasn't). */
async function ensureEmployees(request: APIRequestContext): Promise<void> {
  const companyId = (await (await request.get("/api/companies")).json())[0].id as string;
  const employees = (await (await request.get(`/api/companies/${companyId}/employees`)).json()) as unknown[];
  if (employees.length > 0) return;
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  const inbox = (await (await request.get("/api/inbox")).json()) as Array<{ id: string; kind: string; companyId: string }>;
  const plan = inbox.find((i) => i.kind === "org_plan");
  if (!plan) throw new Error("no employees and no org plan to approve");
  const res = await request.post(`/api/companies/${plan.companyId}/approvals/${plan.id}/approve`, { data: {}, headers: { "x-covenant-token": token } });
  expect(res.ok()).toBe(true);
}

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function noHorizontalScroll(page: Page): Promise<void> {
  const { scrollW, clientW } = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth }));
  expect(scrollW, `page is ${scrollW}px wide in a ${clientW}px viewport`).toBeLessThanOrEqual(clientW);
}

for (const [width, height] of [
  [1440, 900],
  [1024, 768],
] as const) {
  test(`layout at ${width}×${height}: no horizontal scroll, hall is the hero, drawer stays off the inbox`, async ({ page, request }) => {
    await ensureEmployees(request);
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await openPanels(page);
    await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6);
    await noHorizontalScroll(page);

    const canvas = (await page.getByTestId("hall-canvas").boundingBox())!;
    expect(canvas).toMatchObject({ x: 0, y: 0, width, height }); // the scene fills the viewport
    const free = (await page.getByTestId("free-area").boundingBox())!;
    const inbox = (await page.getByTestId("inbox").boundingBox())!;
    console.log(`${width}: free area ${Math.round(free.width)}×${Math.round(free.height)} (${((free.width / width) * 100).toFixed(0)}% of width)`);
    if (width === 1440) expect(free.width / width).toBeGreaterThanOrEqual(0.55);
    expect(free.x + free.width).toBeLessThanOrEqual(inbox.x); // inbox to the right of the room
    expect((await page.getByTestId("left-menu").boundingBox())!.x + (await page.getByTestId("left-menu").boundingBox())!.width).toBeLessThanOrEqual(free.x);
    // task board and timeline sit under the room, side by side
    const board = (await page.getByTestId("task-list").boundingBox())!;
    const timeline = (await page.getByTestId("timeline").boundingBox())!;
    expect(board.y).toBeGreaterThanOrEqual(free.y + free.height);
    expect(Math.abs(board.y - timeline.y)).toBeLessThan(40);
    expect(board.x + board.width).toBeLessThanOrEqual(timeline.x);

    // drawer: a dialog at the right edge of the free area, not over the inbox
    await page.getByTestId("sprite-Lyra").click();
    const drawer = page.getByRole("dialog", { name: "Lyra details" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId("panel-name")).toHaveText("Lyra");
    await page.waitForTimeout(400); // slide-in
    const d = (await drawer.boundingBox())!;
    expect(overlaps(d, (await page.getByTestId("inbox").boundingBox())!)).toBe(false);
    expect(d.x).toBeGreaterThanOrEqual(free.x);
    expect(Math.abs(d.x + d.width - (free.x + free.width))).toBeLessThanOrEqual(2); // flush with the free area's right edge
    await noHorizontalScroll(page);
    await page.screenshot({ path: `artifacts/hall-${width}.png` });

    // focus is in the dialog; Tab stays inside; Esc closes and focus returns to the roster button
    await expect(drawer).toBeFocused();
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(page.getByTestId("sprite-Lyra")).toBeFocused();

    // × closes too
    await page.getByTestId("sprite-Vega").click();
    await page.getByRole("dialog", { name: "Vega details" }).getByRole("button", { name: "Close panel" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}

test("pixel look toggles on and off (and is remembered)", async ({ page, request }) => {
  await ensureEmployees(request);
  await page.goto("/");
  await openPanels(page);
  const hall = page.getByTestId("hall-canvas");
  const toggle = page.getByTestId("pixel-toggle");
  await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6);
  await expect(toggle).not.toBeChecked();
  await expect(hall).toHaveAttribute("data-pixel", "false");
  await toggle.check();
  await expect(hall).toHaveAttribute("data-pixel", "true");
  const sizeOf = () => page.locator('[data-testid="hall-canvas"] canvas').evaluate((c: HTMLCanvasElement) => ({ w: c.width, css: c.getBoundingClientRect().width }));
  await expect.poll(async () => {
    const { w, css } = await sizeOf();
    return w / css;
  }).toBeLessThan(0.5); // rendered at 1/3 resolution, upscaled
  expect(await page.locator('[data-testid="hall-canvas"] canvas').evaluate((c) => getComputedStyle(c).imageRendering)).toBe("pixelated");

  await toggle.uncheck();
  await expect(hall).toHaveAttribute("data-pixel", "false");
  await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6); // scene re-mounted with labels
  await expect.poll(async () => {
    const { w, css } = await sizeOf();
    return w / css;
  }).toBeGreaterThanOrEqual(1);
  expect(await page.locator('[data-testid="hall-canvas"] canvas').evaluate((c) => getComputedStyle(c).imageRendering)).not.toBe("pixelated");

  await page.reload();
  await expect(page.getByTestId("pixel-toggle")).not.toBeChecked();
  await page.getByTestId("pixel-toggle").check();
  await expect(hall).toHaveAttribute("data-pixel", "true");
});

test("wheel zoom changes the zoom and stays clamped", async ({ page, request }) => {
  await ensureEmployees(request);
  await page.goto("/");
  await openPanels(page);
  const hall = page.getByTestId("hall-canvas");
  await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6);
  await expect(hall).not.toHaveAttribute("data-zoom", "");
  const num = async (attr: string) => Number(await hall.getAttribute(attr));
  const fit = await num("data-zoom");
  const [min, max] = [await num("data-zoom-min"), await num("data-zoom-max")];
  expect(min).toBeLessThan(fit);
  expect(max).toBeGreaterThan(fit);

  const box = (await page.getByTestId("free-area").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -200);
  await expect.poll(() => num("data-zoom")).toBeGreaterThan(fit);
  for (let i = 0; i < 15; i++) await page.mouse.wheel(0, -2000);
  await expect.poll(() => num("data-zoom")).toBeCloseTo(max, 0);
  for (let i = 0; i < 15; i++) await page.mouse.wheel(0, 2000);
  await expect.poll(() => num("data-zoom")).toBeCloseTo(min, 0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // resizing re-fits the whole room (user zoom is reset)
  await page.setViewportSize({ width: 1300, height: 800 });
  await expect.poll(() => num("data-zoom")).not.toBeCloseTo(min, 0);
  const refit = await num("data-zoom");
  expect(refit).toBeGreaterThan(await num("data-zoom-min"));
  expect(refit).toBeLessThan(await num("data-zoom-max"));
});

test("compact hall and quest letters on desktop and mobile", async ({ page, request }) => {
  await ensureEmployees(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByTestId("left-menu")).toBeHidden();
  await expect(page.getByTestId("right-drawer")).toBeHidden();
  await expect(page.getByTestId("task-list")).toBeHidden();
  const trigger = page.getByRole("button", { name: /Quest Board/ });
  await expect(page.getByTestId("hall-canvas")).not.toHaveAttribute("data-zoom", "");
  await expect(page.getByTestId("employee-list").locator("li")).toHaveCount(6);
  await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6);
  await page.screenshot({ path: "test-results/hall-focus.png" });
  await trigger.click();
  const board = page.getByRole("dialog", { name: "Quest Board" });
  await expect(board).toBeFocused();
  await board.getByRole("button", { name: /Active/ }).click();
  await board.getByRole("button", { name: /All/ }).click();
  const letter = board.locator(".notices button").nth(1);
  await letter.click();
  await expect(board.locator("article h3")).toHaveText(await letter.locator("strong").innerText());
  await page.screenshot({ path: "test-results/board.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await board.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: "test-results/board-mobile.png" });
  await board.getByRole("button", { name: /New quest/ }).click();
  await expect(page.getByTestId("quest-modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(board).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});
