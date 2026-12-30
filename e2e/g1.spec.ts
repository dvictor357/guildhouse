// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// Gate G1 (PLAN §16): seed Lumen Ads → edit a persona → approve org → 6 sprites → one label idle → working → done
// → panel tokens equal DB sum → mock window 80% → inbox warning + low-priority task stays queued
// → simulated publish_ads → approval appears, nothing executes. Screenshot artifacts/hall.png.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { join } from "node:path";
import { E2E_DATA_DIR } from "../playwright.config.js";

const dbFile = join(E2E_DATA_DIR, "covenant-hq.sqlite");
const query = <T>(sql: string, ...args: unknown[]): T => {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).get(...args) as T;
  } finally {
    db.close();
  }
};
const localMidnightIso = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
};

/** Local UI token from the same-origin bootstrap (mutating API calls need it). */
async function tokenHeader(request: APIRequestContext): Promise<Record<string, string>> {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  return { "x-covenant-token": token };
}

/** Click an employee's character in the 3D canvas (at its projected body centre), not the DOM list. */
async function clickInCanvas(page: Page, name: string): Promise<void> {
  const anchor = page.getByTestId(`anchor-${name}`);
  await expect(anchor).toBeAttached();
  const box = await anchor.boundingBox();
  if (!box) throw new Error(`no screen position for ${name}`);
  await page.mouse.move(box.x, box.y);
  await expect(page.getByTestId(`label-${name}`)).toBeVisible(); // hover → name label
  await page.mouse.click(box.x, box.y);
}

/** Record the sequence of distinct status labels until `until` shows up. */
async function watchStatus(page: Page, name: string, until: string, timeoutMs = 60_000): Promise<string[]> {
  const seen: string[] = [];
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const s = (await page.getByTestId(`status-${name}`).textContent())?.trim() ?? "";
    if (s && seen[seen.length - 1] !== s) seen.push(s);
    if (s === until) return seen;
    await page.waitForTimeout(40);
  }
  throw new Error(`${name} never reached "${until}"; saw ${seen.join(" → ")}`);
}

test("G1: Lumen Ads end-to-end on the mock adapter", async ({ page, request }) => {
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await expect(page.getByTestId("company-lumen-ads")).toBeVisible();
  await page.keyboard.press("Escape");

  // 1. org plan in the inbox; edit one persona (Lyra), save, approve
  const plan = page.locator('[data-testid="inbox-item"][data-kind="org_plan"]');
  await expect(plan).toBeVisible();
  await plan.click();
  await expect(page.getByTestId("org-plan-editor")).toBeVisible();
  await page.getByTestId("persona-voice-nia").fill("Playful, warm, bilingual ID/EN");
  await page.getByTestId("save-org-edits").click();
  await expect(page.getByTestId("persona-voice-nia")).toHaveValue("Playful, warm, bilingual ID/EN");
  await expect(page.getByTestId("save-org-edits")).toBeDisabled(); // saved = no dirty edits
  await page.getByTestId("approve-btn").click();

  // 2. six employees appear: in the keyboard list and as characters in the isometric hall
  await expect(page.locator('[data-testid^="sprite-"]')).toHaveCount(6);
  await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6);
  for (const n of ["Atlas", "Lyra", "Orion", "Astra", "Cygnus", "Vega"]) await expect(page.getByTestId(`sprite-${n}`)).toBeVisible();

  // 3. Lyra's label goes idle → working → done (driven by SSE events)
  const seq = await watchStatus(page, "Lyra", "done");
  console.log(`Lyra status sequence: ${seq.join(" → ")}`);
  expect(seq[0]).toBe("idle");
  expect(seq.indexOf("working")).toBeGreaterThan(0);
  expect(seq.indexOf("done")).toBeGreaterThan(seq.indexOf("working"));

  // 4. click Lyra in the isometric canvas (raycast hit) → panel tokens equal the DB sum; edited persona is live
  await clickInCanvas(page, "Lyra");
  const panel = page.getByTestId("employee-panel");
  await expect(panel.getByTestId("panel-voice")).toHaveText("Playful, warm, bilingual ID/EN");
  await expect(panel.getByText("Request an external action (goes to the inbox)", { exact: true })).toHaveCount(0);
  await expect(panel.getByTestId("panel-propose-action")).toHaveCount(0);
  await expect(panel.getByTestId("panel-runs").locator("li")).not.toHaveCount(0);
  const { total } = query<{ total: number }>(
    `SELECT coalesce(sum(tokens_in + tokens_out), 0) AS total FROM runs WHERE employee_id = (SELECT id FROM employees WHERE name = 'Lyra') AND started_at >= ?`,
    localMidnightIso(),
  );
  expect(total).toBeGreaterThan(0);
  await expect(panel.getByTestId("panel-tokens-today")).toHaveText(String(total));
  console.log(`Lyra tokens today: panel=${await panel.getByTestId("panel-tokens-today").textContent()} db=${total}`);

  // 5. force the mock 5h window to 80% → inbox warning; a low-priority task stays queued
  await page.locator('[data-testid="usage-panel"] summary').click();
  await page.getByTestId("force-5h-80").click();
  await expect(page.getByTestId("usage-5h-pct")).toHaveText(/^(8\d|9[0-4])(\.\d)?%$/);
  await expect(page.locator('[data-testid="inbox-item"][data-kind="limit_raise"]')).toBeVisible();
  const companyId = (await (await request.get("/api/companies")).json())[0].id as string;
  const employees = (await (await request.get(`/api/companies/${companyId}/employees`)).json()) as Array<{ id: string; name: string }>;
  const nia = employees.find((e) => e.name === "Lyra")!;
  const low = await request.post(`/api/companies/${companyId}/tasks`, { data: { title: "Low-priority follow-up", priority: "low", assigneeId: nia.id }, headers: await tokenHeader(request) });
  expect(low.status()).toBe(201);
  const lowRow = page.getByTestId("task-Low-priority follow-up");
  await expect(lowRow).toBeVisible();
  await page.waitForTimeout(3_000); // several scheduler ticks
  await expect(lowRow).toHaveAttribute("data-state", "queued");
  await expect(lowRow).toContainText("limit guard: high priority only");
  const lowRuns = query<{ n: number }>(`SELECT count(*) AS n FROM runs WHERE task_id = ?`, (await low.json()).id);
  expect(lowRuns.n).toBe(0);

  // 6. simulated publish_ads from Astra → approval appears; Astra walks to the owner door; nothing executes
  await page.getByTestId("sprite-Astra").click();
  const astra = employees.find((e) => e.name === "Astra")!;
  const proposal = await request.post(`/api/companies/${companyId}/external-actions`, {
    headers: await tokenHeader(request),
    data: { employeeId: astra.id, action: "publish_ads", args: {}, reason: "Astra asks to publish ads" },
  });
  expect(proposal.status()).toBe(202);
  const ext = page.locator('[data-testid="inbox-item"][data-kind="external_action"]');
  await expect(ext).toBeVisible();
  await expect(ext).toContainText("publish_ads");
  await expect(page.getByTestId("status-Astra")).toHaveText("waiting for owner");
  await expect(page.getByTestId("badge-Astra")).toBeVisible(); // amber "!" in the hall, links to the inbox
  await page.waitForTimeout(500);
  await page.screenshot({ path: "artifacts/hall.png", fullPage: true });
  await page.getByTestId("badge-Astra").click();
  await expect(ext).toBeFocused();

  await ext.click();
  await ext.getByTestId("approve-btn").click();
  await expect(ext).toHaveCount(0);
  const appr = query<{ status: string; resolution: string }>(`SELECT status, resolution FROM approvals WHERE kind = 'external_action'`);
  expect(appr).toEqual({ status: "approved", resolution: "approved, no executor configured" });
  const sim = query<{ data_json: string }>(`SELECT data_json FROM events WHERE type = 'external_action.simulated'`);
  expect(JSON.parse(sim.data_json).executed).toBe(false);
  const executed = query<{ n: number }>(`SELECT count(*) AS n FROM events WHERE type LIKE '%executed%' OR type LIKE '%.published' OR type LIKE '%.spent'`);
  expect(executed.n).toBe(0);
});

test("API rejects mutations without the UI token or from a foreign Origin", async ({ request }) => {
  const companyId = (await (await request.get("/api/companies")).json())[0].id as string;
  const noToken = await request.post(`/api/companies/${companyId}/tasks`, { data: { title: "sneaky" } });
  expect(noToken.status()).toBe(401);
  const evil = await request.post(`/api/companies/${companyId}/tasks`, { data: { title: "sneaky" }, headers: { ...(await tokenHeader(request)), origin: "https://evil.example" } });
  expect(evil.status()).toBe(403);
  const tasks = (await (await request.get(`/api/companies/${companyId}/tasks`)).json()) as Array<{ title: string }>;
  expect(tasks.some((t) => t.title === "sneaky")).toBe(false);
});

test("blocked task: owner unblocks it from the inbox with a note, it runs to done", async ({ page, request }) => {
  await page.goto("/");
  await openPanels(page);
  const companyId = (await (await request.get("/api/companies")).json())[0].id as string;
  const bayu = (await (await request.get(`/api/companies/${companyId}/employees`)).json()).find((e: { name: string }) => e.name === "Orion");
  // high priority so it runs under the 80% guard left by G1; the token cap blocks it before the run
  const res = await request.post(`/api/companies/${companyId}/tasks`, {
    data: { title: "Oversized brief", spec: "[[mock:tokens:2000]]", priority: "high", assigneeId: bayu.id, tokenCap: 2000, reviewMode: "auto" },
    headers: await tokenHeader(request),
  });
  expect(res.status()).toBe(201);
  const row = page.getByTestId("task-Oversized brief");
  await expect(row).toHaveAttribute("data-state", "blocked");
  await expect(page.getByTestId("status-Orion")).toHaveText("blocked");

  const item = page.locator('[data-testid="inbox-item"][data-kind="decision"]', { hasText: "Oversized brief" });
  await expect(item).toBeVisible();
  await item.click();
  await item.getByTestId("decision-note").fill("Approved: double the cap once");
  await expect(item.getByTestId("approve-btn")).toHaveText("Unblock (a)");
  await item.getByTestId("approve-btn").click();
  await expect(item).toHaveCount(0);
  await expect(row).toHaveAttribute("data-state", "done");
  const t = query<{ token_cap: number; state: string }>(`SELECT token_cap, state FROM tasks WHERE title = 'Oversized brief'`);
  expect(t).toEqual({ token_cap: 4000, state: "done" });
  const a = query<{ status: string; reason: string }>(`SELECT status, reason FROM approvals WHERE kind = 'decision'`);
  expect(a).toEqual({ status: "approved", reason: "Approved: double the cap once" });
});

test("reduced motion: hall still shows every status as text", async ({ browser }) => {
  const ctx = await browser.newContext({ reducedMotion: "reduce", viewport: { width: 1720, height: 960 } });
  const page = await ctx.newPage();
  await page.goto("/");
  await openPanels(page);
  await expect(page.locator('[data-testid^="status-"]')).toHaveCount(6);
  await expect(page.getByTestId("hall")).toHaveAttribute("data-reduced-motion", "true");
  await expect(page.locator('[data-testid^="anchor-"]')).toHaveCount(6); // hall still renders
  const texts = await page.locator('[data-testid^="status-"]').allTextContents();
  for (const t of texts) expect(["idle", "thinking", "working", "waiting for owner", "blocked", "done"]).toContain(t.trim());
  await ctx.close();
});
