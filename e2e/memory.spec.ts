// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// M2: the Memory tab shows an approved decision and the one it superseded (decided by the owner in the
// inbox), claims link to their immutable source, and "why did we decide X?" finds the chain.
import { expect, test, type APIRequestContext } from "@playwright/test";

async function headers(request: APIRequestContext): Promise<Record<string, string>> {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  return { "x-covenant-token": token, "content-type": "application/json" };
}

test("Memory tab: approved + superseded decision, claim → source, why-search", async ({ page, request }) => {
  const h = await headers(request);
  const companies = (await (await request.get("/api/companies")).json()) as Array<{ id: string; slug: string }>;
  const cid = companies.find((c) => c.slug === "lumen-ads")!.id;
  const post = async (path: string, data: unknown) => {
    const r = await request.post(`/api/companies/${cid}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };

  const src = await post("/memory/sources", { kind: "file", title: "kopi-senja-brief.md", content: "Kopi Senja brief.\nBudget split: Meta 60%, Google 40%." });
  // a claim whose quote is not verbatim is rejected
  const bad = await request.post(`/api/companies/${cid}/memory/claims`, { headers: h, data: { text: "x", sourceId: src.id, quote: "Meta 70%" } });
  expect(bad.status()).toBe(422);
  const claim = await post("/memory/claims", { text: "Meta gets most of the budget", sourceId: src.id, quote: "Meta 60%, Google 40%" });
  const a = await post("/memory/decisions", { title: "Ad budget split", selectedOption: "Meta 60 / Google 40", rationale: `Audience is on Instagram. sha256 ${src.contentHash}`, evidence: [{ recordId: claim.id }], dissent: [{ by: "Astra", note: "Search intent converts better" }] });
  const ok = await request.post(`/api/companies/${cid}/approvals/${a.approval.id}/approve`, { headers: h, data: {} });
  expect(ok.ok()).toBe(true);
  await post("/memory/decisions", { title: "Ad budget split v2", selectedOption: "Meta 50 / Google 50", rationale: "Week 1 CPL on Google was lower", supersedesId: a.decision.id });

  // the owner approves the superseding decision in the inbox UI
  await page.goto("/");
  await openPanels(page);
  const item = page.getByTestId("inbox-item").filter({ hasText: "Decision: Ad budget split v2" });
  await item.click();
  await item.getByTestId("approve-btn").click();
  await expect(page.getByTestId("inbox-item").filter({ hasText: "Decision: Ad budget split v2" })).toHaveCount(0);

  await page.getByTestId("tab-memory").click();
  const panel = page.getByTestId("memory-panel");
  await expect(panel).toBeVisible();
  const approved = panel.getByTestId("memory-active").locator('[data-testid="memory-decision"][data-title="Ad budget split v2"]');
  await expect(approved).toHaveAttribute("data-status", "approved");
  await expect(approved).toContainText("Supersedes: Ad budget split");
  const old = panel.getByTestId("memory-history").locator('[data-testid="memory-decision"][data-title="Ad budget split"]');
  await expect(old).toHaveAttribute("data-status", "superseded");
  await expect(old).toContainText("Superseded by: Ad budget split v2");
  await expect(old).toContainText("Dissent: Astra");

  await panel.getByTestId("claim-source-link").first().click();
  await expect(panel.getByTestId("memory-source")).toContainText("Budget split: Meta 60%, Google 40%.");

  await panel.getByTestId("memory-search").fill("why did we decide the budget split?");
  await panel.getByTestId("memory-search-btn").click();
  const answer = panel.getByTestId("memory-answer").getByTestId("memory-decision");
  await expect(answer).toHaveCount(2);
  await expect(answer.first()).toHaveAttribute("data-status", "approved");
  await expect(answer.nth(1)).toHaveAttribute("data-status", "superseded");
  await page.screenshot({ path: "artifacts/memory.png" });

  await page.setViewportSize({ width: 320, height: 844 });
  const sourceHash = panel.getByTestId("memory-source").getByText(`sha256 ${src.contentHash} (immutable)`);
  await expect(sourceHash).toBeVisible();
  for (const block of [panel, old, sourceHash]) {
    expect(await block.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
  await page.setViewportSize({ width: 1720, height: 960 });
  await page.getByTestId("tab-hall").click();
  await expect(page.getByTestId("memory-panel")).toHaveCount(0);
});
