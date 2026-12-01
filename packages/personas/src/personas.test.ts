// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { deflateRawSync, crc32 } from "node:zlib";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENCY_SHAPES } from "./fixtures.js";
import { detectLicense, downloadGithubArchive, extractCopyright, FrontmatterError, githubArchiveUrl, inferTier, isUsableLicense, PackError, PackManifestSchema, parseFrontmatter, parseGithubUrl, parsePack, PersonaFrontmatterSchema, readFolder, readZip, resolveFolder, stripTopFolder, wantedFile, makeZip, type PackFiles, DEFAULT_LIMITS } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "chq-pack-"));
  dirs.push(d);
  return d;
};
const files = (map: Record<string, string>): PackFiles => ({ files: Object.entries(map).map(([path, s]) => ({ path, data: Buffer.from(s) })), warnings: [], skipped: 0 });
const MIT = "MIT License\n\nCopyright (c) 2025 Agency Author\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software";
const manifest = { name: "P", version: "1.0.0", license: "MIT", source: "https://example.invalid/p", copyright: "Copyright (c) 2026 Me" };
const persona = (fm: string, body = "You are helpful.") => `---\n${fm}\n---\n\n${body}\n`;

describe("frontmatter (restricted YAML)", () => {
  it("reads scalars, quotes, inline and block lists, block text, CRLF, BOM; keeps colons in plain values", () => {
    const r = parseFrontmatter(`\uFEFF---\r\nname: "Quoted: Name"\r\nrole: Dev\r\ndescription: Expert: does things # note\r\ntags: [a, "b, c"]\r\ntools:\r\n  - read\r\n  - write\r\nlong: >\r\n  one\r\n  two\r\n---\r\n\r\nBody\r\n`);
    expect(r).toEqual({ data: { name: "Quoted: Name", role: "Dev", description: "Expert: does things", tags: ["a", "b, c"], tools: ["read", "write"], long: "one two" }, body: "Body", warnings: [] });
  });
  it("no frontmatter → null; unclosed, nested, duplicate, anchors and tags → a clear error", () => {
    expect(parseFrontmatter("# just markdown")).toBeNull();
    for (const [src, msg] of [
      ["---\nname: x\n", /not closed/],
      ["---\na: [b, c\n---\n", /not closed with \]/],
      ["---\na: 1\na: 2\n---\n", /duplicate key/],
      ["---\na: &x 1\n---\n", /anchors/],
      ["---\na: *x\n---\n", /anchors/],
      ["---\na: !!python/object x\n---\n", /tags/],
      ["---\n  bad line\n---\n", /expected "key: value"/],
    ] as const)
      expect(() => parseFrontmatter(src), src).toThrow(msg);
    expect(() => parseFrontmatter("---\na: 1\n---\n")).not.toThrow(FrontmatterError);
  });
  it("__proto__ as a key does not touch the prototype", () => {
    const r = parseFrontmatter("---\n__proto__: polluted\n---\nx")!;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(r.data)).toBe(Object.prototype);
  });
});

describe("frontmatter shapes found in real files", () => {
  const fm = (head: string) => parseFrontmatter(`---\n${head}\n---\n\nBody`)!;

  it("plain text continued on indented lines folds to one line, with aligned keys", () => {
    expect(fm("name:        Some Agent\ndescription: First line\n             second: line\n             third line.\ncolor:       \"#112233\"").data).toEqual({ name: "Some Agent", description: "First line second: line third line.", color: "#112233" });
  });
  it("a blank line in continued text is a line break; a comment inside it is dropped; a value on the next line works", () => {
    expect(fm("a: one\n  two\n\n  three\nb: x").data).toEqual({ a: "one two\nthree", b: "x" });
    expect(fm("a: one # note\n  # comment\n  two").data.a).toBe("one two");
    expect(fm("a:\n  on the next line\n  and more\nb: x").data).toEqual({ a: "on the next line and more", b: "x" });
  });
  it("quoted text may continue too", () => {
    expect(fm('a: "one\n  two"').data.a).toBe("one two");
    expect(fm("a: 'it''s\n  fine'").data.a).toBe("it's fine");
  });
  it("`>` folds and keeps paragraphs, `|` keeps lines and relative indent; indicators and comments are accepted", () => {
    expect(fm("a: >\n  one\n  two\n\n  three\nb: x").data).toEqual({ a: "one two\nthree", b: "x" });
    expect(fm("a: |\n  one\n    two\n\n  three\nb: x").data).toEqual({ a: "one\n  two\n\nthree", b: "x" });
    for (const h of [">-", ">+", "|-", "|+", "|2", ">2-", "|-2", "> # note"]) expect(fm(`a: ${h}\n  text`).data.a, h).toBe("text");
    expect(fm("a: >\nb: x").data).toEqual({ a: "", b: "x" });
  });
  it("lists of maps and nested maps are skipped with a warning; keys after them still read", () => {
    const r = fm("name: A\nservices:\n  - name: Other\n    url: https://x.invalid\n    tier: free\n  - name: Second\n    tier: paid\nmeta:\n  owner: me\n  deep:\n    tier: strong\ninline: {tier: strong}\ngrid: [[1, 2], [3]]\nvibe: Calm");
    expect(r.data).toEqual({ name: "A", vibe: "Calm" });
    expect(r.warnings).toEqual(['frontmatter key "services" skipped: lists of maps are not read', 'frontmatter key "meta" skipped: nested maps are not read', 'frontmatter key "inline" skipped: nested maps are not read', 'frontmatter key "grid" skipped: nested lists are not read']);
  });
  it("a list at column 0, a flat list with colons in items, a list over several lines", () => {
    expect(fm("tools:\n- read\n- write\nb: x").data).toEqual({ tools: ["read", "write"], b: "x" });
    expect(fm("tools:\n  - Bash(git:*)\n  - 'a: b'").data.tools).toEqual(["Bash(git:*)", "a: b"]);
    expect(fm("tools: [a,\n  b]").data.tools).toEqual(["a", "b"]);
    expect(fm("services:\n- name: x\n  url: y\nb: z")).toMatchObject({ data: { b: "z" }, warnings: [expect.stringContaining("services")] });
  });
  it("anchors in a read value still fail; inside a skipped block nothing is read", () => {
    expect(() => fm("a: &x 1")).toThrow(/anchors/);
    expect(fm("services:\n  - name: &x 1\n    url: *x").warnings).toHaveLength(1);
  });
  it("text at column 0 under a key is still an error, not a guess", () => {
    expect(() => fm("description: one\ntwo words")).toThrow(/expected "key: value"/);
  });

  describe.each(AGENCY_SHAPES)("$file", ({ file, head, name, description, vibe, skipped }) => {
    const p = parsePack(files({ LICENSE: MIT, [file]: `---\n${head}\n---\n\nYou are a test persona.\n` }), { name: "x" });
    it("imports with no error", () => {
      expect(p.errors).toEqual([]);
      expect(p.personas).toHaveLength(1);
      expect(p.personas[0]).toMatchObject({ name, description, path: file, body: "You are a test persona." });
    });
    it("reads the fields around the nested block, and warns only about that block", () => {
      expect(parseFrontmatter(`---\n${head}\n---\nx`)!.data.vibe).toBe(vibe);
      expect(p.warnings).toEqual(skipped ? [`${file}: frontmatter key "services" skipped: lists of maps are not read`] : []);
    });
    it("a nested tier or name never reaches the persona", () => {
      expect(p.personas[0]!.inferred).toContain("tier");
      expect(p.personas[0]!.tier).not.toBe("free");
      expect(p.personas[0]!.name).toBe(name);
      expect(JSON.stringify(p.personas[0])).not.toContain("fixture.invalid");
    });
  });
});

describe("format v1 schema", () => {
  it("pack.json: valid passes; missing, unknown fields and a bad license or URL fail", () => {
    expect(PackManifestSchema.safeParse(manifest).success).toBe(true);
    expect(PackManifestSchema.safeParse({ ...manifest, license: "MIT OR Apache-2.0" }).success).toBe(true);
    for (const bad of [{ ...manifest, name: "" }, { ...manifest, extra: 1 }, { ...manifest, license: "my license!" }, { ...manifest, source: "javascript:alert(1)" }, { name: "x" }]) expect(PackManifestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("frontmatter: name, role, description required; tier, tools, tags optional and checked", () => {
    const ok = { name: "A", role: "B", description: "C" };
    expect(PersonaFrontmatterSchema.safeParse(ok).success).toBe(true);
    expect(PersonaFrontmatterSchema.safeParse({ ...ok, tier: "strong", tools: ["web_search", "Bash(git:*)"], tags: ["x"] }).success).toBe(true);
    for (const bad of [{ name: "A", role: "B" }, { ...ok, tier: "huge" }, { ...ok, tools: "web" }, { ...ok, tools: ["rm -rf /"] }]) expect(PersonaFrontmatterSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("one bad persona is a per-file error; the good ones still parse; a missing tier is inferred and flagged", () => {
    const p = parsePack(files({ "pack.json": JSON.stringify(manifest), LICENSE: MIT, "README.md": "# hi", "a.md": persona("name: A\nrole: R\ndescription: D\ntier: light"), "b.md": persona("name: B\nrole: R\ndescription: D"), "c.md": persona("name: C\ndescription: D"), "d.md": "no frontmatter", "e.md": persona("name: E\nrole: R\ndescription: D", "") }), { name: "x" });
    expect(p.format).toBe("v1");
    expect(p.personas.map((x) => [x.name, x.tier, x.inferred])).toEqual([["A", "light", []], ["B", "standard", ["tier"]]]);
    expect(p.errors.map((e) => e.file)).toEqual(["c.md", "d.md", "e.md"]);
    expect(p.errors[0]!.message).toMatch(/role/);
    expect(p.errors[1]!.message).toMatch(/no YAML frontmatter/);
    expect(p.errors[2]!.message).toMatch(/body/);
  });
  it("v1: a skipped nested key is a pack warning naming the file, not an error", () => {
    const p = parsePack(files({ "pack.json": JSON.stringify(manifest), LICENSE: MIT, "a.md": persona("name: A\nrole: R\ndescription: D\nextra:\n  - x: 1") }), { name: "x" });
    expect(p).toMatchObject({ errors: [], warnings: ['a.md: frontmatter key "extra" skipped: lists of maps are not read'] });
    expect(p.personas).toHaveLength(1);
  });
  it("a broken pack.json fails the pack with a clear message", () => {
    expect(() => parsePack(files({ "pack.json": "{" }), { name: "x" })).toThrow(/pack\.json is not valid JSON/);
    expect(() => parsePack(files({ "pack.json": JSON.stringify({ ...manifest, license: undefined }) }), { name: "x" })).toThrow(/pack\.json: license/);
  });
  it("the bundled sample pack is valid and fully stated", () => {
    const p = parsePack(readFolder(resolve("packs/sample")), { name: "sample" });
    expect(p).toMatchObject({ format: "v1", errors: [], warnings: [], license: { status: "ok", detected: "MIT" } });
    expect(p.personas.map((x) => x.name).sort()).toEqual(["Copy Editor", "Launch Strategist", "Market Analyst"]);
    expect(p.personas.find((x) => x.name === "Launch Strategist")).toMatchObject({ tier: "strong", inferred: ["tier"] });
  });
});

describe("agency-agents mapper", () => {
  // Written for this test in that repository's shape; none of its text.
  const repo = {
    LICENSE: MIT,
    "README.md": "---\ntitle: not a persona\n---\n# Docs",
    "CONTRIBUTING.md": persona("name: Nope\ndescription: not a persona"),
    "engineering/engineering-backend-architect.md": persona("name: Backend Architect\ndescription: Designs: scalable services\ncolor: blue\nemoji: 🏗️\nvibe: Calm", "# Backend\nYou design systems."),
    "design/design-ui-designer.md": persona("name: UI Designer\ndescription: Crafts interfaces\ncolor: pink\ntools: Read, Write, not a tool!"),
    "support/support-assistant.md": persona("name: Helpdesk Assistant\ndescription: Answers tickets\nrole: Tier 1 Agent\ntier: strong"),
    "root-agent.md": persona("name: Solo Agent\ndescription: Works alone"),
    "integrations/cursor/copy.md": persona("name: Copy\ndescription: generated copy"),
    "docs/guide.md": "plain doc",
    "marketing/broken.md": "---\nname: x\ndescription\n---\nbody",
  };
  const p = parsePack(files(repo), { name: "agency-agents", version: "main", source: "https://github.com/msitarzewski/agency-agents" });

  it("maps name and description, derives role and tags from the folder, and flags what was inferred", () => {
    expect(p.format).toBe("agency-agents");
    expect(p.personas.map((x) => x.name).sort()).toEqual(["Backend Architect", "Helpdesk Assistant", "Solo Agent", "UI Designer"]);
    const a = p.personas.find((x) => x.name === "Backend Architect")!;
    expect(a).toMatchObject({ role: "Engineering", tier: "strong", description: "Designs: scalable services", tags: ["engineering"], tools: [], inferred: ["role", "tier", "tags"], path: "engineering/engineering-backend-architect.md" });
    expect(a.body).toBe("# Backend\nYou design systems.");
  });
  it("a stated role and tier are kept and not flagged; a root file falls back to its name", () => {
    expect(p.personas.find((x) => x.name === "Helpdesk Assistant")).toMatchObject({ role: "Tier 1 Agent", tier: "strong", inferred: ["tags"] });
    expect(p.personas.find((x) => x.name === "Solo Agent")).toMatchObject({ role: "Solo Agent", inferred: ["role", "tier"] });
  });
  it("tools may be a comma string; invalid names are dropped", () => {
    expect(p.personas.find((x) => x.name === "UI Designer")!.tools).toEqual(["Read", "Write"]);
  });
  it("skips docs, tooling and generated copies; a bad persona file is an error", () => {
    expect(p.skipped).toBeGreaterThanOrEqual(4);
    expect(p.errors.map((e) => e.file)).toEqual(["marketing/broken.md"]);
  });
  it("attribution: license and copyright come from LICENSE, flagged as inferred, with the source URL", () => {
    expect(p.manifest).toEqual({ name: "agency-agents", version: "main", license: "MIT", source: "https://github.com/msitarzewski/agency-agents", copyright: "Copyright (c) 2025 Agency Author" });
    expect(p.inferredManifest).toEqual(["name", "version", "license", "copyright"]);
    expect(p.license).toMatchObject({ status: "ok", detected: "MIT", declared: null, text: MIT });
  });
  it("tier heuristic", () => {
    expect(["Solutions Architect", "Growth Strategist", "Code Reviewer", "Tech Lead"].map((t) => inferTier(t))).toEqual(["strong", "strong", "strong", "strong"]);
    expect(["Meeting Summarizer", "Executive Assistant", "Customer Support"].map((t) => inferTier(t))).toEqual(["light", "light", "light"]);
    expect(inferTier("Copywriter")).toBe("standard");
  });
  it("tier heuristic: `support` counts as a job, not as a word", () => {
    expect(["Customer Support", "technical support for users", "Help Desk Support", "Support Engineer", "L1 support agent", "Customer Service Agent"].map((t) => inferTier(t))).toEqual(["light", "light", "light", "light", "light", "light"]);
    expect(inferTier("Ticket Triage", "Support")).toBe("light");
    expect(["Clinical decision support", "Built to support founders", "Supports the sales team", "Decision Support Analyst"].map((t) => inferTier(t))).toEqual(["standard", "standard", "standard", "standard"]);
    expect(inferTier("Support Lead", "Support")).toBe("strong"); // strong is checked first
  });
  it("Clinical Evidence Agent: `decision support` in its description does not make it light", () => {
    const md = persona("name: Clinical Evidence Agent\ndescription: Sets evidence standards and frames clinical decision support for reviewers of claims.");
    expect(inferTier("Clinical Evidence Agent frames clinical decision support")).toBe("standard");
    const p = parsePack(files({ LICENSE: MIT, "healthcare/healthcare-clinical-evidence-agent.md": md.replace("reviewers of ", "readers of ") }), { name: "x" });
    expect(p.personas[0]).toMatchObject({ name: "Clinical Evidence Agent", role: "Healthcare", tier: "standard", inferred: ["role", "tier", "tags"] });
  });
  it("a role from a support/ folder is not a stated role: it does not set the tier; a stated one does", () => {
    const p = parsePack(files({ LICENSE: MIT, "support/compliance-checker.md": persona("name: Compliance Checker\ndescription: Checks policies."), "ops/triage.md": persona("name: Triage\ndescription: Sorts requests.\nrole: Support") }), { name: "x" });
    expect(p.personas.map((x) => [x.name, x.role, x.tier])).toEqual([["Compliance Checker", "Support", "standard"], ["Triage", "Support", "light"]]);
  });
  it("nothing that looks like a persona → a clear refusal", () => {
    expect(() => parsePack(files({ "README.md": "# hi" }), { name: "x" })).toThrow(/No personas found/);
  });
});

describe("license detection", () => {
  it("recognises common texts, not unknown ones", () => {
    expect(detectLicense(MIT)).toBe("MIT");
    expect(detectLicense("Apache License\n  Version 2.0, January 2004")).toBe("Apache-2.0");
    expect(detectLicense("Redistribution and use in source and binary forms... Neither the name of the copyright holder nor ... to endorse or promote")).toBe("BSD-3-Clause");
    expect(detectLicense("Redistribution and use in source and binary forms")).toBe("BSD-2-Clause");
    expect(detectLicense("CC0 1.0 Universal")).toBe("CC0-1.0");
    expect(detectLicense("You may do whatever my cat allows.")).toBeNull();
  });
  it("copyright line; template placeholders are ignored", () => {
    expect(extractCopyright(MIT)).toBe("Copyright (c) 2025 Agency Author");
    expect(extractCopyright("Copyright [yyyy] [name of copyright owner]")).toBeNull();
    expect(extractCopyright("no such line")).toBeNull();
  });
  it("words that mean no license are not usable", () => {
    expect(["MIT", "Apache-2.0"].map(isUsableLicense)).toEqual([true, true]);
    expect(["NONE", "NOASSERTION", "UNLICENSED", "", null].map(isUsableLicense)).toEqual([false, false, false, false, false]);
  });
  it("status: LICENSE file → ok; pack.json only → declared-only with a warning; neither → missing", () => {
    const v1 = (over: object, extra: Record<string, string>) => parsePack(files({ "pack.json": JSON.stringify({ ...manifest, ...over }), "a.md": persona("name: A\nrole: R\ndescription: D"), ...extra }), { name: "x" });
    expect(v1({}, { LICENSE: MIT }).license.status).toBe("ok");
    const declared = v1({}, {});
    expect(declared.license.status).toBe("declared-only");
    expect(declared.warnings.join()).toMatch(/no LICENSE file/);
    expect(v1({ license: "UNLICENSED" }, {}).license.status).toBe("missing");
    expect(parsePack(files({ "x/a.md": persona("name: A\ndescription: D") }), { name: "x" }).license.status).toBe("missing");
  });
  it("warns when pack.json and LICENSE disagree, or the text is unknown; only root files count; NOTICE is kept", () => {
    const base = { "pack.json": JSON.stringify({ ...manifest, license: "Apache-2.0" }), "a.md": persona("name: A\nrole: R\ndescription: D") };
    expect(parsePack(files({ ...base, LICENSE: MIT, NOTICE: "n" }), { name: "x" })).toMatchObject({ warnings: [expect.stringMatching(/says Apache-2.0, but the LICENSE file reads as MIT/)], license: { noticeText: "n" } });
    expect(parsePack(files({ ...base, LICENSE: "cat rules\nCopyright 2020 Cat" }), { name: "x" }).warnings.join()).toMatch(/not recognised/);
    expect(parsePack(files({ ...base, "vendor/LICENSE": MIT }), { name: "x" }).license.status).toBe("declared-only");
  });
});

describe("archive safety", () => {
  const good = [{ name: "pack.json", data: JSON.stringify(manifest) }, { name: "a.md", data: "hello" }];
  it("reads a normal zip, stored and deflated, and only wanted files", () => {
    const z = readZip(makeZip([...good, { name: "b.md", data: "x".repeat(5000), deflate: true }, { name: "dir/", data: "" }, { name: "image.png", data: "png" }, { name: "evil.sh", data: "rm" }, { name: "other.json", data: "{}" }]));
    expect(z.files.map((f) => f.path)).toEqual(["pack.json", "a.md", "b.md"]);
    expect(z.files[2]!.data.length).toBe(5000);
    expect(z.skipped).toBe(3);
  });
  it.each(["../evil.md", "a/../../evil.md", "/etc/evil.md", "C:/evil.md", "a\\..\\evil.md", "a\0.md"])("path traversal: %j refuses the whole archive", (name) => {
    expect(() => readZip(makeZip([...good, { name, data: "x" }]))).toThrow(PackError);
    expect(() => readZip(makeZip([...good, { name, data: "x" }]))).toThrow(/refused/);
  });
  it("a symlink is skipped with a warning and its target is never read", () => {
    const z = readZip(makeZip([...good, { name: "link.md", data: "/etc/passwd", symlink: true }]));
    expect(z.files.map((f) => f.path)).toEqual(["pack.json", "a.md"]);
    expect(z.warnings).toEqual([expect.stringMatching(/Skipped symlink "link.md"/)]);
  });
  it("too many entries", () => {
    expect(() => readZip(makeZip(good), { ...DEFAULT_LIMITS, maxFiles: 1 })).toThrow(/over the 1-file limit/);
  });
  it("oversize: the archive, one file (skipped), and the unpacked total", () => {
    const big = { name: "big.md", data: "x".repeat(2000), deflate: true };
    expect(() => readZip(makeZip(good), { ...DEFAULT_LIMITS, maxArchiveBytes: 10 })).toThrow(/byte limit/);
    const z = readZip(makeZip([...good, big]), { ...DEFAULT_LIMITS, maxFileBytes: 1000 });
    expect(z.files.map((f) => f.path)).toEqual(["pack.json", "a.md"]);
    expect(z.warnings.join()).toMatch(/big\.md.*over the 1000-byte file limit/);
    expect(() => readZip(makeZip([...good, big]), { ...DEFAULT_LIMITS, maxTotalBytes: 1000 })).toThrow(/once unpacked/);
  });
  it("a decompression bomb that lies about its size stops at the stated size", () => {
    const real = Buffer.alloc(5_000_000, 0x41);
    const zip = makeZip([{ name: "bomb.md", data: real, deflate: true, statedSize: 100 }]);
    expect(zip.length).toBeLessThan(10_000);
    expect(() => readZip(zip)).toThrow(/does not unpack to its stated 100 bytes/);
  });
  it("corrupt, encrypted, zip64, foreign method and non-zip input are refused", () => {
    expect(() => readZip(Buffer.from("not a zip at all, sorry, not one bit of it"))).toThrow(/Not a zip/);
    expect(() => readZip(makeZip([{ name: "a.md", data: "hi", crc: 123 }]))).toThrow(/checksum/);
    expect(() => readZip(makeZip([{ name: "a.md", data: "hi", flags: 1 }]))).toThrow(/encrypted/);
    expect(() => readZip(makeZip([{ name: "a.md", data: "hi", method: 12 }]))).toThrow(/method 12/);
    const z = makeZip(good);
    z.writeUInt16LE(0xffff, z.length - 22 + 10);
    expect(() => readZip(z)).toThrow(/zip64/);
    const cut = makeZip(good);
    cut.writeUInt32LE(0xfffffff0, cut.length - 22 + 16);
    expect(() => readZip(cut)).toThrow(/damaged/);
    expect(crc32(deflateRawSync("x"))).toBeTypeOf("number");
  });
  it("strips the single top folder GitHub archives have, and nothing else", () => {
    expect(stripTopFolder(files({ "r-main/pack.json": "{}", "r-main/x/a.md": "a" })).files.map((f) => f.path)).toEqual(["pack.json", "x/a.md"]);
    expect(stripTopFolder(files({ "pack.json": "{}", "x/a.md": "a" })).files.map((f) => f.path)).toEqual(["pack.json", "x/a.md"]);
  });
  it("only .md, pack.json, LICENSE* and NOTICE* are wanted", () => {
    expect(["a.md", "x/A.MD", "pack.json", "LICENSE", "LICENSE.txt", "LICENCE", "NOTICE.md"].every(wantedFile)).toBe(true);
    expect(["a.js", "package.json", "a.json", ".env", "x/run.sh"].filter(wantedFile)).toEqual([]);
  });
});

describe("local folder", () => {
  it("reads wanted files, skips hidden folders and node_modules, never follows symlinks", () => {
    const d = tmp();
    const outside = tmp();
    writeFileSync(join(outside, "secret.md"), "secret");
    mkdirSync(join(d, ".git"));
    mkdirSync(join(d, "node_modules"));
    mkdirSync(join(d, "personas"));
    writeFileSync(join(d, ".git", "x.md"), "no");
    writeFileSync(join(d, "node_modules", "x.md"), "no");
    writeFileSync(join(d, "personas", "a.md"), "yes");
    writeFileSync(join(d, "script.sh"), "no");
    symlinkSync(join(outside, "secret.md"), join(d, "personas", "link.md"));
    symlinkSync(outside, join(d, "linked-dir"));
    const r = readFolder(d);
    expect(r.files.map((f) => f.path)).toEqual(["personas/a.md"]);
    expect(r.warnings).toHaveLength(2);
    expect(JSON.stringify(r.files)).not.toContain("secret");
  });
  it("caps: file count and file size", () => {
    const d = tmp();
    writeFileSync(join(d, "a.md"), "x".repeat(100));
    writeFileSync(join(d, "b.md"), "y");
    expect(() => readFolder(d, { ...DEFAULT_LIMITS, maxFiles: 1 })).toThrow(/more than 1 files/);
    expect(readFolder(d, { ...DEFAULT_LIMITS, maxFileBytes: 10 }).files.map((f) => f.path)).toEqual(["b.md"]);
  });
  it("refuses relative paths, hidden folders and things that are not folders", () => {
    expect(() => resolveFolder("relative/path")).toThrow(/absolute/);
    expect(() => resolveFolder("~/.codex")).toThrow(/hidden folder/);
    expect(() => resolveFolder("/home/me/.ssh/keys")).toThrow(/hidden folder/);
    expect(() => readFolder("/definitely/not/here")).toThrow(/does not exist/);
  });
});

describe("GitHub source", () => {
  it("parses repo URLs; ref from the argument, the /tree/ path, else HEAD; builds a codeload URL", () => {
    expect(parseGithubUrl("https://github.com/o/r")).toMatchObject({ owner: "o", repo: "r", ref: "HEAD", url: "https://github.com/o/r" });
    expect(parseGithubUrl("https://github.com/o/r.git").repo).toBe("r");
    expect(parseGithubUrl("https://github.com/o/r/tree/feature/x").ref).toBe("feature/x");
    expect(parseGithubUrl("https://github.com/o/r/tree/main", "v1.2.0").ref).toBe("v1.2.0");
    expect(githubArchiveUrl(parseGithubUrl("https://github.com/o/r", "v1"))).toBe("https://codeload.github.com/o/r/zip/v1");
  });
  it.each(["http://github.com/o/r", "https://evil.example/o/r", "https://github.com.evil.example/o/r", "https://user:pw@github.com/o/r", "https://github.com:8443/o/r", "https://github.com/o", "https://github.com/o/r/blob/main/x", "https://github.com/../r", "nonsense"])("refuses %s", (u) => {
    expect(() => parseGithubUrl(u)).toThrow(PackError);
  });
  it("refuses a ref that tries to leave the path", () => {
    for (const ref of ["../../evil", "a/../b", "a b", "a?x=1", "/abs"]) expect(() => parseGithubUrl("https://github.com/o/r", ref), ref).toThrow(/not a valid git ref/);
  });
  const src = parseGithubUrl("https://github.com/o/r", "main");
  const stream = (chunks: number[]) => new ReadableStream<Uint8Array>({ start(c) { for (const n of chunks) c.enqueue(new Uint8Array(n)); c.close(); } });

  it("no credentials, no redirects, one fixed host", async () => {
    const calls: Array<[string, RequestInit]> = [];
    const f = ((u: string, i: RequestInit) => (calls.push([u, i]), Promise.resolve(new Response(stream([3]))))) as unknown as typeof fetch;
    await downloadGithubArchive(src, f);
    expect(calls[0]![0]).toBe("https://codeload.github.com/o/r/zip/main");
    expect(calls[0]![1]).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(calls[0]![1].headers).toBeUndefined();
  });
  it("stops at the size limit, by header and by actual bytes", async () => {
    const limits = { ...DEFAULT_LIMITS, maxArchiveBytes: 10 };
    await expect(downloadGithubArchive(src, (() => Promise.resolve(new Response(stream([1]), { headers: { "content-length": "999" } }))) as typeof fetch, limits)).rejects.toMatchObject({ status: 413 });
    await expect(downloadGithubArchive(src, (() => Promise.resolve(new Response(stream([8, 8])))) as typeof fetch, limits)).rejects.toThrow(/byte limit/);
  });
  it("a missing ref says so; other failures are reported", async () => {
    await expect(downloadGithubArchive(src, (() => Promise.resolve(new Response("", { status: 404 }))) as typeof fetch)).rejects.toThrow(/was not found/);
    await expect(downloadGithubArchive(src, (() => Promise.resolve(new Response("", { status: 500 }))) as typeof fetch)).rejects.toMatchObject({ status: 502 });
    await expect(downloadGithubArchive(src, (() => Promise.reject(new Error("offline"))) as typeof fetch)).rejects.toThrow(/offline/);
  });
});
