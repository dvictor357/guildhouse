// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2: a quest carries a scanned form to a local model. Upload is raw bytes checked by their first bytes; the store keeps
// them under their hash, read-only; a run re-checks them and is blocked, never sent without them, when they changed, when
// the transport would take them off this machine, or when the local model is not marked as reading images. "The model"
// is the in-process fake local server: this proves the host's wiring, not what MiniCPM-V would read.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { estimateImageTokens, fakeLocalServer, IMAGE_TOKEN_CEILING, MockAdapter, type FakeLocalTurn, type ImageAttachment, type RunPhaseEvent, type RunRequest, type RunResult } from "@covenant-hq/adapters";
import { CreateEmployeeSchema, MAX_IMAGE_BYTES } from "@covenant-hq/core";
import { FakeClock, type CompanyRepo } from "@covenant-hq/db";
import { createRuntime, type Runtime } from "./runtime.js";

const TOKEN = "t".repeat(64);
const HOST = "127.0.0.1:4317";
const limitPolicy = { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 1_000_000 };
const sprite = { shirt: "#123456", hair: "#000000", skin: "#c0a080" };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const tool = (name: string, args: unknown) => `\`\`\`covenant-tool\n${JSON.stringify({ tool: name, args })}\n\`\`\``;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("intake form: name, date of birth, allergies (blank)")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jfif body")]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x10, 0, 0, 0]), Buffer.from("WEBPVP8 body")]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const B64 = PNG.toString("base64");

const rts: Runtime[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(rts.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(join(d), 0o700);
    } catch {
      // gone already
    }
    rmSync(d, { recursive: true, force: true });
  }
});

/** Mock that records what each turn carried. Optionally pretends to send prompts to the cloud. */
class Recording extends MockAdapter {
  seen: Array<{ attachments: readonly ImageAttachment[]; prompt: string }> = [];
  constructor(private readonly egress: "none" | "cloud" = "none") {
    super({ now: () => Date.parse("2026-11-03T02:00:00.000Z") });
  }
  override capabilities() {
    return { ...super.capabilities(), dataEgress: this.egress };
  }
  override async run(req: RunRequest, onEvent: (e: RunPhaseEvent) => void, signal?: AbortSignal): Promise<RunResult> {
    this.seen.push({ attachments: req.attachments ?? [], prompt: req.prompt?.text ?? "" });
    const r = await super.run(req, onEvent, signal);
    return { ...r, output: "Read the form.", artifacts: [{ name: `${req.taskId}.md`, content: "Read the form." }], proposals: [] };
  }
}

function harness(opts: { transport?: "local"; env?: Record<string, string>; reply?: (t: FakeLocalTurn) => string; batching?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-img-"));
  dirs.push(dataDir);
  const server = fakeLocalServer({ models: ["minicpm-v"], reply: opts.reply ?? (() => "Empty fields: Allergies.") });
  const rt = createRuntime({
    dataDir,
    dbFile: ":memory:",
    clock: new FakeClock(),
    env: opts.transport ? { GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", GUILDHOUSE_LOCAL_MODEL: "minicpm-v", ...opts.env } : {},
    ...(opts.transport ? { transport: "local" as const, local: { fetch: server.fetch } } : {}),
    uiToken: TOKEN,
    allowedHosts: [HOST],
    log: () => {},
    orchestrator: { routing: false, batching: opts.batching ?? false },
  });
  rts.push(rt);
  const orch = rt.orchestrator;
  const raw = (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) => rt.app.request(`http://${HOST}/api${path}`, { method, headers: { host: HOST, "x-covenant-token": TOKEN, ...headers }, body });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await raw(method, path, body === undefined ? undefined : JSON.stringify(body), { "content-type": "application/json" });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any, text };
  };
  const repo: CompanyRepo = rt.store.forCompany(rt.store.createCompany({ slug: "co", name: "Co", mission: "", limitPolicy }).id);
  const cid = repo.companyId;
  const hero = (toolAllowlist: string[] = []) => repo.createEmployee(CreateEmployeeSchema.parse({ name: "Nia", role: "Clerk", persona: { voice: "v", values: "v", dont: "d" }, sprite, toolAllowlist }));
  const upload = async (bytes: Uint8Array, type = "image/png") => {
    const res = await raw("POST", `/companies/${cid}/inputs/blob`, new Uint8Array(bytes), { "content-type": type });
    return { status: res.status, json: (await res.json()) as any };
  };
  const imageInput = (bytes: Uint8Array = PNG, scope: "shared" | "private" = "shared", mediaType = "image/png") => ({ scope, kind: "image", label: "Intake form", mediaType, sha256: sha(bytes), bytes: bytes.byteLength });
  /** Post a quest while dispatch is held, so the test decides when it runs. */
  const quest = async (body: object) => {
    orch.usageLimitPause = { since: "", message: "held by the test" };
    const r = await call("POST", `/companies/${cid}/tasks`, { title: "Read the intake form", spec: "List the empty fields.", ...body });
    expect(r.status, r.text).toBe(201);
    return r.json as { id: string };
  };
  const go = async () => {
    orch.usageLimitPause = null;
    await orch.runUntilIdle();
  };
  const blob = (bytes: Uint8Array = PNG) => join(dataDir, "inputs", cid, sha(bytes));
  const everything = () => JSON.stringify(["events", "runs", "tasks", "approvals", "quest_inputs", "tool_calls"].map((t) => rt.store.db.sqlite.prepare(`SELECT * FROM ${t}`).all()));
  return { rt, orch, server, repo, cid, dataDir, raw, call, hero, upload, imageInput, quest, go, blob, everything };
}

describe("upload: raw bytes, checked by their first bytes, kept read-only under their hash", () => {
  it("stores PNG, JPEG and WebP once each, and refuses SVG, a lying type, an oversized file and an unknown guild", async () => {
    const h = harness();
    const png = await h.upload(PNG);
    expect(png).toEqual({ status: 201, json: { sha256: sha(PNG), bytes: PNG.byteLength, mediaType: "image/png", created: true } });
    expect(statSync(h.blob()).mode & 0o777).toBe(0o400);
    expect(readdirSync(join(h.dataDir, "inputs", h.cid))).toEqual([sha(PNG)]); // no temp file left behind
    expect((await h.upload(PNG)).json).toMatchObject({ created: false });
    expect((await h.upload(JPEG, "image/jpeg")).json).toMatchObject({ mediaType: "image/jpeg" });
    expect((await h.upload(WEBP, "image/webp")).json).toMatchObject({ mediaType: "image/webp" });

    const svg = await h.upload(SVG, "image/svg+xml");
    expect(svg.status).toBe(415);
    expect(svg.json.error).toMatch(/SVG and other types are refused/);
    const lying = await h.upload(PNG, "image/jpeg");
    expect(lying.status).toBe(415);
    expect(lying.json.error).toMatch(/does not match the bytes, which are image\/png/);
    expect((await h.upload(PNG, "application/octet-stream")).status).toBe(415);
    const big = await h.upload(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]));
    expect(big.status).toBe(413);
    expect((await h.raw("POST", "/companies/cmp_nope/inputs/blob", new Uint8Array(PNG), { "content-type": "image/png" })).status).toBe(404);
    expect((await h.rt.app.request(`http://${HOST}/api/companies/${h.cid}/inputs/blob`, { method: "POST", headers: { host: HOST, "content-type": "image/png" }, body: new Uint8Array(JPEG) })).status).toBe(401); // no UI token
    expect(readdirSync(join(h.dataDir, "inputs", h.cid)).sort()).toEqual([sha(PNG), sha(JPEG), sha(WEBP)].sort());
  });

  it("serves an image to the owner only as its detected type, with nosniff, and never inside the task JSON", async () => {
    const h = harness();
    const e = h.hero();
    await h.upload(PNG);
    const q = await h.quest({ assigneeId: e.id, inputs: [h.imageInput()] });
    const res = await h.raw("GET", `/companies/${h.cid}/inputs/blob/${sha(PNG)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toMatch(/sandbox/);
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await h.raw("GET", `/companies/${h.cid}/inputs/blob/${"0".repeat(64)}`)).status).toBe(404);
    expect((await h.raw("GET", `/companies/${h.cid}/inputs/blob/..%2F..%2Fsecret`)).status).toBe(404);

    const detail = await h.call("GET", `/companies/${h.cid}/tasks/${q.id}`);
    expect(detail.json.inputs).toEqual([expect.objectContaining({ scope: "shared", kind: "image", label: "Intake form", content: null, mediaType: "image/png", bytes: PNG.byteLength, sha256: sha(PNG) })]);
    expect(detail.text).not.toContain(B64);
    expect(detail.text).not.toContain("allergies");
  });
});

describe("posting a quest with images", () => {
  it("a shared image must already be uploaded as exactly what the quest says; a private one is never uploaded", async () => {
    const h = harness();
    const e = h.hero();
    expect((await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Not uploaded", assigneeId: e.id, inputs: [h.imageInput()] })).json.error).toMatch(/not uploaded to this guild/);
    await h.upload(PNG);
    expect((await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Wrong size", assigneeId: e.id, inputs: [{ ...h.imageInput(), bytes: 3 }] })).status).toBe(400);
    expect((await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Wrong type", assigneeId: e.id, inputs: [h.imageInput(PNG, "shared", "image/jpeg")] })).status).toBe(400);
    expect((await h.call("POST", `/companies/${h.cid}/tasks`, { title: "SVG", assigneeId: e.id, inputs: [h.imageInput(PNG, "shared", "image/svg+xml")] })).status).toBe(400);
    expect((await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Five", assigneeId: e.id, inputs: Array.from({ length: 5 }, () => h.imageInput()) })).json.details).toEqual([expect.objectContaining({ message: "at most 4 image inputs per quest" })]);
    expect((await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Bytes inline", assigneeId: e.id, inputs: [{ ...h.imageInput(), data: B64 }] })).status).toBe(400);
    expect(h.repo.listTasks()).toHaveLength(0);

    // a private image: only its label, hash, type and size; nothing reaches the store or the hero
    const secret = Buffer.concat([PNG, Buffer.from("PRIVATE-PIXELS")]);
    const adapter = new Recording();
    h.orch.setAdapter(adapter, { batching: false });
    const q = await h.quest({ assigneeId: e.id, reviewMode: "auto", inputs: [{ ...h.imageInput(secret, "private"), label: "SECRET-SCAN" }] });
    await h.go();
    expect(h.repo.getTask(q.id)!.state).toBe("done");
    expect(existsSync(h.blob(secret))).toBe(false);
    expect(adapter.seen).toHaveLength(1);
    expect(adapter.seen[0]!.attachments).toEqual([]);
    expect(adapter.seen[0]!.prompt).not.toContain("SECRET-SCAN");
    expect(adapter.seen[0]!.prompt).not.toContain(sha(secret));
  });
});

describe("running an image quest on the local transport (fake model)", () => {
  it("sends the exact image_url array on every turn, follow-ups included, and records only hash and size", async () => {
    const h = harness({
      transport: "local",
      env: { GUILDHOUSE_LOCAL_VISION: "1" },
      reply: (t) => (t.user.includes("## Tool results") ? "Saved. Empty: Allergies." : `Empty: Allergies.\n${tool("workspace.write", { path: "notes/form.md", content: "Allergies: empty" })}`),
    });
    expect(await h.rt.live.setEnabled(true)).toMatchObject({ active: true, dataEgress: "none", vision: true });
    const e = h.hero(["workspace.write"]);
    await h.upload(PNG);
    const q = await h.quest({ assigneeId: e.id, inputs: [h.imageInput(), { scope: "shared", label: "Note", content: "Typed form, one page" }] });
    await h.go();

    expect(h.repo.getTask(q.id)!.state).toBe("review");
    const chats = h.server.requests.filter((r) => r.url.endsWith("/chat/completions"));
    expect(chats).toHaveLength(2);
    for (const r of chats) {
      const [system, user] = r.body!.messages as Array<{ role: string; content: unknown }>;
      expect(typeof system!.content).toBe("string");
      expect(user!.content).toEqual([
        { type: "text", text: expect.any(String) },
        { type: "image_url", image_url: { url: `data:image/png;base64,${B64}` } },
      ]);
    }
    expect(h.server.turns[1]!.user).toContain("## Tool results");
    // the brief names the image inside the untrusted fence; the bytes travel beside it
    expect(h.server.turns[0]!.user).toContain(`<shared-input>\nlabel: Intake form\nImage attached to this message (image/png, ${PNG.byteLength} bytes, sha256 ${sha(PNG)}).\n</shared-input>`);
    expect(h.server.turns[0]!.user.match(/<shared-input>/g)).toHaveLength(2); // the note and the image, no empty fence
    // reported tokens of a turn with an image are not prompt characters: no transport overhead is measured from it
    expect(h.rt.store.transportOverhead("local")).toBeFalsy();

    const events = h.rt.store.listEvents({ companyId: h.cid, limit: 1000 });
    expect(events.find((ev) => ev.type === "run.routed")!.data).toMatchObject({ images: [{ sha256: sha(PNG), bytes: PNG.byteLength }] });
    expect(h.everything()).not.toContain(B64);
    expect(h.everything()).not.toContain("allergies (blank)");
  });

  it("a text-only quest still sends the user message as a plain string", async () => {
    const h = harness({ transport: "local", env: { GUILDHOUSE_LOCAL_VISION: "1" } });
    await h.rt.live.setEnabled(true);
    const e = h.hero();
    await h.quest({ assigneeId: e.id, inputs: [{ scope: "shared", label: "Note", content: "No image here" }] });
    await h.go();
    const chat = h.server.requests.find((r) => r.url.endsWith("/chat/completions"))!;
    expect(typeof (chat.body!.messages as Array<{ content: unknown }>)[1]!.content).toBe("string");
    expect(h.rt.store.transportOverhead("local")).toBeTruthy(); // the control: a text turn is measured
  });

  it("vision flag off: the quest is blocked with the reason, and nothing is sent without the image", async () => {
    const h = harness({ transport: "local" });
    await h.rt.live.setEnabled(true);
    expect(h.orch.adapter.capabilities()).toMatchObject({ dataEgress: "none", vision: false });
    expect(await h.rt.live.status()).toMatchObject({ dataEgress: "none", vision: false });
    const e = h.hero();
    await h.upload(PNG);
    const q = await h.quest({ assigneeId: e.id, inputs: [h.imageInput()] });
    await h.go();
    const t = h.repo.getTask(q.id)!;
    expect(t.state).toBe("blocked");
    expect(t.stateReason).toMatch(/not marked as reading images\. Set GUILDHOUSE_LOCAL_VISION=1/);
    expect(h.server.turns).toHaveLength(0);
    expect(h.repo.listRuns({ taskId: q.id })).toHaveLength(0);
    const card = h.repo.listApprovals({ status: "pending", kind: "decision" }).find((a) => a.payload.taskId === q.id)!;
    expect(card.payload).toMatchObject({ type: "task_blocked", cause: "input" });
    expect(h.rt.store.listEvents({ companyId: h.cid, limit: 1000 }).find((ev) => ev.type === "task.input_refused")!.data).toMatchObject({ images: [{ sha256: sha(PNG), bytes: PNG.byteLength }] });
  });

  it("a blob changed or removed after posting blocks the run; nothing reaches the model", async () => {
    for (const damage of ["same-size", "tamper", "remove"] as const) {
      const h = harness({ transport: "local", env: { GUILDHOUSE_LOCAL_VISION: "1" } });
      await h.rt.live.setEnabled(true);
      const e = h.hero();
      await h.upload(PNG);
      const q = await h.quest({ assigneeId: e.id, inputs: [h.imageInput()] });
      chmodSync(h.blob(), 0o600);
      if (damage === "same-size") {
        const flipped = Buffer.from(PNG);
        flipped.write("X", flipped.length - 1); // still a PNG, same size, different bytes
        writeFileSync(h.blob(), flipped);
        expect((await h.raw("GET", `/companies/${h.cid}/inputs/blob/${sha(PNG)}`)).status).toBe(404); // not shown to the owner either
      } else if (damage === "tamper") writeFileSync(h.blob(), Buffer.concat([PNG, Buffer.from("!")]));
      else rmSync(h.blob());
      await h.go();
      const t = h.repo.getTask(q.id)!;
      expect(t.state, damage).toBe("blocked");
      expect(t.stateReason).toMatch(new RegExp(`"Intake form" \\(sha256 ${sha(PNG).slice(0, 12)}…, ${PNG.byteLength} bytes\\) is missing or no longer matches its hash`));
      expect(h.server.turns).toHaveLength(0);
      expect(h.everything()).not.toContain(B64);
    }
  });
});

describe("images never leave this machine and are never batched", () => {
  it("a transport that sends prompts to the cloud is never called for an image quest", async () => {
    const h = harness();
    const cloud = new Recording("cloud");
    h.orch.setAdapter(cloud, { batching: false });
    const e = h.hero();
    await h.upload(PNG);
    const q = await h.quest({ assigneeId: e.id, inputs: [h.imageInput()] });
    await h.go();
    expect(cloud.seen).toHaveLength(0);
    expect(h.repo.getTask(q.id)).toMatchObject({ state: "blocked", stateReason: expect.stringMatching(/sends prompts off this machine\. Images only go to the local transport/) });
  });

  it("the mock carries a shared image through, re-checked, as an attachment with no bytes in its JSON", async () => {
    const h = harness();
    const adapter = new Recording();
    h.orch.setAdapter(adapter, { batching: false });
    const e = h.hero();
    await h.upload(PNG);
    await h.quest({ assigneeId: e.id, inputs: [h.imageInput()] });
    await h.go();
    const [a] = adapter.seen[0]!.attachments;
    expect(Buffer.from(a!.data).equals(PNG)).toBe(true);
    expect(JSON.parse(JSON.stringify(a))).toEqual({ kind: "image", label: "Intake form", mediaType: "image/png", sha256: sha(PNG), bytes: PNG.byteLength });
  });

  it("the review card names each image input by reference: label, scope, type, size and hash, never the bytes", async () => {
    const h = harness();
    h.orch.setAdapter(new Recording(), { batching: false });
    const e = h.hero();
    await h.upload(PNG);
    const priv = Buffer.from("private scan, never uploaded");
    const q = await h.quest({ assigneeId: e.id, inputs: [h.imageInput(), { ...h.imageInput(priv, "private"), label: "ID card" }, { scope: "shared", kind: "text", label: "Note", content: "fill every field" }] });
    await h.go();
    const card = h.repo.listApprovals({ status: "pending", kind: "decision" }).find((a) => a.payload.type === "quest_review" && a.payload.taskId === q.id)!;
    expect(card.payload.imageInputs).toEqual([
      { scope: "shared", label: "Intake form", mediaType: "image/png", bytes: PNG.byteLength, sha256: sha(PNG) },
      { scope: "private", label: "ID card", mediaType: "image/png", bytes: priv.byteLength, sha256: sha(priv) },
    ]);
    expect(JSON.stringify(card.payload)).not.toContain(B64);
    expect(JSON.stringify(card.payload)).not.toContain("fill every field"); // text inputs are not on the card
  });

  it("charges an image by its size, not base64 length / 4; one whose size cannot be read gets the ceiling", async () => {
    // The local transport's estimate is deterministic (prompt characters / 4), so the difference is the image's charge.
    const h = harness({ transport: "local", env: { GUILDHOUSE_LOCAL_VISION: "1" } });
    await h.rt.live.setEnabled(true);
    const e = h.hero();
    const scan = Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024, 7)]); // 3 MiB: ~1M tokens if base64 / 4 were used
    await h.upload(scan);
    const plain = await h.quest({ assigneeId: e.id, title: "A" });
    const withImage = await h.quest({ assigneeId: e.id, title: "B", inputs: [h.imageInput(scan)] });
    const diff = h.orch.estimateFor(h.repo, h.repo.getTask(withImage.id)!) - h.orch.estimateFor(h.repo, h.repo.getTask(plain.id)!);
    // this PNG has no IHDR, so its size is unknown: the ceiling, the most MiniCPM-V can spend on one image
    expect(estimateImageTokens(null)).toBe(IMAGE_TOKEN_CEILING);
    expect(diff).toBeGreaterThanOrEqual(IMAGE_TOKEN_CEILING);
    expect(diff).toBeLessThan(IMAGE_TOKEN_CEILING + 100); // the rest is the line that names the image
    expect(scan.toString("base64").length / 4).toBeGreaterThan(1_000_000);
  });

  it("an auto quest with an image never joins a batch; the same quests without it do", async () => {
    for (const withImage of [false, true]) {
      const h = harness({ batching: true });
      const adapter = new Recording();
      h.orch.setAdapter(adapter, { batching: true });
      const e = h.hero();
      await h.upload(PNG);
      await h.quest({ assigneeId: e.id, title: "Summarize memo one", reviewMode: "auto", ...(withImage ? { inputs: [h.imageInput()] } : {}) });
      await h.quest({ assigneeId: e.id, title: "Summarize memo two", reviewMode: "auto" });
      await h.go();
      const batched = h.rt.store.listEvents({ companyId: h.cid, limit: 1000 }).filter((ev) => ev.type === "run.batched");
      expect(batched.length, `withImage=${withImage}`).toBe(withImage ? 0 : 1);
      expect(adapter.seen).toHaveLength(withImage ? 2 : 1);
    }
  });
});
