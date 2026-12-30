// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// A2 in the real UI, on the mock adapter: the owner reviews a quest from the inbox. Rejecting takes a reason and sends
// it back to the hero; accepting closes it and approves no external action, which keeps its own card and its flag.
import { createHash } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";

async function headers(request: APIRequestContext) {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  return { "x-covenant-token": token };
}

test("owner rejects with a reason, the hero reworks, the owner accepts; the external action stays pending and flagged", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const h = await headers(request);
  const slug = `quest-${Date.now()}`;
  const company = (await (await request.post("/api/companies", { headers: h, data: { slug, name: `Quest ${slug}`, mission: "" } })).json()) as { id: string };
  const hero = (await (await request.post(`/api/companies/${company.id}/employees`, { headers: h, data: { name: "Rin", role: "Writer", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" }, toolAllowlist: ["external.request"] } })).json()) as { id: string };
  // high priority: earlier specs leave the shared plan under the limit guard
  const created = await request.post(`/api/companies/${company.id}/tasks`, { headers: h, data: { title: "Launch post", spec: "[[mock:propose:post_social]]", priority: "high", assigneeId: hero.id, acceptanceCriteria: "Under 100 words" } });
  expect(created.status()).toBe(201);
  const taskId = ((await created.json()) as { id: string }).id;

  await page.goto("/");
  await openPanels(page);
  const card = page.locator('[data-testid="inbox-item"][data-kind="decision"]', { hasText: "Review: Launch post" });
  await expect(card).toBeVisible();
  await card.click();
  await expect(card.getByTestId("quest-criteria")).toHaveText("Under 100 words");
  await expect(card.getByTestId("quest-artifact")).toHaveCount(1);
  await expect(card.getByTestId("quest-open-approvals")).toContainText("still need their own approval");
  await card.getByTestId("artifact-view").click();
  await expect(card.getByTestId("artifact-content")).not.toBeEmpty();
  await expect(card.getByTestId("artifact-live-changed")).toHaveCount(0);
  await card.screenshot({ path: "test-results/quest-review-card.png" });

  // no reason, no rejection
  await card.getByTestId("reject-btn").click();
  await expect(page.getByText("Give a reason first")).toBeVisible();
  await expect(card).toBeVisible();

  await card.getByTestId("decision-note").fill("Too long");
  await card.getByTestId("reject-btn").click();
  const flag = page.locator('[data-testid="inbox-item"][data-kind="external_action"]', { has: page.getByTestId("artifact-rejected-flag") }).filter({ hasText: "Too long" });
  await expect(flag).toBeVisible();
  await flag.screenshot({ path: "test-results/quest-flagged-action.png" });

  // the rework lands on a new card; a stray `a` is not needed, the button says what it does
  await expect(card).toBeVisible();
  await card.click();
  await card.getByTestId("approve-btn").click();
  await expect(card).toHaveCount(0);

  const task = (await (await request.get(`/api/companies/${company.id}/tasks/${taskId}`)).json()) as { state: string; reviews: Array<{ verdict: string; reason: string | null }>; artifacts: unknown[]; pendingApprovals: string[] };
  expect(task.state).toBe("done");
  expect(task.reviews.map((r) => [r.verdict, r.reason])).toEqual([["rejected", "Too long"], ["accepted", null]]);
  expect(task.artifacts).toHaveLength(2);
  expect(task.pendingApprovals).toHaveLength(1); // accepted work approved nothing
  await expect(flag).toBeVisible();
});

test("the review card shows a shared image input as a same-origin thumbnail that enlarges; a private one shows its hash only", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const h = await headers(request);
  // a real, readable PNG to stand in for a scanned form
  await page.setContent('<div id="f" style="width:300px;height:200px;background:#fff;color:#000;font:20px sans-serif;padding:12px">Intake form<br>Name: ____</div>');
  const scan = await page.locator("#f").screenshot();
  const scanSha = createHash("sha256").update(scan).digest("hex");
  const privateSha = "ab".repeat(32);

  const slug = `qimg-review-${Date.now()}`;
  const company = (await (await request.post("/api/companies", { headers: h, data: { slug, name: `Review ${slug}`, mission: "" } })).json()) as { id: string };
  const hero = (await (await request.post(`/api/companies/${company.id}/employees`, { headers: h, data: { name: "Ivo", role: "Clerk", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } } })).json()) as { id: string };
  const stored = await request.post(`/api/companies/${company.id}/inputs/blob`, { headers: { ...h, "content-type": "image/png" }, data: scan });
  expect(stored.status()).toBe(201);
  const created = await request.post(`/api/companies/${company.id}/tasks`, {
    headers: h,
    data: {
      title: "Digitize the scan",
      spec: "List the empty fields.",
      priority: "high",
      assigneeId: hero.id,
      acceptanceCriteria: "Every field listed",
      inputs: [
        { scope: "shared", kind: "image", label: "Scan", mediaType: "image/png", sha256: scanSha, bytes: scan.byteLength },
        { scope: "private", kind: "image", label: "ID card", mediaType: "image/png", sha256: privateSha, bytes: 1234 },
      ],
    },
  });
  expect(created.status()).toBe(201);
  const taskId = ((await created.json()) as { id: string }).id;

  await page.goto("/");
  await openPanels(page);
  const card = page.locator('[data-testid="inbox-item"][data-kind="decision"]', { hasText: "Review: Digitize the scan" });
  await expect(card).toBeVisible();
  await card.click();
  const images = card.getByTestId("quest-image-input");
  await expect(images).toHaveCount(2);
  await expect(images.nth(0)).toContainText(`Scan shared image · image/png · ${scan.byteLength} bytes · sha256 ${scanSha.slice(0, 12)}`);
  await expect(images.nth(1)).toContainText(`ID card private image · image/png · 1234 bytes · sha256 ${privateSha.slice(0, 12)}`);
  await expect(images.nth(1)).toContainText("never uploaded");
  await expect(card.getByTestId("quest-artifact")).not.toHaveCount(0); // next to the run's artifacts

  // only the shared image has a thumbnail, loaded from the store, same origin, as its detected type
  const thumb = card.getByTestId("quest-image-thumb");
  await expect(thumb).toHaveCount(1);
  const img = thumb.locator("img");
  const src = await img.getAttribute("src");
  expect(src).toBe(`/api/companies/${company.id}/inputs/blob/${scanSha}`);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
  const served = await request.get(src!);
  expect(served.headers()["content-type"]).toBe("image/png");
  expect(served.headers()["x-content-type-options"]).toBe("nosniff");
  expect(served.headers()["cross-origin-resource-policy"]).toBe("same-origin");
  expect(Buffer.from(await served.body()).equals(scan)).toBe(true);
  await expect(card.getByTestId("quest-image-missing")).toHaveCount(0);
  await card.screenshot({ path: "test-results/quest-review-image.png" });

  // click to enlarge: a modal, so the inbox keys are off while it is open
  await thumb.click();
  const zoom = page.getByTestId("quest-image-zoom");
  await expect(zoom).toBeVisible();
  await expect(zoom.getByTestId("quest-image-full")).toHaveAttribute("src", src!);
  await expect.poll(() => zoom.getByTestId("quest-image-full").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.screenshot({ path: "test-results/quest-review-image-zoom.png" });
  await page.keyboard.press("a");
  await expect(card).toBeVisible(); // `a` did not accept behind the dialog
  // Esc closes the dialog only, hands focus back to the thumbnail, and leaves the inbox open
  await page.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
  await expect(thumb).toBeFocused();
  await expect(page.getByTestId("inbox")).toBeVisible();

  await card.getByTestId("approve-btn").click();
  await expect(card).toHaveCount(0);
  const task = (await (await request.get(`/api/companies/${company.id}/tasks/${taskId}`)).json()) as { state: string };
  expect(task.state).toBe("done");
});
