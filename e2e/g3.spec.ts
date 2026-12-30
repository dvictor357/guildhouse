// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// M3b: the owner approves one post_social in the real UI. The card shows exactly what will run, the `a` key does not
// run it, the draft lands in the outbox and nothing is sent. Screenshots: test-results/g3/.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_DATA_DIR } from "../playwright.config.js";

const SHOTS = "test-results/g3";

test("approve one post_social: exact action on the card, draft in the outbox, result shown after", async ({ page, request }) => {
  mkdirSync(SHOTS, { recursive: true });
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  const headers = { "x-covenant-token": token };
  const c = (await (await request.post("/api/companies", { headers, data: { slug: `g3-${Date.now()}`, name: "G3 Co", mission: "" } })).json()) as { id: string };
  const rani = (await (await request.post(`/api/companies/${c.id}/employees`, { headers, data: { name: "Rani", role: "Writer", persona: { voice: "plain", values: "care", dont: "rush" }, sprite: { shirt: "#336699", hair: "#222222", skin: "#c0a080" } } })).json()) as { id: string };

  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: /G3 Co/ }).first().click();
  await page.getByTestId("sprite-Rani").click();

  // tools are off by default and only the owner turns them on
  const tool = page.getByTestId("tool-external.request");
  await expect(tool).not.toBeChecked();
  await tool.check();
  await expect(tool).toBeChecked();

  // Propose through the API so this runs on the same default build as G1.
  const proposal = await request.post(`/api/companies/${c.id}/external-actions`, {
    headers,
    data: {
      employeeId: rani.id,
      action: "post_social",
      args: { message: "<img src=x onerror=window.__pwned=1> Kopi Senja opens Friday" },
      reason: "Rani asks to post social",
    },
  });
  expect(proposal.status()).toBe(202);

  const card = page.locator('[data-testid="inbox-item"][data-kind="external_action"]', { hasText: "G3 Co" });
  await expect(card).toBeVisible();
  await card.click();
  await expect(card.getByTestId("action-name")).toHaveText("post_social");
  await expect(card.getByTestId("action-args")).toContainText("Kopi Senja opens Friday");
  await expect(card.getByTestId("action-executor")).toContainText("outbox");
  await expect(page.getByRole("button", { name: /approve all/i })).toHaveCount(0);
  await page.screenshot({ path: join(SHOTS, "card.png") });

  // a stray key press must not run an action
  await page.locator("body").press("a");
  await page.waitForTimeout(500);
  await expect(card).toBeVisible();
  expect(existsSync(join(E2E_DATA_DIR, "outbox", c.id))).toBe(false);

  await card.getByTestId("approve-btn").click();
  await expect(card).toHaveCount(0);

  const dir = join(E2E_DATA_DIR, "outbox", c.id);
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  expect(readFileSync(join(dir, files[0]!), "utf8")).toContain("Kopi Senja opens Friday");

  const ready = page.locator('[data-testid="inbox-item"]', { hasText: "Ready to send: post_social" });
  await expect(ready).toBeVisible();
  await ready.click();
  await expect(ready.getByTestId("outbox-path")).toContainText(files[0]!);
  await expect(ready.getByTestId("approve-btn")).toHaveText(/Mark sent/);

  const recent = page.getByTestId("recent-action").filter({ hasText: "post_social" }).first();
  await expect(recent).toHaveAttribute("data-outcome", "succeeded");
  await expect(recent).toContainText("draft written to the outbox");
  await page.screenshot({ path: join(SHOTS, "after.png") });

  await ready.getByTestId("approve-btn").click();
  await expect(ready).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
});

/** An employee with external.request on, the drawer open, and the first PATCH of that employee held until `release`. */
async function heldSave(page: Page, request: APIRequestContext, name: string) {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  const headers = { "x-covenant-token": token };
  const c = (await (await request.post("/api/companies", { headers, data: { slug: `g3-${name.toLowerCase()}-${Date.now()}`, name: `${name} Co`, mission: "" } })).json()) as { id: string };
  const role = "Writer";
  const hire = async (who: string) => (await (await request.post(`/api/companies/${c.id}/employees`, { headers, data: { name: who, role, toolAllowlist: ["external.request"], persona: { voice: "plain", values: "care", dont: "rush" }, sprite: { shirt: "#336699", hair: "#222222", skin: "#c0a080" } } })).json()) as { id: string };
  const e = await hire(name);
  const employeeUrl = `**/api/companies/${c.id}/employees/${e.id}`;
  const allowlistOf = async (id: string) => {
    const r = (await (await request.get(`/api/companies/${c.id}/employees/${id}/summary`, { headers })).json()) as { employee: { toolAllowlist: string[] } };
    return r.employee.toolAllowlist.sort();
  };
  const allowlist = () => allowlistOf(e.id);
  /** Any company event makes the app refresh, and an open drawer re-read its summary. */
  let bumps = 0;
  const bump = () => request.patch(`/api/companies/${c.id}`, { headers, data: { mission: `bump ${++bumps}` } });

  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(`${name} Co`) }).first().click();
  // The title changes with the pick, but the roster stays the last company's until its read lands, and a seeded employee
  // can share this name. Only the name and role together are this fixture's row.
  const fixture = page.getByRole("button", { name: `${name}, ${role}: idle`, exact: true });
  await expect(fixture).toBeVisible();
  await fixture.click();
  const write = page.getByTestId("tool-workspace.write");
  const external = page.getByTestId("tool-external.request");
  await expect(external).toBeChecked();

  const close = async () => {
    await page.getByRole("button", { name: "Close panel" }).click();
    await expect(page.getByTestId("employee-drawer")).toHaveCount(0);
  };
  const reopen = async () => {
    await expect(fixture).toBeVisible();
    await fixture.click();
    await expect(page.getByTestId("employee-drawer")).toBeVisible();
  };

  const patches: string[][] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(employeeUrl, async (route) => {
    if (route.request().method() === "PATCH") {
      patches.push((route.request().postDataJSON() as { toolAllowlist: string[] }).toolAllowlist);
      if (patches.length === 1) await held;
    }
    await route.continue();
  });
  return { write, external, allowlist, allowlistOf, hire, bump, close, reopen, patches, release, employeeUrl };
}

/** Let everything the page already received reach the screen. */
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

/** Stops the app's refreshes, so no newer read can replace the one a test is delivering late. */
async function freezeRefreshes(page: Page) {
  await page.route("**/api/portfolio", () => {}); // never answered; the page is gone before it matters
}

/**
 * Holds the next `hold(n)` summary reads: each is answered by the server when it arrives (so it carries the list of
 * that moment) and delivered to the page only by `deliver()`, oldest first.
 */
async function summaryGate(page: Page, employeeUrl: string) {
  const answers: Array<() => Promise<void>> = [];
  let holding = 0;
  await page.route(`${employeeUrl}/summary`, async (route) => {
    if (holding === 0) return route.continue();
    holding--;
    const answer = await route.fetch();
    answers.push(() => route.fulfill({ response: answer }));
  });
  return {
    hold: (n: number) => void (holding = n),
    waitFor: (n: number, message: string) => expect.poll(() => answers.length, { message, timeout: 5_000 }).toBe(n),
    deliver: async () => {
      const finished = page.waitForEvent("requestfinished", (r) => r.url().endsWith("/summary"));
      await answers.shift()!();
      await finished;
      await settled(page);
    },
  };
}

test("tool checkboxes save one at a time: a held save cannot undo the next choice", async ({ page, request }) => {
  const { write, external, allowlist, release } = await heldSave(page, request, "Tirta");
  await write.check();
  await expect(external).toBeDisabled();
  release();
  await expect(external).toBeEnabled();
  expect(await allowlist()).toEqual(["external.request", "workspace.write"]);

  await external.uncheck();
  await expect(external).toBeEnabled();
  await expect(external).not.toBeChecked();
  await expect(write).toBeChecked();
  expect(await allowlist()).toEqual(["workspace.write"]);
});

test("a tool revoked after close and reopen stays revoked: the held save can neither race it nor unlock early", async ({ page, request }) => {
  const { write, external, allowlist, close, reopen, patches, release, employeeUrl } = await heldSave(page, request, "Wulan");
  const reads = await summaryGate(page, employeeUrl);
  const tryToRevoke = async () => {
    await external.evaluate((box: HTMLInputElement) => box.click()); // a real click, even if the box is disabled
    await settled(page);
  };
  const first = ["external.request", "workspace.write"];

  await write.check();
  await expect.poll(() => patches).toEqual([first]);
  await close();
  await reopen();
  await expect(external).toBeVisible();
  await tryToRevoke();
  expect(patches, "a second save started while the first was pending").toEqual([first]);
  await expect(page.getByTestId("tools-saving")).toBeVisible();
  await expect(external).toBeDisabled();
  await expect(write).toBeDisabled();
  await expect(write).toBeChecked();

  reads.hold(1);
  release();
  await reads.waitFor(1, "the read after the PATCH never started");
  await expect(external).toBeDisabled();
  await expect(page.getByTestId("tools-saving")).toBeVisible();
  await tryToRevoke();
  expect(patches, "a second save started before the read after the PATCH landed").toEqual([first]);

  await reads.deliver();
  await expect(external).toBeEnabled();
  await expect(page.getByTestId("tools-saving")).toHaveCount(0);
  await expect(write).toBeChecked();
  await external.uncheck();
  await expect(external).toBeEnabled();
  await expect(external).not.toBeChecked();
  expect(patches).toEqual([first, ["workspace.write"]]);
  expect(await allowlist()).toEqual(["workspace.write"]);

  await close();
  await reopen();
  await expect(write).toBeChecked();
  await expect(external).not.toBeChecked();
});

test("a save finishes with no drawer open: its read still runs, and a drawer opened during that read waits for it", async ({ page, request }) => {
  const { write, external, allowlist, close, reopen, release, employeeUrl } = await heldSave(page, request, "Sekar");
  const reads = await summaryGate(page, employeeUrl);
  await write.check();
  await close();
  reads.hold(1);
  release();
  await reads.waitFor(1, "no read began after the PATCH while the drawer was closed");

  await reopen();
  await expect(external).toBeDisabled();
  await reads.deliver();
  await expect(external).toBeEnabled();
  await expect(write).toBeChecked();
  await external.uncheck();
  await expect(external).toBeEnabled();
  expect(await allowlist()).toEqual(["workspace.write"]);
});

test("closing the drawer during the read after the PATCH does not end the save", async ({ page, request }) => {
  const { write, external, allowlist, close, reopen, release, employeeUrl } = await heldSave(page, request, "Laras");
  const reads = await summaryGate(page, employeeUrl);
  await write.check();
  reads.hold(1);
  release();
  await reads.waitFor(1, "the read after the PATCH never started");
  await close();
  await reopen();
  await expect(external).toBeVisible();
  await expect(external).toBeDisabled();
  await reads.deliver();
  await expect(external).toBeEnabled();
  expect(await allowlist()).toEqual(["external.request", "workspace.write"]);
});

test("a read taken before the save and delivered after it does not bring the old list back", async ({ page, request }) => {
  const { write, external, allowlist, bump, release, employeeUrl } = await heldSave(page, request, "Yudha");
  const reads = await summaryGate(page, employeeUrl);
  reads.hold(1);
  await bump();
  await reads.waitFor(1, "the refresh never read the summary");
  await freezeRefreshes(page);

  await write.check();
  await expect(external).toBeDisabled();
  release();
  await expect(external).toBeEnabled();
  await expect(write).toBeChecked();
  await reads.deliver();
  await expect(write).toBeChecked();
  await expect(external).toBeEnabled();
  expect(await allowlist()).toEqual(["external.request", "workspace.write"]);
});

test("a read from before the PATCH landed neither unlocks the editor nor changes the boxes", async ({ page, request }) => {
  const { write, external, allowlist, bump, release, employeeUrl } = await heldSave(page, request, "Nadia");
  const reads = await summaryGate(page, employeeUrl);
  await write.check();
  await expect(external).toBeDisabled();
  reads.hold(1);
  await bump(); // this read is made while the PATCH is held, so it carries the old list
  await reads.waitFor(1, "the refresh never read the summary");
  await freezeRefreshes(page);

  reads.hold(1);
  release();
  await reads.waitFor(2, "the read after the PATCH never started");
  await reads.deliver();
  await expect(external).toBeDisabled();
  await expect(write).toBeChecked();

  await reads.deliver();
  await expect(external).toBeEnabled();
  await expect(write).toBeChecked();
  expect(await allowlist()).toEqual(["external.request", "workspace.write"]);
});

test("a read that lands in a reopened drawer during a save shows the choice being saved, not the old list", async ({ page, request }) => {
  const { write, external, close, reopen, release } = await heldSave(page, request, "Vega");
  await write.check();
  await close();
  await reopen(); // this drawer's first read carries the old list: the PATCH has not reached the server
  await expect(external).toBeDisabled();
  await expect(write).toBeChecked();
  release();
  await expect(external).toBeEnabled();
});

test("a save that fails with the drawer closed tells the owner on reopen, once, and is not retried", async ({ page, request }) => {
  const { write, external, allowlist, close, reopen, patches, release, employeeUrl } = await heldSave(page, request, "Fajar");
  let fail = () => {};
  const failing = new Promise<void>((r) => (fail = r));
  await page.route(employeeUrl, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    patches.push([]);
    await failing;
    await route.fulfill({ status: 500, json: { error: "disk full" } });
  });
  release();
  const answered = page.waitForEvent("requestfinished", (r) => r.url().endsWith("/summary"));
  await write.check();
  await expect.poll(() => patches).toHaveLength(1);
  await close();
  fail();
  await answered; // the save's own read: it ended with no drawer open
  await settled(page);
  await reopen();
  await expect(page.getByTestId("employee-panel")).toContainText("disk full");
  await expect(external).toBeEnabled();
  await expect(write).not.toBeChecked();
  expect(patches).toHaveLength(1);
  expect(await allowlist()).toEqual(["external.request"]);

  await close();
  await reopen();
  await expect(external).toBeEnabled();
  await expect(page.getByTestId("employee-panel")).not.toContainText("disk full");
});

test("a failed read after the save ends the lock and says so: the next refresh brings the editor back", async ({ page, request }) => {
  const { write, external, allowlist, bump, release, employeeUrl } = await heldSave(page, request, "Galih");
  let failing = true;
  await write.check();
  await page.route(`${employeeUrl}/summary`, async (route) => {
    if (!failing) return route.fallback();
    await route.fulfill({ status: 500, json: { error: "read failed" } });
  });
  release();
  await expect(page.getByTestId("employee-panel-loading")).toContainText("read failed");

  failing = false;
  await bump();
  await expect(external).toBeEnabled();
  await expect(write).toBeChecked();
  expect(await allowlist()).toEqual(["external.request", "workspace.write"]);
});

test("a held save locks only its own employee", async ({ page, request }) => {
  const { write, external, allowlist, allowlistOf, hire, close, release } = await heldSave(page, request, "Hana");
  const other = await hire("Indra");
  await write.check();
  await close();
  await expect(page.getByTestId("sprite-Indra")).toBeVisible();
  await page.getByTestId("sprite-Indra").click();
  await expect(external).toBeEnabled();
  await write.check();
  await expect(external).toBeEnabled();
  await expect.poll(() => allowlistOf(other.id)).toEqual(["external.request", "workspace.write"]);
  expect(await allowlist()).toEqual(["external.request"]);
  release();
  await expect.poll(allowlist).toEqual(["external.request", "workspace.write"]);
});
