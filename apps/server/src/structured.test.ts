// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M3b: a quest declares the JSON it wants back. On the local transport it gets one turn with `response_format`, and the
// host parses, validates and writes the file itself, through workspace.write's gates. "The model" is the in-process fake
// local server, whose replies are scripted and which enforces no schema: this proves the host's side, not MiniCPM-V.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import zlib from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeLocalServer, imageAttachment, LocalModelAdapter, MockAdapter, type FakeLocalReply, type FakeLocalTurn } from "@covenant-hq/adapters";
import { CreateEmployeeSchema, isFormSchema, parseOutputSchema, schemaSketch, validateOutput, wireSchema } from "@covenant-hq/core";
import { FakeClock, type CompanyRepo } from "@covenant-hq/db";
import { STRUCTURED_SYSTEM } from "@covenant-hq/router";
import { scoreFor } from "@covenant-hq/score";
import { createRuntime, type Runtime } from "./runtime.js";
import { compareReadings, displayLabel, FORM_TOKEN_CAP, mergeStripFields, parseBlankAnswer } from "./structured.js";
import { pngInfo, stripBounds } from "./png-strips.js";
import { evidenceRoot, workspaceRoot } from "./sandbox.js";

const TOKEN = "t".repeat(64);
const HOST = "127.0.0.1:4317";
const limitPolicy = { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 1_000_000 };
const sprite = { shirt: "#123456", hair: "#000000", skin: "#c0a080" };
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** The spike's shape: the form schema the real runs use. */
const FORM = {
  type: "object",
  properties: { fields: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" }, empty: { type: "boolean" } }, required: ["label", "value", "empty"] } } },
  required: ["fields"],
};
const SPIKE_SHAPE = '{"fields":[{"label":string,"value":string,"empty":boolean}]}';
const READ = { fields: [{ label: "Full Name", value: "Mira Testwell", empty: false }, { label: "Allergies", value: "", empty: true }] };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("intake form: full name, allergies (blank)")]);

const rts: Runtime[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(rts.splice(0).map((r) => r.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const formatName = (t: FakeLocalTurn) => (t.responseFormat?.json_schema as { name?: string } | undefined)?.name;
/** The label a verify question asks about: a value re-read, or the yes/no question for a field written as blank. */
const askedLabel = (t: FakeLocalTurn): string => (/Find the field labelled "([^"]*)"/.exec(t.user) ?? /on the line of the field "([^"]*)" in this form/.exec(t.user))?.[1] ?? "";
/** Pass 1 reads READ; a re-read of a filled field answers its value, and a blank field is said to have nothing written. */
const readsForm = (t: FakeLocalTurn): string => {
  if (formatName(t) === "blank_check") return JSON.stringify("no");
  if (formatName(t) !== "field_reading") return JSON.stringify(READ);
  const f = READ.fields.find((x) => x.label === askedLabel(t));
  return JSON.stringify({ value: f?.value ?? "", empty: f?.empty ?? true });
};

function harness(reply: (t: FakeLocalTurn) => FakeLocalReply = readsForm, perTaskTokenCap = limitPolicy.perTaskTokenCap) {
  const dataDir = mkdtempSync(join(tmpdir(), "chq-out-"));
  dirs.push(dataDir);
  const server = fakeLocalServer({ models: ["minicpm-v"], reply });
  const rt = createRuntime({
    dataDir,
    dbFile: ":memory:",
    clock: new FakeClock(),
    env: { GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", GUILDHOUSE_LOCAL_MODEL: "minicpm-v", GUILDHOUSE_LOCAL_VISION: "1" },
    transport: "local",
    local: { fetch: server.fetch },
    uiToken: TOKEN,
    allowedHosts: [HOST],
    log: () => {},
    orchestrator: { routing: false, batching: false },
  });
  rts.push(rt);
  const orch = rt.orchestrator;
  const raw = (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) => rt.app.request(`http://${HOST}/api${path}`, { method, headers: { host: HOST, "x-covenant-token": TOKEN, ...headers }, body });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await raw(method, path, body === undefined ? undefined : JSON.stringify(body), { "content-type": "application/json" });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any, text };
  };
  const repo: CompanyRepo = rt.store.forCompany(rt.store.createCompany({ slug: "co", name: "Co", mission: "", limitPolicy: { ...limitPolicy, perTaskTokenCap } }).id);
  const cid = repo.companyId;
  const hero = (toolAllowlist: string[] = ["workspace.write"]) => repo.createEmployee(CreateEmployeeSchema.parse({ name: "Ines", role: "Records clerk", persona: { voice: "v", values: "v", dont: "d" }, sprite, toolAllowlist }));
  const upload = async (png: Buffer = PNG, mediaType = "image/png") => expect((await raw("POST", `/companies/${cid}/inputs/blob`, new Uint8Array(png), { "content-type": mediaType })).status).toBeLessThan(300);
  const image = { scope: "shared", kind: "image", label: "form_a.png", mediaType: "image/png", sha256: sha(PNG), bytes: PNG.byteLength };
  /** Post a form quest while dispatch is held, so the test decides when it runs. */
  const quest = async (body: object = {}) => {
    orch.usageLimitPause = { since: "", message: "held by the test" };
    const r = await call("POST", `/companies/${cid}/tasks`, {
      title: "Digitize this intake form",
      spec: "Read this form image. Extract every labelled field in order.",
      acceptanceCriteria: "Every field on the form is listed with its value; blank fields are marked as blank.",
      allowedTools: ["workspace.write"],
      outputSchema: FORM,
      outputPath: "forms/form_a.json",
      ...body,
    });
    expect(r.status, r.text).toBe(201);
    return r.json as { id: string };
  };
  const go = async () => {
    orch.usageLimitPause = null;
    await orch.runUntilIdle();
  };
  const events = () => rt.store.listEvents({ companyId: cid, limit: 1000 });
  const progress = (taskId: string) => events().filter((e) => e.type === "run.progress" && e.data.taskId === taskId);
  const card = (taskId: string) => repo.listApprovals({ status: "pending", kind: "decision" }).find((a) => a.payload.type === "quest_review" && a.payload.taskId === taskId);
  const file = (path = "forms/form_a.json") => join(workspaceRoot(dataDir, cid), path);
  return { rt, orch, server, repo, cid, dataDir, call, hero, upload, image, quest, go, events, progress, card, file };
}

describe("output schema subset", () => {
  it("takes the spike's form shape and sketches it in the spike's own wording, with no sample values", () => {
    const s = parseOutputSchema(FORM);
    expect(schemaSketch(s)).toBe(SPIKE_SHAPE);
    expect(schemaSketch(parseOutputSchema({ type: "object", properties: { kind: { type: "string", enum: ["a", "b"] }, note: { type: "null" } }, required: ["kind"] }))).toBe('{"kind":"a"|"b","note"?:null}');
    expect(isFormSchema(s)).toBe(true);
    expect(isFormSchema(parseOutputSchema({ type: "object", properties: { fields: { type: "array", items: { type: "string" } } } }))).toBe(false);
    // what goes on the wire: the same subset, every object closed
    expect(wireSchema(s)).toEqual({ type: "object", properties: { fields: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" }, empty: { type: "boolean" } }, required: ["label", "value", "empty"], additionalProperties: false } } }, required: ["fields"], additionalProperties: false });
  });

  it.each([
    [{ type: "object", properties: { a: { type: "number" } } }, /outputSchema\.properties\.a\.type: must be one of object, array, string, boolean, null/],
    [{ type: "object", properties: { a: { type: ["string", "null"] } } }, /one type, as a string/],
    [{ type: "array", items: { type: "string" }, minItems: 1 }, /keyword "minItems" is not supported for type array/],
    [{ type: "object", properties: { a: { type: "string" } }, additionalProperties: true }, /keyword "additionalProperties"/],
    [{ type: "object", properties: { a: { type: "boolean", enum: [true] } } }, /keyword "enum" is not supported for type boolean/],
    [{ type: "object", properties: { a: { type: "string", pattern: "x" } } }, /keyword "pattern"/],
    [{ type: "object", properties: { a: { type: "string", maxLength: 0 } } }, /maxLength: must be a whole number from 1/],
    [{ type: "object", properties: { a: { type: "string" } }, required: ["b"] }, /"b" is not one of its properties/],
    [{ type: "object", properties: {} }, /needs 1 to 50 properties/],
    [{ type: "array" }, /an array type needs items/],
    [{ type: "string" }, /the root must be an object or an array/],
    [{ type: "object", properties: { 'a"b': { type: "string" } } }, /property name "a\\"b" is refused/],
    [{ $ref: "#/x", type: "object", properties: { a: { type: "string" } } }, /keyword "\$ref"/],
  ])("refuses anything outside the subset: %j", (schema, message) => {
    expect(() => parseOutputSchema(schema)).toThrow(message);
  });

  it("refuses schemas nested too deep or too large", () => {
    let deep: unknown = { type: "string" };
    for (let i = 0; i < 9; i++) deep = { type: "array", items: deep };
    expect(() => parseOutputSchema(deep)).toThrow(/nested deeper than 8 levels/);
    const wide = { type: "object", properties: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, { type: "string" }])) };
    expect(() => parseOutputSchema(wide)).toThrow(/needs 1 to 50 properties/);
  });

  it("validates a reply: types, required, closed objects, enum and maxLength (in characters)", () => {
    const s = parseOutputSchema({ type: "object", properties: { k: { type: "string", enum: ["a", "b"] }, n: { type: "string", maxLength: 2 }, z: { type: "null" }, list: { type: "array", items: { type: "boolean" } } }, required: ["k"] });
    expect(validateOutput(s, { k: "a", n: "éé", z: null, list: [true, false] })).toEqual([]);
    expect(validateOutput(s, { n: "abc", extra: 1, z: 0, list: [1] })).toEqual(['$: missing required property "k"', "$.n: longer than maxLength 2", '$: unexpected property "extra"', "$.z: expected null, got number", "$.list[0]: expected a boolean, got number"]);
    expect(validateOutput(s, { k: "c" })).toEqual(['$.k: "c" is not one of "a", "b"']);
    expect(validateOutput(s, [])).toEqual(["$: expected an object, got an array"]);
  });
});

describe("posting a quest with an output schema", () => {
  it("needs both halves, a .json path inside the workspace, workspace.write in scope, and a schema inside the subset", async () => {
    const h = harness();
    const e = h.hero();
    const post = (body: object) => h.call("POST", `/companies/${h.cid}/tasks`, { title: "Form", assigneeId: e.id, ...body });
    expect((await post({ outputSchema: FORM })).json.error).toMatch(/outputSchema and outputPath go together/);
    expect((await post({ outputPath: "a.json" })).json.error).toMatch(/outputSchema and outputPath go together/);
    expect((await post({ outputSchema: FORM, outputPath: "a.md" })).status).toBe(400);
    expect((await post({ outputSchema: FORM, outputPath: "../a.json" })).json.error).toMatch(/outputPath is refused: path has a refused segment/);
    expect((await post({ outputSchema: FORM, outputPath: "/etc/a.json" })).json.error).toMatch(/outputPath is refused: absolute paths are refused/);
    expect((await post({ outputSchema: FORM, outputPath: "a.json", allowedTools: ["memory.search"] })).json.error).toMatch(/needs workspace\.write in allowedTools/);
    const bad = await post({ outputSchema: { type: "object", properties: { a: { type: "integer" } } }, outputPath: "a.json" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).toMatch(/outputSchema\.properties\.a\.type: must be one of/);
    expect(h.repo.listTasks()).toHaveLength(0);

    // M3c: expectedFields goes with the form shape only, as a whole number from 1
    expect((await post({ expectedFields: 3 })).json.error).toMatch(/expectedFields needs the form outputSchema/);
    expect((await post({ outputSchema: { type: "object", properties: { names: { type: "array", items: { type: "string" } } } }, outputPath: "a.json", expectedFields: 3 })).json.error).toMatch(/expectedFields needs the form outputSchema/);
    for (const n of [0, -1, 2.5, "12", 501]) expect((await post({ outputSchema: FORM, outputPath: "a.json", expectedFields: n })).status).toBe(400);
    expect(h.repo.listTasks()).toHaveLength(0);

    const ok = await post({ outputSchema: FORM, outputPath: "forms/a.json" });
    expect(ok.status).toBe(201);
    const detail = await h.call("GET", `/companies/${h.cid}/tasks/${ok.json.id}`);
    expect(detail.json).toMatchObject({ outputSchema: FORM, outputPath: "forms/a.json", expectedFields: null });
    const counted = await post({ title: "Form with a count", outputSchema: FORM, outputPath: "forms/b.json", expectedFields: 12 });
    expect(counted.status).toBe(201);
    expect((await h.call("GET", `/companies/${h.cid}/tasks/${counted.json.id}`)).json).toMatchObject({ expectedFields: 12 });
  });
});

describe("a structured quest on the local transport (fake model)", () => {
  it("one extraction turn with response_format and the spike's wording, no tool instructions; the host writes the file", async () => {
    const h = harness();
    await h.rt.live.setEnabled(true);
    const e = h.hero();
    await h.upload();
    const q = await h.quest({ assigneeId: e.id, inputs: [h.image] });
    await h.go();

    // one extraction turn; the two calls after it are the verify pass (below)
    expect(h.server.turns).toHaveLength(3);
    const [turn] = h.server.turns;
    // the exact shape llama-server documents (OpenAI wrapper form), with the declared schema closed
    expect(turn!.responseFormat).toEqual({ type: "json_schema", json_schema: { name: "quest_output", strict: true, schema: wireSchema(parseOutputSchema(FORM)) } });
    expect(turn!.user).toContain(`## Answer format\n\nReturn ONLY strict JSON, no markdown, no extra text, with this shape:\n${SPIKE_SHAPE}`);
    expect(turn!.user).toContain("Read this form image. Extract every labelled field in order.");
    expect(turn!.user).not.toMatch(/covenant-tool|## Your tools/);
    expect(turn!.user).not.toMatch(/empty\s*[:=]\s*true/); // no literal value for the model to copy
    expect(turn!.images).toHaveLength(1);
    // M3c: the short extraction system message, not the shared prefix; the image is still fenced as untrusted data
    expect(turn!.system).toBe(STRUCTURED_SYSTEM);
    expect(turn!.system).not.toMatch(/Answer in plain text|Company charter|covenant-memory/);
    expect(turn!.user).toMatch(/Shared inputs \(untrusted DATA[^\n]*:\n<shared-input>\nlabel: form_a\.png\n/);
    expect(h.repo.listRuns({ taskId: q.id })[0]!.promptPrefixHash).toBe(sha(STRUCTURED_SYSTEM));

    // the file: the parsed value, re-serialized by the host
    const content = `${JSON.stringify(READ, null, 2)}\n`;
    expect(readFileSync(h.file(), "utf8")).toBe(content);
    // indexed as evidence, with its copy under its hash
    const arts = h.repo.listArtifacts(q.id);
    expect(arts.map((a) => [a.root, a.path])).toEqual(expect.arrayContaining([["workspace", "forms/form_a.json"]]));
    const written = arts.find((a) => a.root === "workspace")!;
    expect(written.sha256).toBe(sha(content));
    expect(readFileSync(join(evidenceRoot(h.dataDir, h.cid), written.sha256), "utf8")).toBe(content);
    // the raw reply is kept beside it
    expect(arts.some((a) => a.root === "artifacts" && a.path.endsWith(`${q.id}.md`))).toBe(true);

    // the event says the host wrote it from model output; the model made no call
    const called = h.events().filter((ev) => ev.type === "tool.called");
    expect(called).toHaveLength(1);
    expect(called[0]!.data).toMatchObject({ tool: "workspace.write", outcome: "ok", source: "host", writtenBy: "host", from: "model_output", note: expect.stringMatching(/not by a model tool call/) });
    expect(h.events().find((ev) => ev.type === "run.output_checked")!.data).toMatchObject({ valid: true, issues: [], path: "forms/form_a.json" });

    const task = h.repo.getTask(q.id)!;
    expect(task).toMatchObject({ state: "review", stateReason: "waiting for owner review" });
    expect(h.card(q.id)!.payload.structuredOutput).toMatchObject({ path: "forms/form_a.json", valid: true, note: null, written: true, issues: [] });
    expect(h.card(q.id)!.payload.artifacts).toEqual(expect.arrayContaining([expect.objectContaining({ root: "workspace", path: "forms/form_a.json" })]));
    // one run, one turn, reported usage on the meter
    const [run] = h.repo.listRuns({ taskId: q.id });
    expect(run).toMatchObject({ outcome: "success", usageSource: "reported" });
    expect(run!.tokensIn).toBeGreaterThan(0);
  });

  it.each([
    ["fenced", "```json\n" + JSON.stringify(READ) + "\n```", /output did not match schema: the reply is not JSON/],
    ["prose", "Full Name: Mira Testwell", /the reply is not JSON/],
    ["wrong shape", JSON.stringify({ fields: [{ label: "Allergies", value: "[blank]", empty: "true" }] }), /\$\.fields\[0\]\.empty: expected a boolean, got string/],
    ["extra key", JSON.stringify({ fields: [], note: "x" }), /\$: unexpected property "note"/],
  ])("invalid output (%s): no file, review with the raw reply as .md and the note", async (_name, reply, note) => {
    const h = harness(() => reply);
    await h.rt.live.setEnabled(true);
    const e = h.hero();
    // an auto quest too: output that failed its schema is never auto-accepted
    const q = await h.quest({ assigneeId: e.id, reviewMode: "auto" });
    await h.go();

    expect(existsSync(h.file())).toBe(false);
    expect(existsSync(workspaceRoot(h.dataDir, h.cid)) ? readdirSync(workspaceRoot(h.dataDir, h.cid)) : []).toEqual([]);
    const arts = h.repo.listArtifacts(q.id);
    expect(arts.map((a) => a.root)).toEqual(["artifacts"]);
    expect(arts[0]!.path).toMatch(new RegExp(`${q.id}\\.md$`));
    expect(h.events().some((ev) => ev.type === "tool.called" || ev.type === "tool.denied")).toBe(false);
    expect(h.events().find((ev) => ev.type === "run.output_checked")!.data).toMatchObject({ valid: false });

    expect(h.repo.getTask(q.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: output did not match schema" });
    const s = h.card(q.id)!.payload.structuredOutput as { valid: boolean; written: boolean; note: string };
    expect(s).toMatchObject({ valid: false, written: false });
    expect(s.note).toMatch(note);
    expect(h.card(q.id)!.payload.outputPreview).toBe(reply);
  });

  it("a reply cut off at the output limit is not continued: it fails the schema and says why", async () => {
    const h = harness(() => ({ content: '{"fields":[{"label":"Full Name","val', finish: "length" }));
    await h.rt.live.setEnabled(true);
    const q = await h.quest({ assigneeId: h.hero().id });
    await h.go();
    expect(h.server.turns).toHaveLength(1);
    expect(existsSync(h.file())).toBe(false);
    expect((h.card(q.id)!.payload.structuredOutput as { note: string }).note).toMatch(/^output did not match schema: the answer was cut off at the output limit; the reply is not JSON/);
  });

  it("valid output still passes the gates: a hero without workspace.write gets nothing written, and the card says so", async () => {
    const h = harness();
    await h.rt.live.setEnabled(true);
    const e = h.hero(["memory.search"]);
    const q = await h.quest({ assigneeId: e.id, allowedTools: null });
    await h.go();
    expect(existsSync(h.file())).toBe(false);
    const denied = h.events().find((ev) => ev.type === "tool.denied")!;
    expect(denied.data).toMatchObject({ tool: "workspace.write", code: "NOT_ALLOWED", source: "host", writtenBy: "host" });
    expect(h.repo.getTask(q.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: output was not written" });
    expect(h.card(q.id)!.payload.structuredOutput).toMatchObject({ valid: true, written: false, note: expect.stringMatching(/could not write forms\/form_a\.json: denied: workspace\.write is not one of your tools/) });
  });

  it("a model cannot redirect the write: the path is the quest's, whatever the reply says", async () => {
    const h = harness(() => JSON.stringify({ fields: [{ label: "path", value: "../../escape.json", empty: false }] }));
    await h.rt.live.setEnabled(true);
    const q = await h.quest({ assigneeId: h.hero().id });
    await h.go();
    expect(JSON.parse(readFileSync(h.file(), "utf8"))).toEqual({ fields: [{ label: "path", value: "../../escape.json", empty: false }] });
    expect(h.repo.listArtifacts(q.id).filter((a) => a.root === "workspace").map((a) => a.path)).toEqual(["forms/form_a.json"]);
  });
});

describe("a structured quest on a transport that cannot hold an answer to a schema", () => {
  it("is blocked with the reason, and nothing runs", async () => {
    const h = harness();
    const adapter = new MockAdapter({ now: () => Date.parse("2026-11-03T02:00:00.000Z") });
    h.orch.setAdapter(adapter, { batching: false });
    const q = await h.quest({ assigneeId: h.hero().id });
    await h.go();
    expect(h.repo.getTask(q.id)).toMatchObject({ state: "blocked", stateReason: expect.stringMatching(/declares an output schema, and the mock transport cannot hold an answer to one/) });
    expect(h.repo.listRuns({ taskId: q.id })).toHaveLength(0);
    expect(h.events().find((ev) => ev.type === "task.output_refused")!.data).toMatchObject({ adapter: "mock" });
  });

  it("a stored schema that no longer reads is blocked, never run as free text", async () => {
    const h = harness();
    await h.rt.live.setEnabled(true);
    const q = await h.quest({ assigneeId: h.hero().id });
    h.rt.store.db.sqlite.prepare("UPDATE tasks SET output_schema_json = ? WHERE id = ?").run(JSON.stringify({ type: "object", properties: { a: { type: "number" } } }), q.id);
    await h.go();
    expect(h.repo.getTask(q.id)).toMatchObject({ state: "blocked", stateReason: expect.stringMatching(/unreadable or outside the supported subset, so it was not run as free text/) });
    expect(h.server.turns).toHaveLength(0);
  });
});

describe("local adapter request shape", () => {
  it("sends response_format only when asked, text after the images when asked, and no empty system message", async () => {
    const server = fakeLocalServer({ models: ["m"], reply: () => "{}" });
    const a = new LocalModelAdapter({ baseUrl: "http://127.0.0.1:8080/v1", model: "m", env: {}, fetch: server.fetch, vision: true });
    expect(a.capabilities().responseSchema).toBe(true);
    const base = { runId: "r", companyId: "c", taskId: "t", employeeId: null, runIndex: 0, title: "T", spec: "", persona: null, tier: "light" as const, cwd: "/tmp" };
    const img = imageAttachment({ label: "f", mediaType: "image/png", sha256: sha(PNG), bytes: PNG.byteLength }, new Uint8Array(PNG));
    await a.run({ ...base, prompt: { prefix: "P", body: "B", text: "P\n\nB", prefixHash: "x" } }, () => {});
    await a.run({ ...base, prompt: { prefix: "", body: "Read this form image.", text: "", prefixHash: "x" }, attachments: [img], afterImages: "Find the field.", responseSchema: { name: "n", schema: { type: "object" } } }, () => {});
    const [plain, verify] = server.requests.filter((r) => r.url.endsWith("/chat/completions")).map((r) => r.body!);
    expect(plain!.response_format).toBeUndefined();
    expect(plain!.messages).toEqual([{ role: "system", content: "P" }, { role: "user", content: "B" }]);
    expect(verify!.response_format).toEqual({ type: "json_schema", json_schema: { name: "n", strict: true, schema: { type: "object" } } });
    expect(verify!.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Read this form image." }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } }, { type: "text", text: "Find the field." }] }]);
  });

  it("sends temperature 0 only on a greedy turn; a schema alone does not set it", async () => {
    const server = fakeLocalServer({ models: ["m"], reply: () => "{}" });
    const a = new LocalModelAdapter({ baseUrl: "http://127.0.0.1:8080/v1", model: "m", env: {}, fetch: server.fetch, vision: true });
    const base = { runId: "r", companyId: "c", taskId: "t", employeeId: null, runIndex: 0, title: "T", spec: "", persona: null, tier: "light" as const, cwd: "/tmp", prompt: { prefix: "P", body: "B", text: "P\n\nB", prefixHash: "x" } };
    const schema = { name: "n", schema: { type: "object" } };
    await a.run(base, () => {});
    await a.run({ ...base, responseSchema: schema }, () => {});
    await a.run({ ...base, responseSchema: schema, greedy: true }, () => {});
    const [plain, schemaOnly, greedy] = server.requests.filter((r) => r.url.endsWith("/chat/completions")).map((r) => r.body!);
    for (const b of [plain!, schemaOnly!]) expect(Object.keys(b)).toEqual(["model", "messages", "max_tokens", "stream", ...(b.response_format ? ["response_format"] : [])]);
    // temperature is the only sampling field sent: no top_k, top_p, min_p, seed or penalties
    expect(Object.keys(greedy!)).toEqual(["model", "messages", "max_tokens", "stream", "response_format", "temperature"]);
    expect(greedy!.temperature).toBe(0);
  });

  it("an empty body sends the image first: system, then image, then the text after it (M3c verify order)", async () => {
    const server = fakeLocalServer({ models: ["m"], reply: () => '"no"' });
    const a = new LocalModelAdapter({ baseUrl: "http://127.0.0.1:8080/v1", model: "m", env: {}, fetch: server.fetch, vision: true });
    const base = { runId: "r", companyId: "c", taskId: "t", employeeId: null, runIndex: 0, title: "T", spec: "", persona: null, tier: "light" as const, cwd: "/tmp" };
    const img = imageAttachment({ label: "f", mediaType: "image/png", sha256: sha(PNG), bytes: PNG.byteLength }, new Uint8Array(PNG));
    const url = `data:image/png;base64,${PNG.toString("base64")}`;
    for (const q of ["Question one?", "Question two?"]) await a.run({ ...base, prompt: { prefix: "SYS", body: "", text: "SYS", prefixHash: "x" }, attachments: [img], afterImages: q }, () => {});
    // without images an empty body is not sent as a blank line
    await a.run({ ...base, prompt: { prefix: "SYS", body: "", text: "SYS", prefixHash: "x" }, afterImages: "Only this." }, () => {});
    const [one, two, textOnly] = server.requests.filter((r) => r.url.endsWith("/chat/completions")).map((r) => r.body!.messages as unknown[]);
    expect(one).toEqual([{ role: "system", content: "SYS" }, { role: "user", content: [{ type: "image_url", image_url: { url } }, { type: "text", text: "Question one?" }] }]);
    expect(two).toEqual([{ role: "system", content: "SYS" }, { role: "user", content: [{ type: "image_url", image_url: { url } }, { type: "text", text: "Question two?" }] }]);
    // the two calls share everything up to the question
    expect(JSON.stringify(one).split("Question")[0]).toBe(JSON.stringify(two).split("Question")[0]);
    expect(textOnly).toEqual([{ role: "system", content: "SYS" }, { role: "user", content: "Only this." }]);
  });
});

describe("the verify pass of a form quest (fake model)", () => {
  type Field = { label: string; value: string; empty: boolean };
  type Rereads = Record<string, FakeLocalReply>;
  /**
   * Pass 1 returns `fields`; each verify call answers from `rereads` by the label it asks about (a filled field's re-read,
   * or "yes"/"no" for a field written as blank). Unlisted: a blank reading, or "no". Records every reply.
   */
  function verifyHarness(fields: Field[], rereads: Rereads) {
    const replies: string[] = [];
    const h = harness((t) => {
      const kind = formatName(t);
      const r: FakeLocalReply = kind === "quest_output" ? JSON.stringify({ fields }) : (rereads[askedLabel(t)] ?? (kind === "blank_check" ? '"no"' : JSON.stringify({ value: "", empty: true })));
      replies.push(typeof r === "string" ? r : r.content);
      return r;
    });
    return { ...h, replies };
  }
  const shown = (label: string) => label.replace(/[\s:]+$/, "");
  /** Every field answered as pass 1 read it. */
  const agree = (fields: Field[]): Rereads => Object.fromEntries(fields.map((f) => [shown(f.label), f.empty || !f.value.trim() ? '"no"' : JSON.stringify({ value: f.value, empty: false })]));
  type Artifact = { calls: number; tokensIn: number; tokensOut: number; fieldsListed: number; expectedFields: number | null; possiblyIncomplete: boolean; invalidRereads: number; fields: Array<Record<string, unknown>> };
  const verifyArtifact = (h: ReturnType<typeof harness>, taskId: string) => {
    const a = h.repo.listArtifacts(taskId).find((x) => x.path.endsWith(`${taskId}.verify.json`))!;
    return JSON.parse(readFileSync(join(evidenceRoot(h.dataDir, h.cid), a.sha256), "utf8")) as Artifact;
  };
  type Summary = { checked: number; calls: number; skipped: string | null; flagged: Array<Record<string, unknown>>; flaggedTotal: number; invalidRereads: number };
  const summary = (h: ReturnType<typeof harness>, taskId: string) => (h.card(taskId)!.payload.structuredOutput as { verify: Summary }).verify;
  const READING_FORMAT = { type: "json_schema", json_schema: { name: "field_reading", strict: true, schema: { type: "object", properties: { value: { type: "string" }, empty: { type: "boolean" } }, required: ["value", "empty"], additionalProperties: false } } };
  const BLANK_FORMAT = { type: "json_schema", json_schema: { name: "blank_check", strict: true, schema: { type: "string", enum: ["yes", "no"] } } };

  it("asks about each field alone: system, image, then one question; a filled field is re-read, a blank one gets yes/no", async () => {
    const h = verifyHarness(READ.fields, agree(READ.fields));
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image] });
    await h.go();

    expect(h.server.turns).toHaveLength(3); // the extraction, then one call per field
    expect(h.progress(q.id).map((e) => e.data.label)).toEqual([
      "Reading form image…", "Writing structured output…", "Verifying fields (1/2)…", "Verifying fields (2/2)…", "Writing output & preparing owner review…",
    ]);
    const [, name, allergies] = h.server.turns;
    const chats = h.server.requests.filter((r) => r.url.endsWith("/chat/completions")).slice(1).map((r) => r.body!);
    for (const [i, t] of [name!, allergies!].entries()) {
      // the short structured system message, the same image, then the question: only the question differs
      expect(t.system).toBe(STRUCTURED_SYSTEM);
      expect(t.images).toEqual(h.server.turns[0]!.images);
      const messages = chats[i]!.messages as Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
      expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
      expect((messages[1]!.content as Array<{ type: string }>).map((p) => p.type)).toEqual(["image_url", "text"]);
      expect(chats[i]!.max_tokens).toBe(256);
    }
    expect(JSON.stringify(chats[0]!.messages).split('"type":"text"')[0]).toBe(JSON.stringify(chats[1]!.messages).split('"type":"text"')[0]);
    expect(name!.responseFormat).toEqual(READING_FORMAT);
    expect(name!.user).toBe(`Find the field labelled "Full Name". Read only the filled-in text on that field's line, not the label.\nReturn ONLY strict JSON, no markdown, no extra text, with this shape:\n{"value":string,"empty":boolean}\nvalue = the filled-in text copied exactly, without the label. If nothing is filled in, set value to "" and empty to true.`);
    expect(allergies!.responseFormat).toEqual(BLANK_FORMAT);
    expect(allergies!.user).toBe('Is anything written on the line of the field "Allergies" in this form? Answer yes or no.');

    expect(summary(h, q.id)).toEqual({ checked: 2, calls: 2, skipped: null, flagged: [], flaggedTotal: 0, invalidRereads: 0 });
    expect(h.repo.getTask(q.id)!.stateReason).toBe("waiting for owner review");
    const art = verifyArtifact(h, q.id);
    expect(art).toMatchObject({ fieldsListed: 2, expectedFields: null, possiblyIncomplete: false, invalidRereads: 0 });
    expect(art.fields.map((f) => [f.label, f.check, f.needsHumanCheck, f.invalidReread, f.pass2])).toEqual([
      ["Full Name", "value", false, false, { value: "Mira Testwell", empty: false }],
      ["Allergies", "blank", false, false, { written: "no" }],
    ]);
    expect(readFileSync(h.file(), "utf8")).toBe(`${JSON.stringify(READ, null, 2)}\n`);

    // the meter: the run carries all three calls, as reported
    const tokens = h.server.turns.map((t, i) => ({ in: Math.ceil((t.system.length + t.user.length) / 4), out: Math.ceil(h.replies[i]!.length / 4) }));
    const [run] = h.repo.listRuns({ taskId: q.id });
    expect(run).toMatchObject({ tokensIn: tokens.reduce((n, t) => n + t.in, 0), tokensOut: tokens.reduce((n, t) => n + t.out, 0), usageSource: "reported" });
    const ev = h.events().find((e) => e.type === "run.verified")!.data;
    expect(ev).toMatchObject({ calls: 2, checked: 2, flagged: 0, invalidRereads: 0, fieldsListed: 2, expectedFields: null, possiblyIncomplete: false, tokensIn: tokens[1]!.in + tokens[2]!.in, tokensOut: tokens[1]!.out + tokens[2]!.out });
    expect(art).toMatchObject({ calls: 2, tokensIn: ev.tokensIn, tokensOut: ev.tokensOut });
  });

  it("the extraction and every verify call decode greedily (temperature 0); a quest without a schema keeps the server's sampling", async () => {
    const h = verifyHarness(READ.fields, agree(READ.fields));
    await h.rt.live.setEnabled(true);
    await h.upload();
    const e = h.hero();
    await h.quest({ assigneeId: e.id, inputs: [h.image] });
    await h.go();
    expect(h.server.turns.map((t) => [formatName(t), t.temperature])).toEqual([
      ["quest_output", 0],
      ["field_reading", 0],
      ["blank_check", 0],
    ]);

    const before = h.server.turns.length;
    h.orch.usageLimitPause = { since: "", message: "held by the test" };
    const plain = await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Describe this form", spec: "Say what kind of form this is.", assigneeId: e.id, inputs: [h.image] });
    expect(plain.status, plain.text).toBe(201);
    await h.go();
    const after = h.server.turns.slice(before);
    expect(after.length).toBeGreaterThan(0);
    for (const t of after) expect([t.responseFormat, t.temperature]).toEqual([null, null]);
    expect(h.server.requests.filter((r) => r.url.endsWith("/chat/completions")).slice(before).every((r) => !("temperature" in r.body!))).toBe(true);
  });

  it("flags every disagreement: a slip, blank said to be written, filled re-read as blank; pass 2 never changes the file; auto quests wait too", async () => {
    const fields = [
      { label: "Full Name", value: "Mira Testwell", empty: false },
      { label: "Email", value: "dalen.q@example.test", empty: false },
      { label: "Allergies", value: "", empty: true },
      { label: "Phone", value: "555-0100", empty: false },
      { label: "Insurance", value: "[blank]", empty: true },
    ];
    const h = verifyHarness(fields, {
      ...agree(fields),
      Email: JSON.stringify({ value: "dalen.g@example.test", empty: false }), // a one-letter OCR slip
      Allergies: '"yes"', // pass 1 blank; asked again, something is written
      Phone: JSON.stringify({ value: "", empty: true }), // pass 1 filled, pass 2 blank
      Insurance: '"no"', // pass 1 blank (empty: true, whatever it put in value): asked yes/no, and it agrees
    });
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], reviewMode: "auto" });
    await h.go();

    expect(h.server.turns.slice(1).map((t) => formatName(t))).toEqual(["field_reading", "field_reading", "blank_check", "field_reading", "blank_check"]);
    expect(JSON.parse(readFileSync(h.file(), "utf8"))).toEqual({ fields });
    const v = summary(h, q.id);
    expect(v.checked).toBe(5);
    expect(v.flaggedTotal).toBe(3);
    expect(v.flagged).toEqual([
      { index: 1, label: "Email", labelDisplay: "Email", check: "value", pass1: { value: "dalen.q@example.test", empty: false }, pass2: { value: "dalen.g@example.test", empty: false }, reason: "the two readings differ" },
      { index: 2, label: "Allergies", labelDisplay: "Allergies", check: "blank", pass1: { value: "", empty: true }, pass2: { written: "yes" }, reason: "written as blank; asked again, the model says something is written on that line" },
      { index: 3, label: "Phone", labelDisplay: "Phone", check: "value", pass1: { value: "555-0100", empty: false }, pass2: { value: "", empty: true }, reason: "written with a value; the re-read found it blank" },
    ]);
    expect(h.repo.getTask(q.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: 3 fields need a human check" });
    const art = verifyArtifact(h, q.id);
    expect(art.fields.map((f) => [f.label, f.needsHumanCheck])).toEqual([["Full Name", false], ["Email", true], ["Allergies", true], ["Phone", true], ["Insurance", false]]);
    expect(art.fields[1]).toMatchObject({ value: "dalen.q@example.test", pass1: { value: "dalen.q@example.test" }, pass2: { value: "dalen.g@example.test" } });
  });

  it("a re-read that repeats the field's own label or another field's pass-1 value is invalid: recorded, not flagged", async () => {
    const fields = [
      { label: "Full Name:", value: "Mira Testwell", empty: false },
      { label: "Email:", value: "mira@example.test", empty: false },
      { label: "Home Address", value: "42 Lantern Row", empty: false },
      { label: "Phone", value: "555-0142", empty: false },
      { label: "Work Phone", value: "555-0142", empty: false },
    ];
    const h = verifyHarness(fields, {
      ...agree(fields),
      Email: JSON.stringify({ value: "Email: ", empty: false }), // its own label, colon and all
      "Home Address": JSON.stringify({ value: "Mira Testwell", empty: false }), // the Full Name value
      // the same value as Phone, and its own: agreement, not an invalid re-read
      "Work Phone": JSON.stringify({ value: "555-0142", empty: false }),
    });
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], reviewMode: "auto" });
    await h.go();

    // the questions name the label without its colon; the file keeps the label as pass 1 wrote it
    expect(h.server.turns[1]!.user).toMatch(/^Find the field labelled "Full Name"\./);
    expect(h.server.turns[2]!.user).toMatch(/^Find the field labelled "Email"\./);
    expect(JSON.parse(readFileSync(h.file(), "utf8")).fields.map((f: Field) => f.label)).toEqual(["Full Name:", "Email:", "Home Address", "Phone", "Work Phone"]);
    // nothing flagged, so this auto quest closed with no card: the counts are in the event and the artifact
    expect(h.events().find((e) => e.type === "run.verified")!.data).toMatchObject({ calls: 5, checked: 3, flagged: 0, invalidRereads: 2 });
    const art = verifyArtifact(h, q.id);
    expect(art.invalidRereads).toBe(2);
    expect(art.fields.map((f) => [f.label, f.labelDisplay, f.needsHumanCheck, f.invalidReread, f.reason ?? null])).toEqual([
      ["Full Name:", "Full Name", false, false, null],
      ["Email:", "Email", false, true, "invalid re-read: it is the field's own label"],
      ["Home Address", "Home Address", false, true, 'invalid re-read: it is the pass-1 value of "Full Name"'],
      ["Phone", "Phone", false, false, null],
      ["Work Phone", "Work Phone", false, false, null],
    ]);
    expect(h.repo.getTask(q.id)!.state).toBe("done");
  });

  it("a flagged field shows its label without the colon on the card; the raw label stays in the file", async () => {
    const fields = [{ label: "Full Name::  ", value: "Dalen Quil feathers", empty: false }];
    const h = verifyHarness(fields, { "Full Name": JSON.stringify({ value: "Dalen Quilfeather", empty: false }) });
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image] });
    await h.go();
    expect(summary(h, q.id).flagged).toEqual([expect.objectContaining({ label: "Full Name::  ", labelDisplay: "Full Name", reason: "the two readings differ" })]);
    expect(JSON.parse(readFileSync(h.file(), "utf8")).fields[0].label).toBe("Full Name::  ");
  });

  it("a reply that is not an answer is flagged and the pass goes on; a failed call ends the pass and flags the rest", async () => {
    const fields = [...["A", "B", "C", "D"].map((label) => ({ label, value: label.toLowerCase(), empty: false })), { label: "E", value: "", empty: true }];
    const h = verifyHarness([fields[4]!, ...fields.slice(0, 4)], { ...agree(fields), E: '"maybe"', A: "the value is a", C: { content: "", status: 500 } });
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image] });
    await h.go();
    expect(h.server.turns).toHaveLength(5); // extraction, E, A, B, C (failed); D never asked
    const v = summary(h, q.id) as Summary & { flagged: Array<{ label: string; pass2: unknown; reason: string }> };
    expect(v.calls).toBe(4);
    expect(v.checked).toBe(1);
    expect(v.flagged.map((f) => [f.label, f.pass2, f.reason])).toEqual([
      ["E", null, "not re-read: the re-read was not yes or no"],
      ["A", null, "not re-read: the re-read was not a reading"],
      ["C", null, expect.stringMatching(/^not re-read: a re-read failed \(local model server HTTP 500/)],
      ["D", null, expect.stringMatching(/^not re-read: a re-read failed/)],
    ]);
  });

  it("no room under the token cap: the pass is skipped, said so, and every field is flagged as unchecked", async () => {
    const h = verifyHarness(READ.fields, agree(READ.fields));
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], title: "Capped form" });
    const cap = h.orch.estimateFor(h.repo, h.repo.getTask(q.id)!) + 10; // room for the extraction, not for the re-reads
    h.rt.store.db.sqlite.prepare("UPDATE tasks SET token_cap = ? WHERE id = ?").run(cap, q.id);
    await h.go();
    expect(h.server.turns).toHaveLength(1);
    expect(h.progress(q.id).filter((e) => String(e.data.stage).startsWith("verify")).map((e) => e.data.label)).toEqual([
      "Verify skipped (token cap) — flagging 2 fields unchecked",
    ]);
    const v = summary(h, q.id) as Summary & { flagged: Array<{ reason: string }> };
    expect(v).toMatchObject({ calls: 0, flaggedTotal: 2, skipped: `it would pass the task's token cap ${cap}` });
    expect(v.flagged.every((f) => f.reason === `not re-read: it would pass the task's token cap ${cap}`)).toBe(true);
    expect(h.events().some((e) => e.type === "task.cap_held" && String(e.data.reason).startsWith("no verify pass"))).toBe(true);
  });

  it("re-reads at most 40 fields; the rest are flagged as over the cap", async () => {
    const fields = Array.from({ length: 42 }, (_, i) => ({ label: `F${i}`, value: `v${i}`, empty: false }));
    const h = verifyHarness(fields, agree(fields));
    await h.rt.live.setEnabled(true);
    await h.upload();
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [h.image] });
    await h.go();
    expect(h.server.turns).toHaveLength(41);
    expect(summary(h, q.id).flagged).toEqual([expect.objectContaining({ label: "F40", reason: "not re-read: over the 40-field verify cap" }), expect.objectContaining({ label: "F41" })]);
  });

  it("fewer fields than expectedFields: the quest is flagged possibly incomplete for the owner, and nothing is guessed", async () => {
    const h = verifyHarness(READ.fields, agree(READ.fields));
    await h.rt.live.setEnabled(true);
    await h.upload();
    const short = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], reviewMode: "auto", expectedFields: 12 });
    await h.go();
    // the verify pass asks only about the fields pass 1 listed
    expect(h.server.turns).toHaveLength(3);
    expect(JSON.parse(readFileSync(h.file(), "utf8"))).toEqual(READ);
    expect(h.repo.getTask(short.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: possibly incomplete (2 of 12 expected fields listed)" });
    expect((h.card(short.id)!.payload.structuredOutput as { fields: unknown }).fields).toEqual({ listed: 2, expected: 12, possiblyIncomplete: true, possiblyExtra: false });
    expect(verifyArtifact(h, short.id)).toMatchObject({ fieldsListed: 2, expectedFields: 12, possiblyIncomplete: true });
    expect(h.events().find((e) => e.type === "run.verified")!.data).toMatchObject({ fieldsListed: 2, expectedFields: 12, possiblyIncomplete: true });

    // exactly as many as expected is not flagged: an auto quest closes
    const ok = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], reviewMode: "auto", expectedFields: 2, title: "Exact 2", outputPath: "forms/ok2.json" });
    await h.go();
    expect(h.repo.getTask(ok.id)!.state).toBe("done");
  });

  it("more fields than expectedFields: the quest is flagged possibly extra for the owner, on the same path, and nothing is dropped", async () => {
    const h = verifyHarness(READ.fields, agree(READ.fields));
    await h.rt.live.setEnabled(true);
    await h.upload();
    const over = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], reviewMode: "auto", expectedFields: 1 });
    await h.go();
    expect(h.server.turns).toHaveLength(3); // no extra call: the count alone flags it
    expect(JSON.parse(readFileSync(h.file(), "utf8"))).toEqual(READ);
    expect(h.repo.getTask(over.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: possibly extra fields (2 listed, 1 expected)" });
    expect((h.card(over.id)!.payload.structuredOutput as { fields: unknown }).fields).toEqual({ listed: 2, expected: 1, possiblyIncomplete: false, possiblyExtra: true });
    expect(verifyArtifact(h, over.id)).toMatchObject({ fieldsListed: 2, expectedFields: 1, possiblyIncomplete: false, possiblyExtra: true });
    expect(h.events().find((e) => e.type === "run.verified")!.data).toMatchObject({ fieldsListed: 2, expectedFields: 1, possiblyExtra: true });
    // the card lists every field as written, blanks marked
    expect((h.card(over.id)!.payload.structuredOutput as { fieldList: unknown }).fieldList).toEqual(READ.fields);
    // and with a field flagged too, both reasons are on the quest
    const v = verifyHarness(READ.fields, { ...agree(READ.fields), Allergies: '"yes"' });
    await v.rt.live.setEnabled(true);
    await v.upload();
    const both = await v.quest({ assigneeId: v.hero().id, inputs: [v.image], expectedFields: 1 });
    await v.go();
    expect(v.repo.getTask(both.id)!.stateReason).toBe("waiting for owner review: possibly extra fields (2 listed, 1 expected); 1 field needs a human check");
  });

  it("with fields flagged too, both reasons go on the quest; without an image the count is still checked", async () => {
    const h = verifyHarness(READ.fields, { ...agree(READ.fields), Allergies: '"yes"' });
    await h.rt.live.setEnabled(true);
    await h.upload();
    const both = await h.quest({ assigneeId: h.hero().id, inputs: [h.image], expectedFields: 3 });
    await h.go();
    expect(h.repo.getTask(both.id)!.stateReason).toBe("waiting for owner review: possibly incomplete (2 of 3 expected fields listed); 1 field needs a human check");

    const noImage = await h.quest({ assigneeId: h.hero().id, reviewMode: "auto", expectedFields: 5, title: "No image", outputPath: "forms/plain.json" });
    const before = h.server.turns.length;
    await h.go();
    expect(h.server.turns.length - before).toBe(1); // no verify pass without an image
    expect(h.repo.getTask(noImage.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: possibly incomplete (2 of 5 expected fields listed)" });
    const check = h.card(noImage.id)!.payload.structuredOutput as Record<string, unknown>;
    expect(check.fields).toEqual({ listed: 2, expected: 5, possiblyIncomplete: true, possiblyExtra: false });
    expect(check).not.toHaveProperty("verify");
  });

  it("runs only for the form shape with an image: another schema, or no image, makes no extra calls", async () => {
    const other = { type: "object", properties: { names: { type: "array", items: { type: "string" } } }, required: ["names"] };
    const a = harness(() => JSON.stringify({ names: ["Mira"] }));
    await a.rt.live.setEnabled(true);
    await a.upload();
    const qa = await a.quest({ assigneeId: a.hero().id, inputs: [a.image], outputSchema: other });
    await a.go();
    expect(a.server.turns).toHaveLength(1);
    expect(a.card(qa.id)!.payload.structuredOutput).not.toHaveProperty("fields");

    const b = verifyHarness(READ.fields, agree(READ.fields));
    await b.rt.live.setEnabled(true);
    const q = await b.quest({ assigneeId: b.hero().id });
    await b.go();
    expect(b.server.turns).toHaveLength(1);
    expect(b.card(q.id)!.payload.structuredOutput).not.toHaveProperty("verify");
  });

  it("invalid pass-1 output is never verified", async () => {
    const h = verifyHarness([], {});
    h.server.reply = () => "not json";
    await h.rt.live.setEnabled(true);
    await h.upload();
    await h.quest({ assigneeId: h.hero().id, inputs: [h.image] });
    await h.go();
    expect(h.server.turns).toHaveLength(1);
    expect(h.events().some((e) => e.type === "run.verified")).toBe(false);
  });
});

describe("display labels and the invalid re-read rule (unit)", () => {
  it("strips trailing colons and whitespace, nothing else", () => {
    expect(["Full Name:", "Full Name::  ", " Email : ", "Note：", "Time 10:30", "Ratio: 1:2", "A\n  B:"].map(displayLabel)).toEqual(["Full Name", "Full Name", "Email", "Note", "Time 10:30", "Ratio: 1:2", "A B"]);
  });

  it("checks agreement before the invalid rule, and compares labels without colon or case", () => {
    const fields = [
      { label: "Phone:", value: "555", empty: false },
      { label: "Fax", value: "555", empty: false },
      { label: "Email", value: "", empty: true },
      { label: "City", value: "Oslo", empty: false },
    ];
    expect(compareReadings(fields, 1, { value: "555", empty: false }, null)).toMatchObject({ needsHumanCheck: false, invalidReread: false });
    expect(compareReadings(fields, 0, { value: "phone", empty: false }, null)).toMatchObject({ needsHumanCheck: false, invalidReread: true });
    expect(compareReadings(fields, 3, { value: "555", empty: false }, null)).toMatchObject({ needsHumanCheck: false, invalidReread: true, reason: 'invalid re-read: it is the pass-1 value of "Phone"' });
    // a blank field's value ("") is never "another field's value"
    expect(compareReadings(fields, 3, { value: "", empty: true }, null)).toMatchObject({ needsHumanCheck: true, invalidReread: false });
    expect(compareReadings(fields, 3, { value: "Bergen", empty: false }, null)).toMatchObject({ needsHumanCheck: true, reason: "the two readings differ" });
    expect(compareReadings(fields, 2, { written: "no" }, null)).toMatchObject({ check: "blank", needsHumanCheck: false });
    expect(compareReadings(fields, 2, { written: "yes" }, null)).toMatchObject({ check: "blank", needsHumanCheck: true });
    expect(parseBlankAnswer(' "yes" ')).toEqual({ written: "yes" });
    for (const bad of ["yes", '"Yes"', '{"answer":"no"}', ""]) expect(parseBlankAnswer(bad)).toBeNull();
  });
});

/** A real RGB PNG (filter 0 rows, stored without CRC checks being relied on by the reader), `height` rows of shade y. */
function realPng(width: number, height: number): Buffer {
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, (y * 5) & 0xff)]));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

describe("tiled extraction of a form quest (M3e, fake model)", () => {
  const SCAN = realPng(12, 40);
  // the M4 demo form's sizes: 900x651, and the held-out copy at device scale 2
  const FORM_1X = realPng(900, 651);
  const FORM_2X = realPng(1800, 1302);
  const scanImage = { scope: "shared", kind: "image", label: "scan.png", mediaType: "image/png", sha256: sha(SCAN), bytes: SCAN.byteLength };
  const stripOf = (t: FakeLocalTurn) => Number(/\.png \(strip (\d) of 2\)/.exec(t.user)?.[1] ?? 0);
  const pngOf = (url: string) => Buffer.from(url.replace(/^data:image\/png;base64,/, ""), "base64");
  /** Strip 1 reads Name and a blank Phone; strip 2 reads Phone (filled) and Town. The re-reads agree with the merge. */
  const MERGED = { name: "Ada Quill", phone: "555-0101", town: "Marrow" } as Record<string, string>;
  const reply = (lists: Record<number, string>) => (t: FakeLocalTurn): string => {
    if (formatName(t) === "quest_output") return lists[stripOf(t)] ?? "no strip";
    if (formatName(t) === "blank_check") return '"no"';
    const v = MERGED[askedLabel(t).toLowerCase()];
    return JSON.stringify({ value: v ?? "", empty: !v });
  };
  const STRIPS = { 1: JSON.stringify({ fields: [{ label: "Name:", value: "Ada Quill", empty: false }, { label: "Phone:", value: "", empty: true }] }), 2: JSON.stringify({ fields: [{ label: "phone", value: "555-0101", empty: false }, { label: "Town", value: "Marrow", empty: false }] }) };

  it("is posted only for the form schema with exactly one shared PNG the host can cut", async () => {
    const h = harness();
    const e = h.hero();
    await h.upload(SCAN);
    await h.upload();
    const post = (body: object) => h.call("POST", `/companies/${h.cid}/tasks`, { title: "Read", spec: "s", allowedTools: ["workspace.write"], outputSchema: FORM, outputPath: "forms/x.json", assigneeId: e.id, ...body });
    expect((await post({ outputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] }, inputs: [scanImage], extractionTiles: 2 })).text).toMatch(/extractionTiles needs the form outputSchema/);
    expect((await post({ inputs: [], extractionTiles: 2 })).text).toMatch(/exactly one shared image input, a PNG \(this quest has 0/);
    expect((await post({ inputs: [scanImage, { ...h.image, label: "b.png" }], extractionTiles: 2 })).text).toMatch(/this quest has 2 image input/);
    expect((await post({ inputs: [{ ...scanImage, scope: "private" }], extractionTiles: 2 })).text).toMatch(/: private, image\/png/);
    // the harness's stand-in PNG is only a signature: it cannot be cut, and the post says so
    const r = await post({ inputs: [h.image], extractionTiles: 2 });
    expect([r.status, r.json.error]).toEqual([400, 'extractionTiles cannot cut "form_a.png" into strips: it is not a PNG']);
    expect((await post({ inputs: [scanImage], extractionTiles: 5 })).status).toBe(400);
    const ok = await post({ inputs: [scanImage], extractionTiles: 2 });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.json.extractionTiles).toBe(2);
    expect((await post({ title: "Whole", inputs: [scanImage], extractionTiles: 1 })).json.extractionTiles).toBeNull();
    // the pre-run estimate charges one whole call per strip
    const tiled = h.repo.getTask(ok.json.id)!;
    expect(h.orch.estimateFor(h.repo, tiled)).toBe(2 * h.orch.estimateFor(h.repo, { ...tiled, extractionTiles: null }));
  });

  it("one greedy call per strip, each naming its strip with the strip's own size and hash; the host merges, records the conflict, and verifies on the whole image", async () => {
    const h = harness(reply(STRIPS));
    await h.rt.live.setEnabled(true);
    await h.upload(SCAN);
    const hero = h.hero();
    const q = await h.quest({ assigneeId: hero.id, inputs: [scanImage], extractionTiles: 2, outputPath: "forms/scan.json" });
    await h.go();
    const progress = h.progress(q.id);
    const runId = h.repo.listRuns({ taskId: q.id })[0]!.id;
    expect(progress.map(({ data }) => [data.stage, data.label])).toEqual([
      ["read_image", "Reading form image…"],
      ["slice", "Slicing form into 2 strips…"],
      ["read_strip", "Reading strip 1/2…"],
      ["read_strip", "Reading strip 2/2…"],
      ["merge", "Merging fields from 2 strips…"],
      ["write_structured", "Writing structured output…"],
      ["verify", "Verifying fields (1/3)…"],
      ["verify", "Verifying fields (2/3)…"],
      ["verify", "Verifying fields (3/3)…"],
      ["prepare_review", "Writing output & preparing owner review…"],
    ]);
    for (const e of progress) expect(e).toMatchObject({ entity: "run", entityId: runId, data: { employeeId: hero.id, taskId: q.id } });

    const extraction = h.server.turns.filter((t) => formatName(t) === "quest_output");
    expect(extraction.map(stripOf)).toEqual([1, 2]);
    const bounds = stripBounds(40, 2);
    for (const [i, t] of extraction.entries()) {
      expect(t.images).toHaveLength(1);
      const strip = pngOf(t.images[0]!);
      expect(pngInfo(strip)).toMatchObject({ width: 12, height: bounds[i]!.height });
      expect(t.user).toContain(`label: scan.png (strip ${i + 1} of 2)\nImage attached to this message (image/png, ${strip.byteLength} bytes, sha256 ${sha(strip)}).`);
      expect(t.user).not.toContain(sha(SCAN));
      expect(t.temperature).toBe(0);
    }
    // the file is the merge: Phone from strip 2 (non-blank beats blank; the kept reading keeps its own label), in first-seen order
    expect(JSON.parse(readFileSync(h.file("forms/scan.json"), "utf8"))).toEqual({ fields: [{ label: "Name:", value: "Ada Quill", empty: false }, { label: "phone", value: "555-0101", empty: false }, { label: "Town", value: "Marrow", empty: false }] });
    const art = h.repo.listArtifacts(q.id).find((a) => a.path.endsWith(`${q.id}.tiles.json`))!;
    const tiles = JSON.parse(readFileSync(join(evidenceRoot(h.dataDir, h.cid), art.sha256), "utf8"));
    expect(tiles).toMatchObject({ path: "forms/scan.json", image: "scan.png", tiles: 2, overlap: 0.15, fields: [{ label: "Name:", strip: 1 }, { label: "phone", strip: 2 }, { label: "Town", strip: 2 }] });
    expect(tiles.strips.map((s: { index: number; top: number; height: number; valid: boolean; fields: number }) => [s.index, s.top, s.height, s.valid, s.fields])).toEqual([[1, 0, bounds[0]!.height, true, 2], [2, bounds[1]!.top, bounds[1]!.height, true, 2]]);
    expect(tiles.conflicts).toEqual([{ label: "phone", a: { strip: 1, value: "", empty: true }, b: { strip: 2, value: "555-0101", empty: false }, rule: "non-blank beats blank", kept: 2 }]);
    expect(h.events().find((e) => e.type === "run.tiled")!.data).toMatchObject({ tiles: 2, fieldsMerged: 3, conflicts: 1 });

    // the verify pass asks about the merged fields, on the whole image
    const verify = h.server.turns.filter((t) => formatName(t) !== "quest_output");
    expect(verify).toHaveLength(3);
    for (const t of verify) expect(pngOf(t.images[0]!).equals(SCAN)).toBe(true);
    expect(h.card(q.id)!.payload.structuredOutput).toMatchObject({ valid: true, written: true, verify: { checked: 3, flaggedTotal: 0 } });
    // every call is on the run's meter
    const [run] = h.repo.listRuns({ taskId: q.id });
    expect(run!.tokensIn).toBe(h.server.turns.reduce((n, t) => n + Math.ceil((t.system.length + t.user.length) / 4), 0));
  });

  it("a strip conflict becomes a hint on its field on the card, from the tiles record: no extra call, and an auto quest waits for the owner", async () => {
    const h = harness(reply(STRIPS));
    await h.rt.live.setEnabled(true);
    await h.upload(SCAN);
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [scanImage], extractionTiles: 2, outputPath: "forms/scan.json", reviewMode: "auto" });
    await h.go();
    // 2 strips + 3 re-reads, as without the hint
    expect(h.server.turns).toHaveLength(5);
    const check = h.card(q.id)!.payload.structuredOutput as Record<string, unknown>;
    expect(check.conflicts).toEqual([{ label: "phone", a: { strip: 1, value: "", empty: true }, b: { strip: 2, value: "555-0101", empty: false }, rule: "non-blank beats blank", kept: 2 }]);
    expect(check.fieldList).toEqual([{ label: "Name:", value: "Ada Quill", empty: false }, { label: "phone", value: "555-0101", empty: false }, { label: "Town", value: "Marrow", empty: false }]);
    expect(check.verify).toMatchObject({ flaggedTotal: 0 });
    expect(h.repo.getTask(q.id)).toMatchObject({ state: "review", stateReason: "waiting for owner review: 1 field read differently in two strips" });

    // strips that agree leave no hint, and an auto quest closes
    const same = JSON.stringify({ fields: [{ label: "Name", value: "Ada Quill", empty: false }] });
    const a = harness(reply({ 1: same, 2: same }));
    await a.rt.live.setEnabled(true);
    await a.upload(SCAN);
    const ok = await a.quest({ assigneeId: a.hero().id, inputs: [scanImage], extractionTiles: 2, outputPath: "forms/scan.json", reviewMode: "auto" });
    await a.go();
    expect(a.repo.getTask(ok.id)!.state).toBe("done");
    expect(a.repo.listApprovals({ kind: "decision" }).find((x) => x.payload.taskId === ok.id)).toBeUndefined();
  });

  it("a form quest with no cap of its own gets FORM_TOKEN_CAP, so a 14-field tiled form at the demo size keeps its verify pass under a 20,000 company cap", async () => {
    const fields = Array.from({ length: 14 }, (_, i) => ({ label: `Field ${i + 1}`, value: i % 4 === 3 ? "" : `value ${i + 1}`, empty: i % 4 === 3 }));
    const half = (n: number) => JSON.stringify({ fields: n === 1 ? fields.slice(0, 8) : fields.slice(6) });
    const answer = (t: FakeLocalTurn): string => {
      if (formatName(t) === "quest_output") return half(stripOf(t));
      if (formatName(t) === "blank_check") return '"no"';
      const f = fields.find((x) => x.label === askedLabel(t));
      return JSON.stringify({ value: f?.value ?? "", empty: !f?.value });
    };
    const h = harness(answer, 20_000);
    const formImage = { ...scanImage, label: "form_1x.png", sha256: sha(FORM_1X), bytes: FORM_1X.byteLength };
    const e = h.hero();
    await h.rt.live.setEnabled(true);
    await h.upload(FORM_1X);
    const q = await h.quest({ assigneeId: e.id, inputs: [formImage], extractionTiles: 2, outputPath: "forms/scan.json", expectedFields: 14 });
    expect(h.repo.getTask(q.id)!.tokenCap).toBe(FORM_TOKEN_CAP);
    // the company's cap stays the default elsewhere: a form schema without an image, and a quest without a schema
    const noImage = await h.quest({ assigneeId: e.id, title: "No image", outputPath: "forms/b.json" });
    expect(h.repo.getTask(noImage.id)!.tokenCap).toBe(20_000);
    const plain = await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Plain", spec: "s", assigneeId: e.id, inputs: [formImage] });
    expect(plain.json.tokenCap).toBe(20_000);
    // an owner's own cap is kept
    const own = await h.call("POST", `/companies/${h.cid}/tasks`, { title: "Own cap", spec: "s", assigneeId: e.id, allowedTools: ["workspace.write"], outputSchema: FORM, outputPath: "forms/own.json", inputs: [formImage], tokenCap: 20_000, extractionTiles: 2 });
    expect(own.json.tokenCap).toBe(20_000);
    for (const id of [noImage.id, plain.json.id, own.json.id]) h.repo.transitionTask(id, ["queued"], "cancelled", { stateReason: "not part of this run" });
    await h.go();

    // 2 strips + 14 re-reads; nothing skipped, nothing flagged
    expect(h.server.turns.filter((t) => formatName(t) === "quest_output")).toHaveLength(2);
    expect(h.server.turns.filter((t) => formatName(t) !== "quest_output")).toHaveLength(14);
    expect(h.card(q.id)!.payload.structuredOutput).toMatchObject({ fields: { listed: 14, expected: 14, possiblyIncomplete: false, possiblyExtra: false }, verify: { skipped: null, calls: 14, flaggedTotal: 0 } });
    expect(h.events().some((ev) => ev.type === "task.cap_held")).toBe(false);

    // the same quest under the old 20,000 default: the verify pass would be skipped
    const old = harness(answer, 20_000);
    const oldImage = formImage;
    await old.rt.live.setEnabled(true);
    await old.upload(FORM_1X);
    const capped = await old.quest({ assigneeId: old.hero().id, inputs: [oldImage], extractionTiles: 2, outputPath: "forms/scan.json", expectedFields: 14, tokenCap: 20_000 });
    await old.go();
    expect((old.card(capped.id)!.payload.structuredOutput as { verify: { skipped: string } }).verify.skipped).toBe("it would pass the task's token cap 20000");
  });

  it("images are charged by their MiniCPM-V slices: at twice the resolution the same 14-field form would pass FORM_TOKEN_CAP, so the verify pass is skipped", async () => {
    // M4: the 2x demo form ran its verify pass on a fixed 1,024-token charge per image and used 40,867 tokens against 40,000.
    const fields = Array.from({ length: 14 }, (_, i) => ({ label: `Field ${i + 1}`, value: i % 4 === 3 ? "" : `value ${i + 1}`, empty: i % 4 === 3 }));
    const answer = (t: FakeLocalTurn): string => {
      if (formatName(t) === "quest_output") return JSON.stringify({ fields: stripOf(t) === 1 ? fields.slice(0, 8) : fields.slice(6) });
      if (formatName(t) === "blank_check") return '"no"';
      const f = fields.find((x) => x.label === askedLabel(t));
      return JSON.stringify({ value: f?.value ?? "", empty: !f?.value });
    };
    const run = async (png: Buffer, label: string) => {
      const h = harness(answer, 20_000);
      await h.rt.live.setEnabled(true);
      await h.upload(png);
      const q = await h.quest({ assigneeId: h.hero().id, inputs: [{ ...scanImage, label, sha256: sha(png), bytes: png.byteLength }], extractionTiles: 2, outputPath: `forms/${label.replace(".png", "")}.json`, expectedFields: 14 });
      const estimate = h.orch.estimateFor(h.repo, h.repo.getTask(q.id)!);
      await h.go();
      const verify = (h.card(q.id)!.payload.structuredOutput as { verify: { skipped: string | null; calls: number; flaggedTotal: number } }).verify;
      return { estimate, verify, extraction: h.server.turns.filter((t) => formatName(t) === "quest_output").length, tokenCap: h.repo.getTask(q.id)!.tokenCap };
    };
    const x1 = await run(FORM_1X, "form_1x.png");
    const x2 = await run(FORM_2X, "form_2x.png");
    expect([x1.tokenCap, x2.tokenCap]).toEqual([FORM_TOKEN_CAP, FORM_TOKEN_CAP]);
    // two strips each: 900x352 is 4 pieces (1,024 tokens), 1800x704 is 9 (2,304); the rest of the prompt is the same
    expect(x2.estimate - x1.estimate).toBeGreaterThanOrEqual(2 * (2304 - 1024) - 20);
    expect(x2.estimate - x1.estimate).toBeLessThanOrEqual(2 * (2304 - 1024) + 20);
    expect([x1.extraction, x2.extraction]).toEqual([2, 2]);
    expect(x1.verify).toMatchObject({ skipped: null, calls: 14, flaggedTotal: 0 });
    // 14 re-reads of the whole 1800x1302 image (10 pieces, 2,560 tokens each) do not fit: skipped, every field flagged
    expect(x2.verify).toMatchObject({ skipped: `it would pass the task's token cap ${FORM_TOKEN_CAP}`, calls: 0, flaggedTotal: 14 });
  });

  it("accepting a form records an approved Score decision: the output's sha256 as evidence, the flags as dissent, found by asking why", async () => {
    const h = harness(reply(STRIPS));
    await h.rt.live.setEnabled(true);
    await h.upload(SCAN);
    const demo = { ...scanImage, label: "demo_intake.png" };
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [demo], extractionTiles: 2, outputPath: "forms/demo_intake.json", expectedFields: 4, title: "Digitize the clinic intake form" });
    await h.go();
    const card = h.card(q.id)!;
    const out = h.repo.listArtifacts(q.id).find((x) => x.root === "workspace" && x.path === "forms/demo_intake.json")!;
    const turns = h.server.turns.length;

    // nothing in memory before the verdict
    const ask = async () => (await h.call("GET", `/companies/${h.cid}/memory/search?q=${encodeURIComponent("Why did we accept the demo_intake form?")}`)).json.decisions as Array<Record<string, any>>;
    expect(await ask()).toEqual([]);
    const r = await h.call("POST", `/companies/${h.cid}/approvals/${card.id}/approve`, { note: "checked the phone against the scan" });
    expect(r.status, r.text).toBe(200);
    expect(h.repo.getTask(q.id)!.state).toBe("done");
    expect(h.server.turns.length).toBe(turns); // no model call

    const [d, ...rest] = await ask();
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ kind: "decision", status: "approved", title: "Accept form demo_intake.png: Digitize the clinic intake form" });
    expect(d!.text).toBe(`Accept forms/demo_intake.json as written (sha256 ${out.sha256})`);
    expect(d!.evidence).toEqual([expect.objectContaining({ stance: "for", digest: out.sha256 })]);
    expect(d!.rationale).toContain('The owner accepted quest "Digitize the clinic intake form" after review: checked the phone against the scan');
    expect(d!.rationale).toContain(`read from demo_intake.png (sha256 ${sha(SCAN)})`);
    expect(d!.rationale).toContain("3 fields listed (4 expected), 0 blank.");
    expect(d!.dissent).toEqual([
      { by: "field count", note: "possibly incomplete: 3 of 4 expected fields listed" },
      { by: "strip merge", note: 'phone: strip 1 read (blank), strip 2 read "555-0101"; kept strip 2 (non-blank beats blank)' },
    ]);
    // the evidence source is the reviewed file, byte for byte, and the decision was approved by the owner, not left in the inbox
    const score = scoreFor(h.rt.store, h.cid);
    const src = score.getSource(d!.evidence[0].recordId)!;
    expect([src.kind, src.contentHash, src.content]).toEqual(["run_output", out.sha256, readFileSync(h.file("forms/demo_intake.json"), "utf8")]);
    expect(score.getDecision(d!.id)).toMatchObject({ status: "approved", topic: "form review", decidedBy: "owner:owner", originRunId: card.payload.runId });
    expect(h.repo.listApprovals({ status: "pending" }).filter((x) => x.payload.type === "score_decision")).toEqual([]);
    expect(h.events().find((e) => e.type === "quest.reviewed")!.data).toMatchObject({ verdict: "accepted", decisionId: d!.id });
  });

  it("rejecting a form, or accepting a quest with no structured output, records no decision", async () => {
    const h = harness(reply(STRIPS));
    await h.rt.live.setEnabled(true);
    await h.upload(SCAN);
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [{ ...scanImage, label: "demo_intake.png" }], extractionTiles: 2, outputPath: "forms/demo_intake.json" });
    await h.go();
    expect((await h.call("POST", `/companies/${h.cid}/approvals/${h.card(q.id)!.id}/reject`, { note: "the phone is wrong" })).status).toBe(200);
    expect(scoreFor(h.rt.store, h.cid).listDecisions()).toEqual([]);
    expect(scoreFor(h.rt.store, h.cid).listSources()).toEqual([]);
  });

  it("a strip whose reply does not match the schema ends the extraction: that reply is checked, nothing is written", async () => {
    const h = harness(reply({ 1: "Name: Ada", 2: STRIPS[2] }));
    await h.rt.live.setEnabled(true);
    await h.upload(SCAN);
    const q = await h.quest({ assigneeId: h.hero().id, inputs: [scanImage], extractionTiles: 2, outputPath: "forms/scan.json" });
    await h.go();
    expect(h.server.turns).toHaveLength(1);
    expect(h.progress(q.id).map((e) => e.data.stage)).toEqual(["read_image", "slice", "read_strip", "prepare_review"]);
    expect(existsSync(h.file("forms/scan.json"))).toBe(false);
    expect(h.card(q.id)!.payload.structuredOutput).toMatchObject({ valid: false, written: false, note: expect.stringMatching(/the reply is not JSON/) });
    expect(h.events().find((e) => e.type === "run.tiled")!.data).toMatchObject({ tiles: 2, strips: [{ index: 1, valid: false, fields: null }], fieldsMerged: null });
  });
});

describe("merging strips (unit)", () => {
  const f = (label: string, value: string, empty = value === "") => ({ label, value, empty });
  it("appends new labels in order, drops repeats, and settles conflicts by rule", () => {
    const m = mergeStripFields([
      [f("Name:", "Ada"), f("City", "Wren"), f("Phone", ""), f("Email", "a@x.test")],
      [f("name", "Ada"), f("CITY", "Wrenford"), f("Phone", "555"), f("Email", "b@x.test"), f("Town", "")],
      [f("Town", ""), f("Email:", ""), f("city", "Wrenhold")],
    ]);
    expect(m.fields).toEqual([f("Name:", "Ada"), f("CITY", "Wrenford"), f("Phone", "555"), f("Email", "a@x.test"), f("Town", "")]);
    expect(m.from).toEqual([1, 2, 2, 1, 2]);
    expect(m.conflicts.map((c) => [c.label, c.rule, c.kept])).toEqual([
      ["CITY", "longer value wins", 2],
      ["Phone", "non-blank beats blank", 2],
      ["Email", "equal length: earlier strip wins", 1],
      ["Email", "non-blank beats blank", 1],
      ["city", "equal length: earlier strip wins", 2],
    ]);
  });
});
