// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openPanels } from "./openPanels.js";
//
// The owner posts a quest from the questboard: contract fields reach the API, the tool scope can only narrow the hero's
// allowlist, and a private input sends its label and hash but never its text.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FORM_OUTPUT_SCHEMA, FORM_QUEST_CRITERIA, FORM_QUEST_SPEC } from "@covenant-hq/core";
import { expect, test, type APIRequestContext } from "@playwright/test";

async function headers(request: APIRequestContext) {
  const { token } = (await (await request.get("/api/session")).json()) as { token: string };
  return { "x-covenant-token": token };
}

const SECRET = "Q3 margin target is 41 percent";

test("owner posts a quest with criteria, a narrowed tool scope and shared + private inputs", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const h = await headers(request);
  const slug = `qform-${Date.now()}`;
  const name = `QForm ${slug}`;
  const company = (await (await request.post("/api/companies", { headers: h, data: { slug, name, mission: "" } })).json()) as { id: string };
  await request.post(`/api/companies/${company.id}/employees`, { headers: h, data: { name: "Ivo", role: "Analyst", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" }, toolAllowlist: ["memory.search", "workspace.write"] } });

  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/companies/${company.id}/tasks`)) sent.push(r.postData() ?? "");
  });

  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(name) }).first().click();

  const open = page.getByTestId("new-quest");
  await open.click();
  const modal = page.getByTestId("quest-modal");
  await expect(modal).toBeVisible();
  await expect(modal).toBeFocused();
  await expect(page.getByTestId("quest-submit")).toBeDisabled();

  // Esc closes and hands focus back to the button that opened it
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(open).toBeFocused();

  // over an open hero drawer, Esc closes only the quest form (the topmost dialog), not the drawer under it
  const drawer = page.getByTestId("employee-drawer");
  await page.getByTestId("sprite-Ivo").click();
  await expect(drawer).toBeVisible();
  await open.click();
  await expect(modal).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await page.getByRole("button", { name: "Close panel" }).click();
  await expect(drawer).toHaveCount(0);
  await open.click();

  await page.getByTestId("quest-title").fill("Margin memo");
  await page.getByTestId("quest-spec").fill("One page on Q3 margin.");
  await page.getByTestId("quest-criteria").fill("Cites the target");
  const priority = modal.getByTestId("quest-priority");
  await expect(priority).toHaveCSS("appearance", "base-select", { timeout: 2_000 });
  await priority.press("Space");
  await expect(modal.locator("select:open")).toHaveCount(1);
  await page.screenshot({ path: "test-results/quest-dropdown-desktop.png" });
  await page.keyboard.press("Escape");
  await expect(modal.locator("select:open")).toHaveCount(0);
  await expect(priority).toBeFocused();
  await priority.press("Space");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(priority).toHaveValue("high");
  await page.getByTestId("quest-cap").fill("0");
  await expect(page.getByTestId("quest-submit")).toBeDisabled();
  await page.getByTestId("quest-cap").fill("");

  await page.getByTestId("quest-limit-tools").check();
  const tools = page.getByTestId("quest-tools");
  await expect(tools.getByRole("checkbox")).toHaveCount(2); // only the hero's own tools are offered
  await tools.getByRole("checkbox", { name: "memory.search" }).check();

  await page.getByTestId("quest-add-input").click();
  await page.getByLabel("Input 1 label").fill("Brief");
  await page.getByLabel("Input 1 content").fill("Audience: board");
  await page.getByTestId("quest-add-input").click();
  await expect(page.getByTestId("quest-submit")).toBeDisabled(); // an empty input blocks posting
  await page.getByLabel("Input 2 scope").selectOption("private");
  await page.getByLabel("Input 2 label").fill("Target");
  await page.getByLabel("Input 2 content").fill(`  ${SECRET}\n`); // hashed trimmed, like a shared input's text
  await modal.screenshot({ path: "test-results/quest-form.png" });

  await page.getByTestId("quest-submit").click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId("task-Margin memo")).toBeVisible();

  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(SECRET);
  const tasks = (await (await request.get(`/api/companies/${company.id}/tasks`)).json()) as Array<{ id: string; title: string }>;
  const id = tasks.find((t) => t.title === "Margin memo")!.id;
  const task = (await (await request.get(`/api/companies/${company.id}/tasks/${id}`)).json()) as { reviewMode: string; priority: string; acceptanceCriteria: string; allowedTools: string[] | null; assigneeId: string; inputs: Array<Record<string, unknown>> };
  expect(task).toMatchObject({ reviewMode: "human", priority: "high", acceptanceCriteria: "Cites the target", allowedTools: ["memory.search"] });
  expect(task.assigneeId).toBeTruthy();
  const shared = task.inputs.find((i) => i.label === "Brief")!;
  const priv = task.inputs.find((i) => i.label === "Target")!;
  expect(shared).toMatchObject({ scope: "shared", content: "Audience: board" });
  expect(priv).toMatchObject({ scope: "private", sha256: createHash("sha256").update(SECRET).digest("hex") });
  expect(JSON.stringify(task)).not.toContain(SECRET);

  // posting the same quest again keeps the original and says so
  await open.click();
  await page.getByTestId("quest-title").fill("Margin memo");
  await page.getByTestId("quest-spec").fill("One page on Q3 margin.");
  await page.getByTestId("quest-submit").click();
  await expect(page.getByTestId("quest-notice")).toContainText("already on the board");
  await expect(page.getByTestId("quest-modal")).toBeVisible();
});

test("a guild with no heroes cannot post a quest", async ({ page, request }) => {
  const h = await headers(request);
  const slug = `qempty-${Date.now()}`;
  await request.post("/api/companies", { headers: h, data: { slug, name: `QEmpty ${slug}`, mission: "" } });
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(`QEmpty ${slug}`) }).first().click();
  await page.getByTestId("new-quest").click();
  await expect(page.getByTestId("quest-no-celestials")).toBeVisible();
  await expect(page.getByTestId("quest-submit")).toHaveCount(0);
});

// A valid 1×1 PNG with a marker after IEND (browsers ignore trailing bytes), so the private image's bytes are recognisable.
const PRIVATE_MARKER = "PRIVATE-SCAN-BYTES";
const PRIVATE_PNG = Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"), Buffer.from(PRIVATE_MARKER)]);

test("an image input: a shared one is uploaded as raw bytes, a private one never leaves the browser, SVG is refused", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const h = await headers(request);
  const slug = `qimg-${Date.now()}`;
  const name = `QImg ${slug}`;
  const company = (await (await request.post("/api/companies", { headers: h, data: { slug, name, mission: "" } })).json()) as { id: string };
  await request.post(`/api/companies/${company.id}/employees`, { headers: h, data: { name: "Ivo", role: "Clerk", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" } } });

  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(name) }).first().click();
  // a real PNG to stand in for a scanned form: a capture of the guild hall
  const shared = await page.screenshot({ clip: { x: 300, y: 200, width: 320, height: 240 } });

  // Playwright cannot read a Blob request body, so the page's own fetch records every body it sends, whatever its type.
  // Every non-GET request Playwright sees must also be in that record, so nothing can go around it.
  const seen: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") seen.push(r.url());
  });
  await page.evaluate(() => {
    const w = window as unknown as { __sent: Array<{ url: string; method: string; b64: string }>; fetch: typeof fetch };
    w.__sent = [];
    const orig = w.fetch.bind(window);
    w.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body;
      const bytes = body == null ? new Uint8Array() : typeof body === "string" ? new TextEncoder().encode(body) : body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : null;
      if (!bytes) throw new Error("test recorder: unexpected body type");
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      w.__sent.push({ url: String(input instanceof Request ? input.url : input), method: init?.method ?? "GET", b64: btoa(bin) });
      return orig(input, init);
    };
  });
  const sent = async () => (await page.evaluate(() => (window as unknown as { __sent: Array<{ url: string; method: string; b64: string }> }).__sent)).filter((r) => r.method !== "GET").map((r) => ({ url: new URL(r.url, "http://x").pathname, body: Buffer.from(r.b64, "base64") }));

  await page.getByTestId("new-quest").click();
  const modal = page.getByTestId("quest-modal");
  await page.getByTestId("quest-title").fill("Read the intake form");
  await page.getByTestId("quest-spec").fill("List the empty fields.");

  await page.getByTestId("quest-add-input").click();
  await page.getByLabel("Input 1 kind").selectOption("image");
  await page.getByLabel("Input 1 label").fill("Scan");
  await expect(page.getByTestId("quest-submit")).toBeDisabled(); // no image picked yet
  await page.getByLabel("Input 1 image").setInputFiles({ name: "form.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
  await expect(modal.getByText("Only PNG, JPEG or WebP images (SVG is not accepted).")).toBeVisible();
  await expect(page.getByTestId("quest-submit")).toBeDisabled();
  // the type comes from the bytes: a PNG named .jpg is still a PNG
  await page.getByLabel("Input 1 image").setInputFiles({ name: "form.jpg", mimeType: "image/jpeg", buffer: shared });
  await expect(page.getByTestId("quest-input-0-preview")).toBeVisible();
  await expect(modal.getByText(/^image\/png, \d+ KiB/)).toBeVisible();

  await page.getByTestId("quest-add-input").click();
  await page.getByLabel("Input 2 scope").selectOption("private");
  await page.getByLabel("Input 2 kind").selectOption("image");
  await page.getByLabel("Input 2 label").fill("ID card");
  await page.getByLabel("Input 2 image").setInputFiles({ name: "id.png", mimeType: "image/png", buffer: PRIVATE_PNG });
  await expect(page.getByTestId("quest-input-1-preview")).toBeVisible();
  await expect(modal.getByText(/This image stays in your browser/)).toBeVisible();
  await modal.screenshot({ path: "test-results/quest-form-image.png" });

  await page.getByTestId("quest-submit").click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId("task-Read the intake form")).toBeVisible();

  // exactly one upload: the shared image's raw bytes
  const bodies = await sent();
  expect(bodies.length).toBe(seen.length);
  const uploads = bodies.filter((b) => b.url === `/api/companies/${company.id}/inputs/blob`);
  expect(uploads).toHaveLength(1);
  expect(uploads[0]!.body.equals(shared)).toBe(true);
  // the private image's bytes are in no request at all
  for (const b of bodies) expect(b.body.includes(PRIVATE_MARKER)).toBe(false);
  const post = JSON.parse(bodies.find((b) => b.url === `/api/companies/${company.id}/tasks`)!.body.toString("utf8")) as { inputs: unknown[] };
  expect(post.inputs).toEqual([
    { scope: "shared", kind: "image", label: "Scan", mediaType: "image/png", sha256: createHash("sha256").update(shared).digest("hex"), bytes: shared.byteLength },
    { scope: "private", kind: "image", label: "ID card", mediaType: "image/png", sha256: createHash("sha256").update(PRIVATE_PNG).digest("hex"), bytes: PRIVATE_PNG.byteLength },
  ]);

  // the owner can view the shared one, as its detected type only
  const img = await request.get(`/api/companies/${company.id}/inputs/blob/${createHash("sha256").update(shared).digest("hex")}`);
  expect(img.status()).toBe(200);
  expect(img.headers()["content-type"]).toBe("image/png");
  expect(img.headers()["x-content-type-options"]).toBe("nosniff");
  expect((await img.body()).equals(shared)).toBe(true);
  expect((await request.get(`/api/companies/${company.id}/inputs/blob/${createHash("sha256").update(PRIVATE_PNG).digest("hex")}`)).status()).toBe(404);
});

test("a form quest from the questboard: image, expected field count, strips and review reach the API as the demo script sends them", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const h = await headers(request);
  const slug = `qformread-${Date.now()}`;
  const name = `QFormRead ${slug}`;
  const company = (await (await request.post("/api/companies", { headers: h, data: { slug, name, mission: "" } })).json()) as { id: string };
  await request.post(`/api/companies/${company.id}/employees`, { headers: h, data: { name: "Ines", role: "Records clerk", persona: { voice: "a", values: "b", dont: "c" }, sprite: { shirt: "#111111", hair: "#222222", skin: "#333333" }, toolAllowlist: ["workspace.write"] } });
  const png = readFileSync("docs/spark/demo/demo_intake.png");

  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/companies/${company.id}/tasks`)) sent.push(r.postData() ?? "");
  });
  await page.goto("/");
  await openPanels(page);
  await page.getByTestId("workspace-trigger").click();
  await page.getByTestId("workspace-modal").getByRole("button", { name: new RegExp(name) }).first().click();
  await page.getByTestId("new-quest").click();
  const modal = page.getByTestId("quest-modal");
  await page.getByTestId("quest-title").fill("Digitize demo_intake.png");

  // turning it on fills the standard wording, sets human review and adds an image input for the form
  await page.getByTestId("quest-form-mode").check();
  await expect(modal.getByTestId("quest-spec")).toHaveValue(FORM_QUEST_SPEC);
  await expect(modal.getByTestId("quest-criteria")).toHaveValue(FORM_QUEST_CRITERIA);
  await expect(modal.getByTestId("quest-review")).toHaveValue("human");
  await expect(page.getByLabel("Input 1 kind")).toHaveValue("image");
  await expect(page.getByTestId("quest-submit")).toBeDisabled(); // no image yet
  // turning it off takes back the empty image input it added; on again adds it again
  await page.getByTestId("quest-form-mode").uncheck();
  await expect(page.getByTestId("quest-input-0")).toHaveCount(0);
  await page.getByTestId("quest-form-mode").check();
  await expect(page.getByLabel("Input 1 kind")).toHaveValue("image");
  const chooseImage = modal.getByLabel(/Input 1 image.*Choose image/);
  await expect(chooseImage).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 390, height: 844 });
  const submit = modal.getByTestId("quest-submit");
  await expect(submit).toBeInViewport({ ratio: 1 });
  await modal.getByTestId("quest-form-tiles").click();
  await expect(modal.locator("select:open")).toHaveCount(1);
  await page.screenshot({ path: "test-results/quest-dropdown-mobile.png" });
  await page.keyboard.press("Escape");
  await chooseImage.focus();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Enter")]);
  const longName = `intake-${"f".repeat(100)}.png`;
  await chooser.setFiles({ name: longName, mimeType: "image/png", buffer: png });
  const card = modal.getByTestId("quest-input-0");
  const filename = card.getByText(longName, { exact: true });
  await expect(filename).toBeVisible();
  expect(await filename.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await card.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport({ ratio: 1 });
  const replaceImage = modal.getByLabel(/Input 1 image.*Replace image/);
  const [replacement] = await Promise.all([page.waitForEvent("filechooser"), replaceImage.click()]);
  await replacement.setFiles({ name: "demo_intake.png", mimeType: "image/png", buffer: png });
  await expect(filename).toHaveCount(0);
  await card.scrollIntoViewIfNeeded();
  await modal.screenshot({ path: "test-results/quest-form-read-mobile.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByLabel("Input 1 label")).toHaveValue("demo_intake.png"); // the file's name, which names the output too
  await expect(page.getByTestId("quest-form-path")).toHaveAttribute("placeholder", "forms/demo_intake.json");
  // a path the server would refuse is refused here, with the server's reason
  await page.getByTestId("quest-form-path").fill("forms/_draft.json");
  await expect(modal.getByText(/Refused: path has a refused segment/)).toBeVisible();
  await expect(page.getByTestId("quest-submit")).toBeDisabled();
  await page.getByTestId("quest-form-path").fill("");

  // the form's rules are said before posting
  await page.getByTestId("quest-form-expected").fill("0");
  await expect(page.getByTestId("quest-submit")).toBeDisabled();
  await page.getByTestId("quest-form-expected").fill("14");
  await page.getByTestId("quest-limit-tools").check();
  await expect(page.getByTestId("quest-form-problem")).toContainText("workspace.write");
  await expect(page.getByTestId("quest-submit")).toBeDisabled();
  await page.getByTestId("quest-tools").getByRole("checkbox", { name: "workspace.write" }).check();
  await expect(page.getByTestId("quest-form-problem")).toHaveCount(0);
  await page.getByTestId("quest-add-input").click();
  await page.getByLabel("Input 2 kind").selectOption("image");
  await expect(page.getByTestId("quest-form-problem")).toContainText("exactly one image input");
  await page.getByRole("button", { name: "Remove input 2" }).click();
  await expect(page.getByTestId("quest-form-tiles")).toHaveValue("2");
  await page.setViewportSize({ width: 1440, height: 960 });
  await modal.evaluate((el) => el.querySelector(".quest-body")?.scrollTo(0, 0));
  await modal.screenshot({ path: "test-results/quest-form-read.png" });

  await page.getByTestId("quest-submit").click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId("task-Digitize demo_intake.png")).toBeVisible();

  expect(sent).toHaveLength(1);
  const body = JSON.parse(sent[0]!) as Record<string, unknown>;
  expect(body).toMatchObject({ spec: FORM_QUEST_SPEC, acceptanceCriteria: FORM_QUEST_CRITERIA, reviewMode: "human", allowedTools: ["workspace.write"], outputSchema: FORM_OUTPUT_SCHEMA, outputPath: "forms/demo_intake.json", expectedFields: 14, extractionTiles: 2, tokenCap: null });
  expect(body.inputs).toEqual([{ scope: "shared", kind: "image", label: "demo_intake.png", mediaType: "image/png", sha256: createHash("sha256").update(png).digest("hex"), bytes: png.byteLength }]);
  const tasks = (await (await request.get(`/api/companies/${company.id}/tasks`)).json()) as Array<{ id: string; title: string }>;
  const id = tasks.find((t) => t.title === "Digitize demo_intake.png")!.id;
  const task = (await (await request.get(`/api/companies/${company.id}/tasks/${id}`)).json()) as Record<string, unknown>;
  // the host's own defaults for a form read from an image: the form cap, the strips, the count
  expect(task).toMatchObject({ outputPath: "forms/demo_intake.json", expectedFields: 14, extractionTiles: 2, tokenCap: 40_000, reviewMode: "human" });
});
