// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// M4: the demo's click path (docs/spark/demo.md), end to end in the real UI, against e2e/fake-llama.mjs instead of
// llama-server. The Guildhouse under test runs the local transport with vision, so the quest goes through the real
// tiled extraction, merge, verify pass, review card, approval and Score memory; only the model's answers are scripted.
// What this cannot show is how well a real model reads the form: those runs are in docs/spark/m4-demo-run.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

/** The demo Guildhouse playwright.config.ts starts (DEMO_PORT there). */
const BASE = "http://127.0.0.1:4397";
const FAKE_LLAMA = "http://127.0.0.1:4398";
const SHOTS = "test-results/demo";
test.use({ baseURL: BASE });

test("demo: post the intake form, review it next to the image with its flags, approve, and ask Score why", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The setup script requires local vision to already be active; it does not enable a transport.
  const out = execFileSync("corepack", ["pnpm", "-s", "demo:form", `--base=${BASE}`, "--setup-only"], { encoding: "utf8" });
  const setup = JSON.parse(out.split("\n").find((l) => l.includes('"company"'))!) as { company: string; guild: string };
  const png = readFileSync("docs/spark/demo/demo_intake.png");
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(setup.guild) }).first().click();
  await page.getByTestId("new-quest").click();
  await page.getByTestId("quest-title").fill("Digitize demo_intake.png");
  await page.getByTestId("quest-form-mode").check();
  await page.getByLabel("Input 1 image").setInputFiles({ name: "demo_intake.png", mimeType: "image/png", buffer: png });
  await page.getByTestId("quest-form-expected").fill("14");
  await page.screenshot({ path: `${SHOTS}/0-new-form-quest.png` });
  expect((await request.post(`${FAKE_LLAMA}/hold-extraction`)).ok()).toBe(true);
  try {
    await page.getByTestId("quest-submit").click();
    await expect(page.getByTestId("quest-modal")).toHaveCount(0);
    const toggle = page.getByTestId("ledger-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    const progress = page.getByTestId("progress-Ines");
    await expect(progress).toHaveText("Reading strip 1/2…");
    await expect(progress).toBeVisible();
    await expect(page.getByTestId("timeline")).toContainText("Ines · Reading strip 1/2…");
    await page.getByTestId("sprite-Ines").click();
    await expect(page.getByTestId("panel-progress")).toHaveText("Reading strip 1/2…");
    await page.screenshot({ path: `${SHOTS}/0-live-progress.png`, animations: "disabled" });
  } finally {
    expect((await request.post(`${FAKE_LLAMA}/release-extraction`)).ok()).toBe(true);
  }
  await expect(page.getByTestId("panel-status")).toHaveText("waiting for owner");
  await expect(page.getByTestId("panel-progress")).toHaveCount(0);
  await expect(page.getByTestId("progress-Ines")).toHaveCount(0);
  await page.getByRole("button", { name: "Close panel" }).click();
  const tasks = (await (await request.get(`/api/companies/${setup.company}/tasks`)).json()) as Array<{ id: string; title: string }>;
  const posted = { company: setup.company, quest: tasks.find((t) => t.title === "Digitize demo_intake.png")!.id };
  await expect
    .poll(async () => ((await (await request.get(`/api/companies/${posted.company}/tasks/${posted.quest}`)).json()) as { state: string }).state, { timeout: 60_000 })
    .toBe("review");
  const quest = (await (await request.get(`/api/companies/${posted.company}/tasks/${posted.quest}`)).json()) as { tokenCap: number; stateReason: string; inputs: Array<{ sha256: string }> };
  expect(quest.tokenCap).toBe(40_000);
  expect(quest.inputs[0]!.sha256).toBe(createHash("sha256").update(png).digest("hex"));
  expect(quest.stateReason).toBe("waiting for owner review: 1 field read differently in two strips; 1 field needs a human check");

  // 2. the questboard
  const toggle = page.getByTestId("ledger-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const onBoard = page.getByTestId("task-Digitize demo_intake.png");
  await expect(onBoard).toHaveAttribute("data-state", "review");
  const log = page.getByTestId("timeline");
  await expect(log).toContainText("Ines · Reading strip 2/2…");
  await expect(log).toContainText("Ines · Merging fields from 2 strips…");
  await expect(log).toContainText("Ines · Verifying fields (14/14)…");
  await expect(log).not.toContainText(/Ines (thinking|working)/);
  await page.screenshot({ path: `${SHOTS}/1-questboard.png` });

  // 3. the review card: every field as written, blanks marked, the verify flag and the strip conflict on their fields
  const card = page.locator('[data-testid="inbox-item"][data-kind="decision"]', { hasText: "Review: Digitize demo_intake.png" });
  await card.click();
  await expect(card.getByTestId("quest-flagged")).toContainText("1 field needs a human check");
  const fields = card.getByTestId("quest-fields");
  await expect(fields.locator("p").first()).toHaveText("14 fields as written · 4 blank · 1 read differently in two strips");
  await expect(fields.getByTestId("quest-field")).toHaveCount(14);
  await expect(fields.locator('[data-testid="quest-field"][data-blank="true"]')).toHaveCount(4);
  await expect(fields.locator('[data-testid="quest-field"][data-flagged="true"]')).toHaveText(/^Allergies: Penicillin\s*check$/);
  await expect(fields.locator('[data-testid="quest-field"][data-conflict="true"]')).toHaveText(/^Emergency Phone: 555-0144\s*Strips differ: strip 1 read \(blank\), strip 2 read "555-0144"; kept strip 2 \(non-blank beats blank\)\.$/);
  await page.screenshot({ path: `${SHOTS}/2-review-card.png` });

  // 4. the image, with the field list beside it
  await card.getByTestId("quest-image-thumb").click();
  const zoom = page.getByTestId("quest-image-zoom");
  await expect(zoom.getByTestId("quest-image-full")).toBeVisible();
  await expect(zoom.getByTestId("quest-zoom-fields").getByTestId("quest-field")).toHaveCount(14);
  await page.screenshot({ path: `${SHOTS}/3-image-and-fields.png` });
  await page.getByTestId("quest-image-close").click();

  // 5. approve: the quest is done, and nothing is left in the inbox
  await card.getByTestId("approve-btn").click();
  await expect(card).toHaveCount(0);
  await expect(onBoard).toHaveAttribute("data-state", "done");
  await page.screenshot({ path: `${SHOTS}/4-approved-quest.png` });

  // 6. Score memory: why did we accept this form?
  await page.getByTestId("tab-memory").click();
  const panel = page.getByTestId("memory-panel");
  await panel.getByTestId("memory-search").fill("Why did we accept the demo_intake form?");
  await panel.getByTestId("memory-search-btn").click();
  const answer = panel.getByTestId("memory-answer").getByTestId("memory-decision");
  await expect(answer).toHaveCount(1);
  await expect(answer).toHaveAttribute("data-status", "approved");
  await expect(answer).toHaveAttribute("data-title", "Accept form demo_intake.png: Digitize demo_intake.png");
  await expect(answer).toContainText('verify pass: Allergies: written "Penicillin", pass 2 "Penicilin" (the two readings differ)');
  await expect(answer).toContainText('strip merge: Emergency Phone: strip 1 read (blank), strip 2 read "555-0144"; kept strip 2 (non-blank beats blank)');
  // the decision's evidence is the reviewed output file, by hash
  const task = (await (await request.get(`/api/companies/${posted.company}/tasks/${posted.quest}`)).json()) as { artifacts: Array<{ root: string; path: string; sha256: string }> };
  const file = task.artifacts.find((a) => a.root === "workspace" && a.path === "forms/demo_intake.json")!;
  await expect(answer).toContainText(`sha256:${file.sha256.slice(0, 10)}`);
  await expect(answer).toContainText(`Accept forms/demo_intake.json as written (sha256 ${file.sha256})`);
  await page.screenshot({ path: `${SHOTS}/5-score-why.png` });
});
