// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Turn a set of files into a pack: v1 when `pack.json` exists, else the agency-agents shape. One bad persona is a
// per-file error, not a failed pack, so the owner can still import the rest.
import { agencyTags, inferTier, NON_PERSONA_DIRS, roleFromPath, toolsFrom } from "./agency.js";
import { FrontmatterError, parseFrontmatter } from "./frontmatter.js";
import { detectLicense, extractCopyright, findLegalFiles } from "./license.js";
import { isUsableLicense, MAX_PERSONA_BODY_CHARS, MAX_PERSONAS_PER_PACK, PackManifestSchema, PersonaFrontmatterSchema, type PackFileError, type PackFormat, type ParsedPack, type ParsedPersona } from "./schema.js";
import { PackError, type PackFiles } from "./sources.js";

export interface PackHint {
  /** Used when the pack states none: repository or folder name. */
  name: string;
  version?: string;
  source?: string;
}

const NOT_PERSONA_FILE = /^(README|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|LICEN[SC]E|NOTICE|AGENTS|CLAUDE)\b/i;
const issues = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) => e.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ");

const slugOf = (path: string, taken: Set<string>): string => {
  const base = path.replace(/\.md$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "persona";
  let slug = base.slice(-80).replace(/^-/, "");
  for (let n = 2; taken.has(slug); n++) slug = `${base.slice(-76)}-${n}`;
  taken.add(slug);
  return slug;
};

function checkBody(body: string): string | null {
  if (!body) return "the body (system prompt) is empty";
  if (body.length > MAX_PERSONA_BODY_CHARS) return `the body is over ${MAX_PERSONA_BODY_CHARS} characters`;
  return null;
}

function parseV1(files: PackFiles["files"], errors: PackFileError[], warnings: string[], counts: { skipped: number }): ParsedPersona[] {
  const out: ParsedPersona[] = [];
  const taken = new Set<string>();
  for (const f of files) {
    const name = f.path.split("/").pop()!;
    if (!/\.md$/i.test(name) || NOT_PERSONA_FILE.test(name)) {
      if (f.path !== "pack.json" && !/^(LICEN[SC]E|NOTICE)/i.test(name)) counts.skipped++;
      continue;
    }
    try {
      const fm = parseFrontmatter(f.data.toString("utf8"));
      if (!fm) {
        errors.push({ file: f.path, message: "no YAML frontmatter (the file must start with ---)" });
        continue;
      }
      const r = PersonaFrontmatterSchema.safeParse(fm.data);
      if (!r.success) {
        errors.push({ file: f.path, message: issues(r.error) });
        continue;
      }
      const bad = checkBody(fm.body);
      if (bad) {
        errors.push({ file: f.path, message: bad });
        continue;
      }
      const d = r.data;
      warnings.push(...fm.warnings.map((w) => `${f.path}: ${w}`));
      out.push({ slug: slugOf(f.path, taken), name: d.name, role: d.role, description: d.description, tier: d.tier ?? inferTier(`${d.name} ${d.role} ${d.description}`, d.role), tools: d.tools ?? [], tags: d.tags ?? [], body: fm.body, inferred: d.tier ? [] : ["tier"], path: f.path });
    } catch (e) {
      if (!(e instanceof FrontmatterError)) throw e;
      errors.push({ file: f.path, message: e.message });
    }
  }
  return out;
}

function parseAgency(files: PackFiles["files"], errors: PackFileError[], warnings: string[], counts: { skipped: number }): ParsedPersona[] {
  const out: ParsedPersona[] = [];
  const taken = new Set<string>();
  for (const f of files) {
    const name = f.path.split("/").pop()!;
    if (!/\.md$/i.test(name)) continue;
    if (NOT_PERSONA_FILE.test(name) || NON_PERSONA_DIRS.has(f.path.split("/")[0]!.toLowerCase())) {
      counts.skipped++;
      continue;
    }
    try {
      const fm = parseFrontmatter(f.data.toString("utf8"));
      // Plain docs have no name + description; they are not personas and not errors.
      if (!fm || typeof fm.data.name !== "string" || typeof fm.data.description !== "string") {
        counts.skipped++;
        continue;
      }
      const inferred: string[] = [];
      const statedRole = typeof fm.data.role === "string" && fm.data.role.trim() ? fm.data.role : null;
      if (!statedRole) inferred.push("role");
      const statedTier = fm.data.tier === "light" || fm.data.tier === "standard" || fm.data.tier === "strong" ? fm.data.tier : null;
      if (!statedTier) inferred.push("tier");
      const tags = agencyTags(f.path, fm.data);
      if (tags.length) inferred.push("tags");
      const r = PersonaFrontmatterSchema.safeParse({
        name: fm.data.name.slice(0, 120),
        role: (statedRole ?? roleFromPath(f.path, fm.data.name)).slice(0, 120),
        description: fm.data.description.slice(0, 1000),
        tier: statedTier ?? inferTier(`${fm.data.name} ${fm.data.description}`, statedRole),
        tools: toolsFrom(fm.data.tools),
        tags,
      });
      if (!r.success) {
        errors.push({ file: f.path, message: issues(r.error) });
        continue;
      }
      const bad = checkBody(fm.body);
      if (bad) {
        errors.push({ file: f.path, message: bad });
        continue;
      }
      const d = r.data;
      warnings.push(...fm.warnings.map((w) => `${f.path}: ${w}`));
      out.push({ slug: slugOf(f.path, taken), name: d.name, role: d.role, description: d.description, tier: d.tier!, tools: d.tools ?? [], tags: d.tags ?? [], body: fm.body, inferred, path: f.path });
    } catch (e) {
      if (!(e instanceof FrontmatterError)) throw e;
      errors.push({ file: f.path, message: e.message });
    }
  }
  return out;
}

export function parsePack(pack: PackFiles, hint: PackHint): ParsedPack {
  const errors: PackFileError[] = [];
  const warnings = [...pack.warnings];
  const counts = { skipped: pack.skipped };
  const legal = findLegalFiles(pack.files);
  const detected = legal.license ? detectLicense(legal.license) : null;
  const manifestFile = pack.files.find((f) => f.path === "pack.json");

  let format: PackFormat;
  let personas: ParsedPersona[];
  let manifest: ParsedPack["manifest"];
  const inferredManifest: string[] = [];
  if (manifestFile) {
    format = "v1";
    let json: unknown;
    try {
      json = JSON.parse(manifestFile.data.toString("utf8"));
    } catch {
      throw new PackError("pack.json is not valid JSON.");
    }
    const m = PackManifestSchema.safeParse(json);
    if (!m.success) throw new PackError(`pack.json: ${issues(m.error)}`);
    manifest = m.data;
    personas = parseV1(pack.files, errors, warnings, counts);
  } else {
    format = "agency-agents";
    personas = parseAgency(pack.files, errors, warnings, counts);
    if (personas.length === 0 && errors.length === 0) throw new PackError("No personas found: there is no pack.json and no .md file with name and description frontmatter.");
    inferredManifest.push("name", "version", "license", "copyright");
    if (!hint.source) inferredManifest.push("source");
    manifest = { name: hint.name.slice(0, 120), version: (hint.version ?? "unversioned").slice(0, 40), license: detected, source: hint.source ?? "", copyright: (legal.license && extractCopyright(legal.license)) ?? "" };
  }

  if (personas.length > MAX_PERSONAS_PER_PACK) throw new PackError(`Pack refused: ${personas.length} personas is over the limit of ${MAX_PERSONAS_PER_PACK}.`);

  const declared = format === "v1" ? manifest.license : null;
  const usable = isUsableLicense(declared);
  const status = legal.license ? "ok" : usable ? "declared-only" : "missing";
  if (status === "declared-only") warnings.push(`pack.json says ${declared}, but the pack has no LICENSE file, so its terms cannot be stored with it.`);
  if (legal.license && !detected) warnings.push("A LICENSE file exists but its license was not recognised. Read it before importing.");
  if (declared && detected && declared !== detected && !declared.includes(detected)) warnings.push(`pack.json says ${declared}, but the LICENSE file reads as ${detected}.`);
  if (legal.license && !manifest.copyright) warnings.push("No copyright line was found in the LICENSE file.");
  return { format, manifest, inferredManifest, license: { status, declared, detected, text: legal.license, noticeText: legal.notice }, personas, errors, warnings, skipped: counts.skipped };
}
