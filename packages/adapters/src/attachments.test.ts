// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2 image attachments at the adapter boundary: only the local transport sends them, only when told the model reads
// images, as the OpenAI content array; every cloud adapter refuses before anything leaves; bytes never show in JSON.
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { IMAGE_TOKEN_CEILING, imageAttachment, imageDataUrl } from "./attachments.js";
import { ChatgptDirectAdapter } from "./chatgpt-direct.js";
import { CodexAppServerAdapter } from "./codex.js";
import { LocalModelAdapter, localOptionsFromEnv, loopbackFetch, MAX_REQUEST_BYTES } from "./local.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";
import { fakeLocalServer } from "./testing/fake-local.js";
import { AdapterError, type ImageAttachment, type RunRequest } from "./types.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake scanned form, pixels elided")]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const B64 = PNG.toString("base64");
const image = (data: Uint8Array = PNG, meta: Partial<ImageAttachment> = {}) => imageAttachment({ label: "Intake form", mediaType: "image/png", sha256: sha(PNG), bytes: PNG.byteLength, ...meta }, data);

const req = (extra: Partial<RunRequest> = {}): RunRequest => ({
  runId: "run_1",
  companyId: "co_1",
  taskId: "tsk_1",
  employeeId: null,
  runIndex: 0,
  title: "Read the form",
  spec: "",
  persona: null,
  tier: "light",
  cwd: "/tmp",
  prompt: { prefix: "SYSTEM", body: "BODY", text: "SYSTEM\n\nBODY", prefixHash: "h" },
  ...extra,
});

describe("an image attachment", () => {
  it("shows only label, type, hash and size in JSON, spreads and inspect", () => {
    const a = image();
    for (const view of [JSON.stringify(a), JSON.stringify({ ...a }), inspect(a, { depth: 5 }), inspect({ req: req({ attachments: [a] }) }, { depth: 8 })]) {
      expect(view).not.toContain(B64);
      expect(view).not.toContain("fake scanned form");
      expect(view).not.toContain("<Buffer");
    }
    expect(JSON.parse(JSON.stringify(a))).toEqual({ kind: "image", label: "Intake form", mediaType: "image/png", sha256: sha(PNG), bytes: PNG.byteLength });
    expect(imageDataUrl(a)).toBe(`data:image/png;base64,${B64}`);
  });
});

describe("local transport with images", () => {
  const adapter = (vision: boolean) => {
    const server = fakeLocalServer({ reply: () => "Fields read." });
    return { server, a: new LocalModelAdapter({ baseUrl: "http://127.0.0.1:8080/v1", model: "minicpm-v", fetch: server.fetch, vision }) };
  };

  it("sends the exact OpenAI content array, and a plain string when there is no image", async () => {
    const { server, a } = adapter(true);
    expect(a.capabilities()).toMatchObject({ dataEgress: "none", vision: true });
    await a.run(req({ attachments: [image()] }), () => {});
    expect(server.requests.at(-1)!.body!.messages).toEqual([
      { role: "system", content: "SYSTEM" },
      { role: "user", content: [{ type: "text", text: "BODY" }, { type: "image_url", image_url: { url: `data:image/png;base64,${B64}` } }] },
    ]);
    await a.run(req(), () => {});
    expect(server.requests.at(-1)!.body!.messages).toEqual([
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "BODY" },
    ]);
  });

  it("without GUILDHOUSE_LOCAL_VISION=1 refuses an image turn and sends nothing", async () => {
    const { server, a } = adapter(false);
    expect(a.capabilities().vision).toBe(false);
    await expect(a.run(req({ attachments: [image()] }), () => {})).rejects.toMatchObject({ kind: "logic", message: expect.stringMatching(/GUILDHOUSE_LOCAL_VISION=1/) });
    expect(server.requests).toHaveLength(0);
    expect(localOptionsFromEnv({ GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1" }).vision).toBe(false);
    expect(localOptionsFromEnv({ GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", GUILDHOUSE_LOCAL_VISION: "true" }).vision).toBe(false);
    expect(localOptionsFromEnv({ GUILDHOUSE_LOCAL_BASE_URL: "http://127.0.0.1:8080/v1", GUILDHOUSE_LOCAL_VISION: "1" }).vision).toBe(true);
  });

  it("refuses bytes that no longer match the hash the host checked, naming only the hash", async () => {
    const { server, a } = adapter(true);
    const swapped = Buffer.from(PNG);
    swapped.writeUInt8(swapped.readUInt8(swapped.length - 1) ^ 1, swapped.length - 1);
    const err = (await a.run(req({ attachments: [image(swapped)] }), () => {}).catch((e: unknown) => e)) as AdapterError;
    expect(err).toBeInstanceOf(AdapterError);
    expect(err.message).toMatch(new RegExp(`sha256 ${sha(PNG).slice(0, 12)}`));
    expect(err.message).not.toContain(swapped.toString("base64"));
    expect(server.requests).toHaveLength(0);
  });

  it("estimates the ceiling for an image whose size it cannot read when the server reports no usage", async () => {
    const server = fakeLocalServer({ reply: () => ({ content: "ok", noUsage: true }) });
    const a = new LocalModelAdapter({ baseUrl: "http://127.0.0.1:8080/v1", model: "m", fetch: server.fetch, vision: true });
    const plain = await a.run(req(), () => {});
    const withImage = await a.run(req({ attachments: [image()] }), () => {});
    expect(withImage.usage.tokensIn - plain.usage.tokensIn).toBe(IMAGE_TOKEN_CEILING);
  });
});

describe("loopbackFetch request cap", () => {
  it("refuses a body over the cap before connecting", async () => {
    // Port 9 (discard) is not listened on; the size refusal must come first, so no connection error is seen.
    const err = await loopbackFetch("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: "x".repeat(MAX_REQUEST_BYTES + 1) }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toMatch(new RegExp(`over the ${MAX_REQUEST_BYTES}-byte limit`));
    const notString = await loopbackFetch("http://127.0.0.1:9/v1/x", { method: "POST", body: new Uint8Array([1]) }).catch((e: unknown) => e);
    expect(String((notString as Error).message)).toMatch(/string body/);
  });
});

describe("cloud adapters refuse image turns before sending anything", () => {
  it("chatgpt-direct, codex and openai-compatible", async () => {
    let fetched = 0;
    const spyFetch = (async () => {
      fetched++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    let spawned = 0;
    const adapters = [
      new ChatgptDirectAdapter({ auth: { accessToken: async () => "x", account: () => "", status: async () => ({ connected: true, planEnabled: true, registered: true, account: null, showPlanNotice: false }) }, fetch: spyFetch, env: {} }),
      new CodexAppServerAdapter({ env: {}, spawn: (() => (spawned++, { never: true })) as never }),
      new OpenAICompatibleAdapter({ baseUrl: "http://127.0.0.1:9", apiKey: "k", models: { default: "m" }, fetch: spyFetch }),
    ];
    for (const a of adapters) {
      expect(a.capabilities().dataEgress).toBe("cloud");
      expect(a.capabilities().vision ?? false).toBe(false);
      const err = (await a.run(req({ attachments: [image()] }), () => {}).catch((e: unknown) => e)) as AdapterError;
      expect(err).toBeInstanceOf(AdapterError);
      expect(err).toMatchObject({ kind: "logic", message: expect.stringMatching(/sends prompts off this machine, so it refuses image inputs/) });
      expect(err.message).not.toContain(B64);
    }
    expect(fetched).toBe(0);
    expect(spawned).toBe(0);
  });
});
