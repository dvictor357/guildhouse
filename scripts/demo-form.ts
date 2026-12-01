// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm demo:form` (M4 demo, docs/spark/demo.md): posts the demo form quest to a running Guildhouse over its HTTP API,
// the same calls the UI makes. It turns live mode on, makes the "Harbourline Front Desk" guild and its records clerk (or
// reuses them), uploads the form image, and posts a form quest: the form schema, 14 expected fields, 2 strips, human
// review. It never talks to the model server itself, and it never approves anything: the owner does that in the UI.
//
// Flags: --base=http://127.0.0.1:4317  --image=docs/spark/demo/demo_intake.png  --expected=14  --tiles=2
//        --wait (poll until the quest leaves running, then print its state; exit 3 if it is not in review)
//        --setup-only (live mode, the guild and its clerk, then stop: the owner posts the quest from the questboard)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { FORM_OUTPUT_SCHEMA, FORM_QUEST_CRITERIA, FORM_QUEST_SPEC } from "@covenant-hq/core";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const BASE = arg("base", "http://127.0.0.1:4317").replace(/\/+$/, "");
const IMAGE = resolve(arg("image", "docs/spark/demo/demo_intake.png"));
const EXPECTED = Number(arg("expected", "14"));
const TILES = Number(arg("tiles", "2"));
const WAIT = process.argv.includes("--wait");
const SETUP_ONLY = process.argv.includes("--setup-only");
const host = new URL(BASE).hostname;
if (host !== "127.0.0.1" && host !== "[::1]") {
  console.error(`demo:form only talks to a Guildhouse on this machine (127.0.0.1 or [::1]), not ${host}`);
  process.exit(2);
}

// The M3d/M3e quest wording, unchanged: nothing here was tuned on the demo forms. The questboard's "Read a form" posts the same.
const SPEC = FORM_QUEST_SPEC;
const CRITERIA = FORM_QUEST_CRITERIA;
const SCHEMA = FORM_OUTPUT_SCHEMA;
const GUILD = { slug: "harbourline-front-desk", name: "Harbourline Front Desk", mission: "Digitize paper intake forms for the owner to review." };

const session = (await (await fetch(`${BASE}/api/session`)).json()) as { token: string };
async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { "x-covenant-token": session.token, ...(body !== undefined && !raw ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : raw ? new Blob([new Uint8Array(body)]) : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

const live = await call<{ active: boolean; adapter: string; vision?: boolean; reason?: string }>("GET", "/live");
if (!live.active || live.adapter !== "local" || !live.vision) {
  console.error(`Local vision is not ready${live.reason ? `: ${live.reason}` : "."} Start llama-server, then make start (docs/spark/demo.md).`);
  process.exit(2);
}

type Company = { id: string; slug: string; name: string };
type Employee = { id: string; name: string; toolAllowlist: string[] };
const company = (await call<Company[]>("GET", "/companies")).find((c) => c.slug === GUILD.slug) ?? (await call<Company>("POST", "/companies", GUILD));
const hero =
  (await call<Employee[]>("GET", `/companies/${company.id}/employees`)).find((e) => e.name === "Ines" && e.toolAllowlist.includes("workspace.write")) ??
  (await call<Employee>("POST", `/companies/${company.id}/employees`, {
    name: "Ines",
    role: "Records clerk",
    persona: { voice: "plain and exact", values: "copy what is on the page, nothing more", dont: "guess a value that is not written" },
    sprite: { shirt: "#2f6f8f", hair: "#3b2a1a", skin: "#c99a74" },
    toolAllowlist: ["workspace.write"],
  }));

if (SETUP_ONLY) {
  console.log(JSON.stringify({ company: company.id, guild: company.name, hero: hero.id, setupOnly: true }));
  process.exit(0);
}

const png = readFileSync(IMAGE);
const sha256 = createHash("sha256").update(png).digest("hex");
const label = basename(IMAGE);
const stored = await call<{ sha256: string }>("POST", `/companies/${company.id}/inputs/blob`, new Uint8Array(png), { "content-type": "image/png" });
if (stored.sha256 !== sha256) throw new Error("the stored image's hash differs from the file's");
const quest = await call<{ id: string; state: string; tokenCap: number | null; created: boolean }>("POST", `/companies/${company.id}/tasks`, {
  title: `Digitize ${label}`,
  spec: SPEC,
  priority: "high",
  assigneeId: hero.id,
  acceptanceCriteria: CRITERIA,
  reviewMode: "human",
  allowedTools: ["workspace.write"],
  outputSchema: SCHEMA,
  outputPath: `forms/${label.replace(/\.png$/i, "")}.json`,
  expectedFields: EXPECTED,
  ...(TILES > 1 ? { extractionTiles: TILES } : {}),
  inputs: [{ scope: "shared", kind: "image", label, mediaType: "image/png", sha256, bytes: png.byteLength }],
});
console.log(JSON.stringify({ company: company.id, guild: company.name, hero: hero.id, quest: quest.id, created: quest.created, state: quest.state, tokenCap: quest.tokenCap, image: { label, sha256, bytes: png.byteLength } }));
if (!quest.created) console.log("This quest was already on the board; its original contract is kept.");

if (WAIT) {
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    const t = await call<{ state: string; stateReason: string | null }>("GET", `/companies/${company.id}/tasks/${quest.id}`);
    if (!["queued", "running"].includes(t.state)) {
      console.log(JSON.stringify({ quest: quest.id, state: t.state, stateReason: t.stateReason }));
      process.exitCode = t.state === "review" ? 0 : 3;
      break;
    }
    if (Date.now() > deadline) throw new Error(`quest ${quest.id} still ${t.state} after 15 minutes`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
