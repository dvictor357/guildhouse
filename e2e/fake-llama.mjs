// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// A fake OpenAI-compatible model server for the M4 demo spec (e2e/demo.spec.ts): plain node:http on 127.0.0.1 only, port
// from FAKE_LLAMA_PORT (default 4398). It is not a model and reads no image: every answer is scripted from the demo form's
// truth file, shaped like the quest's three response formats (quest_output per strip, field_reading, blank_check). The
// script puts two doubts in, so the review card has something to show:
//   - strip 1 reads Emergency Phone as blank, strip 2 reads it: a strip conflict (non-blank beats blank);
//   - the re-read of Allergies answers "Penicilin": a verify flag.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.FAKE_LLAMA_PORT ?? 4398);
const TRUTH = JSON.parse(readFileSync(fileURLToPath(new URL("../docs/spark/demo/demo_intake.truth.json", import.meta.url)), "utf8"));
const FIELDS = Object.entries(TRUTH).map(([label, v]) => ({ label, value: v === "EMPTY" ? "" : v, empty: v === "EMPTY" }));
const STRIP_1 = FIELDS.slice(0, 7).map((f) => (f.label === "Emergency Phone" ? { ...f, value: "", empty: true } : f));
const STRIP_2 = FIELDS.slice(5);
const REREAD = { Allergies: "Penicilin" };

const quoted = (text, re) => re.exec(text)?.[1] ?? "";
function answer(body) {
  const user = body.messages?.find((m) => m.role === "user")?.content;
  const text = typeof user === "string" ? user : (user ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const format = body.response_format?.json_schema?.name;
  if (format === "quest_output") return JSON.stringify({ fields: /\(strip 2 of 2\)/.test(text) ? STRIP_2 : STRIP_1 });
  if (format === "blank_check") return JSON.stringify("no");
  if (format === "field_reading") {
    const label = quoted(text, /Find the field labelled "([^"]*)"/);
    const f = FIELDS.find((x) => x.label === label);
    const value = REREAD[label] ?? f?.value ?? "";
    return JSON.stringify({ value, empty: !value });
  }
  return "[fake model] no scripted answer";
}

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
let extractionGate;
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/health") return send(res, 200, { status: "ok" });
    if (path.endsWith("/models")) return send(res, 200, { object: "list", data: [{ id: "fake-minicpm-v", object: "model" }] });
    if (req.method === "POST" && path === "/hold-extraction") {
      extractionGate ??= Promise.withResolvers();
      return send(res, 200, {});
    }
    if (req.method === "POST" && path === "/release-extraction") {
      extractionGate?.resolve();
      extractionGate = undefined;
      return send(res, 200, {});
    }
    if (!path.endsWith("/chat/completions") || req.method !== "POST") return send(res, 404, { error: "not found" });
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (body.response_format?.json_schema?.name === "quest_output" && extractionGate) await extractionGate.promise;
    const content = answer(body);
    const chars = JSON.stringify(body.messages ?? []).length;
    send(res, 200, { model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: Math.ceil(chars / 40), completion_tokens: Math.ceil(content.length / 4) } });
  });
});
server.listen(PORT, "127.0.0.1", () => console.log(`fake-llama on 127.0.0.1:${PORT}`));
