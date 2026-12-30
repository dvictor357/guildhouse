// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// M3b in the real UI. The e2e server runs the mock adapter, which cannot hold an answer to a schema, so these specs take a
// real review card and give it the structured-output check the local transport would attach (the server side is covered
// by apps/server/src/structured.test.ts). What is checked here is how the card shows it: text only, first on the card.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function headers(request: APIRequestContext) {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  return { "x-covenant-token": token };
}

/** A real quest on the mock, whose review card the page then sees with `structuredOutput` added to its payload. */
async function cardWith(page: Page, request: APIRequestContext, title: string, structuredOutput: Record<string, unknown>) {
  const h = await headers(request);
  const slug = `struct-${Date.now()}`;
  const company = (await (await request.post("/api/companies", { headers: h, data: { slug, name: `Struct ${slug}`, mission: "" } })).json()) as { id: string };
  const hero = (await (await request.post(`/api/companies/${company.id}/employees`, { headers: h, data: { name: "Ines", role: "Records clerk", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } } })).json()) as { id: string };
  const created = await request.post(`/api/companies/${company.id}/tasks`, { headers: h, data: { title, spec: "Read the form.", priority: "high", assigneeId: hero.id, acceptanceCriteria: "Every field listed" } });
  expect(created.status()).toBe(201);
  await page.route("**/api/inbox", async (route) => {
    const res = await route.fetch();
    const items = (await res.json()) as Array<{ payload: Record<string, unknown> }>;
    for (const it of items) if (it.payload.type === "quest_review" && String(it.payload.title) === `Review: ${title}`) it.payload.structuredOutput = structuredOutput;
    await route.fulfill({ response: res, json: items });
  });
  await page.goto("/");
  await openPanels(page);
  const card = page.locator('[data-testid="inbox-item"][data-kind="decision"]', { hasText: `Review: ${title}` });
  await expect(card).toBeVisible();
  await card.click();
  return card;
}

test("invalid structured output: the card says the output did not match the schema and that no file was written", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = await cardWith(page, request, "Digitize form (invalid)", { path: "forms/form_a.json", valid: false, note: "output did not match schema: the reply is not JSON (Unexpected token)", written: false, issues: ["the reply is not JSON"] });
  const evidence = card.getByTestId("quest-evidence");
  await expect(evidence.getByTestId("quest-output-invalid")).toHaveText("output did not match schema: the reply is not JSON (Unexpected token) No file was written to forms/form_a.json; the raw reply is attached as a .md artifact.");
  await expect(evidence.getByTestId("quest-output-written")).toHaveCount(0);
  // first on the card, above the criteria
  const first = await evidence.locator(":scope > *").first().getAttribute("data-testid");
  expect(first).toBe("quest-structured");
  await card.screenshot({ path: "test-results/quest-structured-invalid.png" });
});

test("valid structured output: the card says the host wrote the file from the model's output", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = await cardWith(page, request, "Digitize form (written)", { path: "forms/form_a.json", valid: true, note: null, written: true, issues: [] });
  await expect(card.getByTestId("quest-output-written")).toHaveText("forms/form_a.json was written by the host from the model's output (not by a model tool call).");
  await expect(card.getByTestId("quest-output-invalid")).toHaveCount(0);
});

test("model text on the card is shown as text, never as markup", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = await cardWith(page, request, "Digitize form (markup)", { path: "forms/<b>x</b>.json", valid: false, note: 'output did not match schema: $.fields[0].label: "<img src=x onerror=alert(1)>" is not one of "a"', written: false, issues: [] });
  await expect(card.getByTestId("quest-output-invalid")).toContainText("<img src=x onerror=alert(1)>");
  await expect(card.locator("img[src=x]")).toHaveCount(0);
  await expect(card.getByTestId("quest-evidence").locator("b")).toHaveCount(0);
});

test("verify flags: fields whose two readings differ are listed first on the card, with both readings", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const flagged = [
    { index: 1, label: "Email", pass1: { value: "dalen.q@example.test", empty: false }, pass2: { value: "dalen.g@example.test", empty: false }, reason: "the two readings differ" },
    { index: 2, label: "Allergies", pass1: { value: "", empty: true }, pass2: { value: "Penicillin", empty: false }, reason: "written as blank; the re-read found a value" },
    { index: 3, label: "Phone", pass1: { value: "555-0100", empty: false }, pass2: null, reason: "not re-read: the re-read was not a reading" },
  ];
  const card = await cardWith(page, request, "Digitize form (flagged)", { path: "forms/form_a.json", valid: true, note: null, written: true, issues: [], verify: { checked: 9, calls: 10, skipped: null, flagged, flaggedTotal: 3 } });
  const evidence = card.getByTestId("quest-evidence");
  const box = evidence.getByTestId("quest-flagged");
  await expect(box).toContainText("3 fields need a human check");
  const rows = box.getByTestId("quest-flagged-field");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toHaveText('Email: written "dalen.q@example.test" · re-read "dalen.g@example.test" (the two readings differ)');
  await expect(rows.nth(1)).toHaveText('Allergies: written (blank) · re-read "Penicillin" (written as blank; the re-read found a value)');
  await expect(rows.nth(2)).toHaveText('Phone: written "555-0100" · re-read (no reading) (not re-read: the re-read was not a reading)');
  // first thing on the card, before the criteria and the artifacts
  expect(await evidence.locator(":scope > *").first().getAttribute("data-testid")).toBe("quest-structured");
  expect(await evidence.getByTestId("quest-structured").locator(":scope > *").first().getAttribute("data-testid")).toBe("quest-flagged");
  await expect(card.getByTestId("quest-output-written")).toHaveText("forms/form_a.json was written by the host from the model's output (not by a model tool call).");
  await card.screenshot({ path: "test-results/quest-structured-flagged.png" });
});

test("verify all agree, and verify skipped: the card says which", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const ok = await cardWith(page, request, "Digitize form (agree)", { path: "f.json", valid: true, note: null, written: true, issues: [], verify: { checked: 10, calls: 10, skipped: null, flagged: [], flaggedTotal: 0 } });
  await expect(ok.getByTestId("quest-output-written")).toContainText("Verify pass: 10 fields checked, both readings agree.");
  await expect(ok.getByTestId("quest-flagged")).toHaveCount(0);
  await page.unrouteAll();
  const skipped = await cardWith(page, request, "Digitize form (skipped)", { path: "f.json", valid: true, note: null, written: true, issues: [], verify: { checked: 0, calls: 0, skipped: "it would pass the task's token cap 900", flagged: [{ index: 0, label: "Name", pass1: { value: "A", empty: false }, pass2: null, reason: "not re-read: it would pass the task's token cap 900" }], flaggedTotal: 1 } });
  await expect(skipped.getByTestId("quest-verify-skipped")).toHaveText("Verify pass not run: it would pass the task's token cap 900. Every value is unchecked.");
  await expect(skipped.getByTestId("quest-flagged")).toContainText("1 field needs a human check");
});

test("M3c: a blank field's yes/no answer, labels without their colon, possibly incomplete first, invalid re-reads counted", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const flagged = [
    { index: 0, label: "Full Name::", labelDisplay: "Full Name", check: "value", pass1: { value: "Dalen Quil feathers", empty: false }, pass2: { value: "Dalen Quilfeather", empty: false }, reason: "the two readings differ" },
    { index: 6, label: "Emergency Contact:", labelDisplay: "Emergency Contact", check: "blank", pass1: { value: "", empty: true }, pass2: { written: "yes" }, reason: "written as blank; asked again, the model says something is written on that line" },
    // an older card: raw label only
    { index: 7, label: "Allergies:", pass1: { value: "", empty: true }, pass2: { value: "Penicillin", empty: false }, reason: "written as blank; the re-read found a value" },
  ];
  const card = await cardWith(page, request, "Digitize form (m3c)", { path: "forms/form_c.json", valid: true, note: null, written: true, issues: [], fields: { listed: 9, expected: 12, possiblyIncomplete: true }, verify: { checked: 7, calls: 9, skipped: null, flagged, flaggedTotal: 3, invalidRereads: 2 } });
  const structured = card.getByTestId("quest-structured");
  // possibly incomplete is the first thing on the card, above the flagged fields
  expect(await structured.locator(":scope > *").first().getAttribute("data-testid")).toBe("quest-incomplete");
  await expect(card.getByTestId("quest-incomplete")).toHaveText("Possibly incomplete: 9 of 12 expected fields listed. The missing fields were not guessed; check the form.");
  const rows = card.getByTestId("quest-flagged-field");
  await expect(rows.nth(0)).toHaveText('Full Name: written "Dalen Quil feathers" · re-read "Dalen Quilfeather" (the two readings differ)');
  await expect(rows.nth(1)).toHaveText("Emergency Contact: written (blank) · asked if anything is written yes (written as blank; asked again, the model says something is written on that line)");
  await expect(rows.nth(2)).toHaveText('Allergies: written (blank) · re-read "Penicillin" (written as blank; the re-read found a value)');
  await expect(card.getByTestId("quest-output-written")).toHaveText("forms/form_c.json was written by the host from the model's output (not by a model tool call). 9 fields listed (12 expected).");
  await expect(card.getByTestId("quest-verify-invalid")).toHaveText("2 re-reads only repeated a label or another field's value. Not flagged, and not checked either: see the verify artifact.");
  await card.screenshot({ path: "test-results/quest-structured-m3c.png" });
});

test("M3c: complete and agreeing, the card says how many fields were listed and checked, with no warnings", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = await cardWith(page, request, "Digitize form (m3c ok)", { path: "f.json", valid: true, note: null, written: true, issues: [], fields: { listed: 10, expected: null, possiblyIncomplete: false }, verify: { checked: 10, calls: 10, skipped: null, flagged: [], flaggedTotal: 0, invalidRereads: 0 } });
  await expect(card.getByTestId("quest-output-written")).toHaveText("f.json was written by the host from the model's output (not by a model tool call). 10 fields listed. Verify pass: 10 fields checked, both readings agree.");
  await expect(card.getByTestId("quest-incomplete")).toHaveCount(0);
  await expect(card.getByTestId("quest-verify-invalid")).toHaveCount(0);
});

test("M4: possibly extra fields, and every field as written with blanks, verify flags and strip conflicts marked on it", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fieldList = [
    { label: "Patient Name:", value: "Tamsin Orrell", empty: false },
    { label: "Email", value: "", empty: true },
    { label: "Phone", value: "555-0142", empty: false },
    { label: "9 Kettle Lane", value: "Marrowgate", empty: false },
  ];
  const flagged = [{ index: 2, label: "Phone", labelDisplay: "Phone", check: "value", pass1: { value: "555-0142", empty: false }, pass2: { value: "555-0147", empty: false }, reason: "the two readings differ" }];
  const conflicts = [{ label: "phone", a: { strip: 1, value: "", empty: true }, b: { strip: 2, value: "555-0142", empty: false }, rule: "non-blank beats blank", kept: 2 }];
  const card = await cardWith(page, request, "Digitize form (m4)", { path: "forms/demo.json", valid: true, note: null, written: true, issues: [], fields: { listed: 4, expected: 3, possiblyIncomplete: false, possiblyExtra: true }, fieldList, conflicts, verify: { checked: 3, calls: 4, skipped: null, flagged, flaggedTotal: 1, invalidRereads: 0 } });
  const structured = card.getByTestId("quest-structured");
  expect(await structured.locator(":scope > *").first().getAttribute("data-testid")).toBe("quest-extra");
  await expect(card.getByTestId("quest-extra")).toHaveText("Possibly extra fields: 4 listed, 3 expected. A value may have been read as a label; nothing was dropped. Check the form.");
  await expect(card.getByTestId("quest-incomplete")).toHaveCount(0);
  const list = card.getByTestId("quest-fields");
  await expect(list.locator("p").first()).toHaveText("4 fields as written · 1 blank · 1 read differently in two strips");
  const rows = list.getByTestId("quest-field");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toHaveText("Patient Name: Tamsin Orrell");
  await expect(rows.nth(1)).toHaveAttribute("data-blank", "true");
  await expect(rows.nth(1)).toHaveText("Email: blank");
  await expect(rows.nth(2)).toHaveAttribute("data-flagged", "true");
  await expect(rows.nth(2).getByTestId("quest-field-check")).toHaveText("check");
  await expect(rows.nth(2).getByTestId("quest-field-conflict")).toHaveText('Strips differ: strip 1 read (blank), strip 2 read "555-0142"; kept strip 2 (non-blank beats blank).');
  await expect(rows.nth(3)).toHaveAttribute("data-conflict", "false");
  await card.screenshot({ path: "test-results/quest-structured-m4.png" });
});
