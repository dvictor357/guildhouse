// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// M3a: the hall at 4 and 8 employees, at 1440 and 1024, with and without the drawer and the pixel look.
// The 4-station room had never been rendered in a browser. Screenshots: test-results/hall/ (HALL_SHOT_DIR).
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOTS = process.env.HALL_SHOT_DIR ?? "test-results/hall";
const NAMES = ["Ada", "Bo", "Cy", "Di", "Eli", "Fay", "Gus", "Hal"];
const ROLES = ["Team Lead", "Copywriter", "Designer", "Analyst", "Researcher", "Editor", "Producer", "Support"];

async function fixtureCompany(request: APIRequestContext, headcount: number): Promise<string> {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  const headers = { "x-covenant-token": token };
  const res = await request.post("/api/companies", { headers, data: { slug: `hall-${headcount}-${Date.now()}`, name: `Hall ${headcount}`, mission: "" } });
  expect(res.ok()).toBe(true);
  const { id, name } = (await res.json()) as { id: string; name: string };
  for (let i = 0; i < headcount; i++) {
    const e = await request.post(`/api/companies/${id}/employees`, { headers, data: { name: NAMES[i], role: ROLES[i], persona: { voice: "plain", values: "care", dont: "rush" }, sprite: { shirt: "#336699", hair: "#222222", skin: "#c0a080" } } });
    expect(e.ok()).toBe(true);
  }
  return name;
}

/** Share of canvas pixels that are not the empty background, and the room's mean brightness and saturation. */
async function canvasStats(page: Page) {
  return page.evaluate(() => {
    const src = document.querySelector<HTMLCanvasElement>('[data-testid="hall-canvas"] canvas')!;
    const c = document.createElement("canvas");
    c.width = src.width;
    c.height = src.height;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(src, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let room = 0;
    let light = 0;
    let sat = 0;
    let minX = c.width;
    let maxX = 0;
    let minY = c.height;
    let maxY = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [r, gr, b] = [d[i]!, d[i + 1]!, d[i + 2]!];
      if (Math.abs(r - 21) + Math.abs(gr - 20) + Math.abs(b - 23) < 12) continue;
      room++;
      const [hi, lo] = [Math.max(r, gr, b), Math.min(r, gr, b)];
      light += (hi + lo) / 510;
      sat += hi === 0 ? 0 : (hi - lo) / hi;
      const p = i / 4;
      const [x, y] = [p % c.width, Math.floor(p / c.width)];
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    return { fill: room / (d.length / 4), light: light / room, sat: sat / room, spanX: (maxX - minX) / c.width, spanY: (maxY - minY) / c.height, minX: minX / c.width, maxX: maxX / c.width };
  });
}

async function settle(page: Page) {
  await expect(page.getByTestId("hall-canvas")).toBeVisible();
  await page.waitForTimeout(1200); // models load, a demand frame renders
}

test("a company picked while a refresh is still loading stays picked", async ({ page, request }) => {
  const name = await fixtureCompany(request, 4);
  const companies = (await (await request.get("/api/companies")).json()) as Array<{ id: string; name: string }>;
  const picked = companies.filter((c) => c.name === name).at(-1)!.id;
  // Every load of another company's employees is slow, so a refresh started before the click ends after it.
  await page.route(/\/api\/companies\/[^/]+\/employees$/, async (route) => {
    if (!route.request().url().includes(picked)) await new Promise((r) => setTimeout(r, 1200));
    await route.continue();
  });
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  const buttons = page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(name) });
  await buttons.last().click();
  await expect(page.getByTestId("employee-list").locator("li")).toHaveCount(4);
  await page.waitForTimeout(2000); // the stale refresh lands here
  await expect(page.getByTestId("employee-list").locator("li")).toHaveCount(4);
});

for (const headcount of [4, 8]) {
  for (const [width, height] of [
    [1440, 900],
    [1024, 768],
  ] as const) {
    test(`hall with ${headcount} employees at ${width}×${height}`, async ({ page, request }) => {
      mkdirSync(SHOTS, { recursive: true });
      const shot = (name: string) => page.screenshot({ path: join(SHOTS, `hall-${headcount}-${width}-${name}.png`) });
      const company = await fixtureCompany(request, headcount);
      await page.setViewportSize({ width, height });
      await page.goto("/");
      await openPanels(page);
      await page.getByTestId("workspace-trigger").click();
      await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(company) }).first().click();
      await expect(page.getByTestId("employee-list").locator("li")).toHaveCount(headcount);
      await expect(page.getByTestId("hall-canvas")).toHaveAttribute("data-stations", String(headcount));
      await settle(page);

      await page.getByTestId("pixel-toggle").check();
      await settle(page);
      const pixel = await canvasStats(page);
      await shot("pixel");
      // the room fills the free area along its tighter side and stays inside it, and the furniture is not washed out
      const free = (await page.getByTestId("free-area").boundingBox())!;
      const fills = (s: { spanX: number; spanY: number }, freeWidth: number) => Math.max((s.spanX * width) / freeWidth, (s.spanY * height) / free.height);
      expect(fills(pixel, free.width)).toBeGreaterThan(0.9);
      expect(pixel.minX * width).toBeGreaterThanOrEqual(free.x - 2);
      expect((pixel.minX + pixel.spanX) * width).toBeLessThanOrEqual(free.x + free.width + 2);
      expect(pixel.light).toBeGreaterThan(0.25);
      await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(headcount);
      await page.getByTestId("pixel-toggle").uncheck();
      await settle(page);
      const smooth = await canvasStats(page);
      await shot("smooth");
      console.log(`${headcount}@${width} pixel ${JSON.stringify(pixel)}\n${headcount}@${width} smooth ${JSON.stringify(smooth)}`);

      await page.getByTestId(`sprite-${NAMES[0]}`).click();
      await expect(page.getByTestId("employee-drawer")).toBeVisible();
      await settle(page);
      const drawer = await canvasStats(page);
      await shot("drawer");
      console.log(`${headcount}@${width} drawer ${JSON.stringify(drawer)}`);
      // the room still fills what the drawer leaves, and the selected employee stays clear of the drawer
      expect(fills(drawer, free.width - 300)).toBeGreaterThan(0.9);
      const anchor = (await page.getByTestId(`anchor-${NAMES[0]}`).boundingBox())!;
      const panel = (await page.getByTestId("employee-drawer").boundingBox())!;
      expect(anchor.x).toBeGreaterThan(free.x);
      expect(anchor.x).toBeLessThan(panel.x);
      await page.getByTestId("pixel-toggle").check();
    });
  }
}
