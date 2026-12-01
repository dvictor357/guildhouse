// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Persona catalog: preview a pack from a folder, a zip or a public GitHub archive, import what the owner picks, and
// copy a persona onto an employee. Persona text is untrusted: it is stored and later placed in a fenced prompt
// section, never run. Tools a pack suggests do nothing unless the owner accepted them here.
import { type CompanyRepo, NotFoundError, newId, type CatalogPack, type CatalogPersona, type Employee, type Store } from "@covenant-hq/db";
import { DEFAULT_LIMITS, downloadGithubArchive, folderName, PackError, parseGithubUrl, parsePack, readFolder, readZip, stripTopFolder, type PackFiles, type PackHint, type ParsedPack, type ReadLimits } from "@covenant-hq/personas";
import type { Actor } from "@covenant-hq/approvals";
import { DEFAULT_BOUNDS, tokensForChars } from "@covenant-hq/router";
import type { PersonaSource } from "@covenant-hq/core";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editOrgPlan } from "./org.js";

const STAGED_TTL_MS = 30 * 60_000;
const MAX_STAGED = 4;
const EXCERPT_CHARS = 400;
const MAX_TOOLS = 50;

type SourceKind = "folder" | "zip" | "github";
interface Staged {
  pack: ParsedPack;
  sourceKind: SourceKind;
  expires: number;
}

/** What the browser sees: bodies are cut to an excerpt, the full text stays on the server until import. */
export function previewView(id: string, s: Staged, duplicate: boolean) {
  const { pack } = s;
  return {
    id,
    sourceKind: s.sourceKind,
    format: pack.format,
    manifest: pack.manifest,
    inferredManifest: pack.inferredManifest,
    license: { status: pack.license.status, declared: pack.license.declared, detected: pack.license.detected, excerpt: pack.license.text?.slice(0, EXCERPT_CHARS) ?? null, hasNotice: pack.license.noticeText !== null },
    personas: pack.personas.map((p) => ({ slug: p.slug, name: p.name, role: p.role, description: p.description, tier: p.tier, tools: p.tools, tags: p.tags, inferred: p.inferred, path: p.path, excerpt: p.body.slice(0, EXCERPT_CHARS), bodyChars: p.body.length, promptTokens: tokensForChars(Math.min(p.body.length, DEFAULT_BOUNDS.personaChars)), trimmed: p.body.length > DEFAULT_BOUNDS.personaChars })),
    errors: pack.errors,
    warnings: pack.warnings,
    skipped: pack.skipped,
    duplicate,
  };
}
export type PackPreview = ReturnType<typeof previewView>;

export const personaView = ({ body, ...p }: CatalogPersona) => ({ ...p, excerpt: body.slice(0, EXCERPT_CHARS), bodyChars: body.length });
export const packView = ({ licenseText, noticeText, ...p }: CatalogPack) => ({ ...p, hasLicenseText: licenseText !== null, hasNotice: noticeText !== null });

export interface ImportRequest {
  previewId: string;
  personas: string[];
  /** Per persona slug, the suggested tools the owner accepts. Everything else is dropped. */
  acceptTools?: Record<string, string[]>;
  /** The owner read the warning and imports a pack with no license anyway. */
  allowUnlicensed?: boolean;
}

export interface PersonaCopy {
  role: string;
  title: string;
  voice: string;
  tier: CatalogPersona["tier"];
  personaPrompt: string;
  personaSource: PersonaSource;
  tools: string[];
}

export class CatalogService {
  private readonly staged = new Map<string, Staged>();
  private readonly store: Store;
  private readonly root: string;
  private readonly fetchImpl: typeof fetch;
  private readonly limits: ReadLimits;

  constructor(o: { store: Store; dataDir: string; fetch?: typeof fetch; limits?: ReadLimits }) {
    this.store = o.store;
    this.root = join(o.dataDir, "catalog");
    this.fetchImpl = o.fetch ?? ((...a) => globalThis.fetch(...a));
    this.limits = o.limits ?? DEFAULT_LIMITS;
  }

  private stage(files: PackFiles, hint: PackHint, sourceKind: SourceKind): PackPreview {
    const pack = parsePack(files, hint);
    const now = this.store.clock.now();
    for (const [k, v] of this.staged) if (v.expires <= now) this.staged.delete(k);
    while (this.staged.size >= MAX_STAGED) this.staged.delete(this.staged.keys().next().value!);
    const id = newId("prv");
    const s = { pack, sourceKind, expires: now + STAGED_TTL_MS };
    this.staged.set(id, s);
    return previewView(id, s, Boolean(this.store.findCatalogPack(pack.manifest.name, pack.manifest.version)));
  }

  previewFolder(path: string): PackPreview {
    return this.stage(readFolder(path, this.limits), { name: folderName(path) }, "folder");
  }

  previewZip(zip: Buffer, fileName: string): PackPreview {
    const name = fileName.replace(/\.zip$/i, "").replace(/[^\w.-]+/g, "-").slice(0, 80) || "uploaded-pack";
    return this.stage(stripTopFolder(readZip(zip, this.limits)), { name }, "zip");
  }

  async previewGithub(url: string, ref?: string): Promise<PackPreview> {
    const source = parseGithubUrl(url, ref);
    const zip = await downloadGithubArchive(source, this.fetchImpl, this.limits);
    return this.stage(stripTopFolder(readZip(zip, this.limits)), { name: source.repo, version: source.ref, source: source.url }, "github");
  }

  import(req: ImportRequest): CatalogPack {
    const s = this.staged.get(req.previewId);
    if (!s || s.expires <= this.store.clock.now()) throw new PackError("This preview has expired. Pick the source again.");
    const { pack } = s;
    const missing = pack.license.status === "missing";
    if (missing && !req.allowUnlicensed) throw new PackError("This pack has no license, so by default it cannot be imported. Without one you have no stated right to use or copy it.");
    if (req.personas.length === 0) throw new PackError("Pick at least one persona to import.");
    const bySlug = new Map(pack.personas.map((p) => [p.slug, p]));
    const chosen = [...new Set(req.personas)].map((slug) => {
      const p = bySlug.get(slug);
      if (!p) throw new PackError(`Persona "${slug}" is not in this preview.`);
      const accepted = req.acceptTools?.[slug] ?? [];
      const unknown = accepted.find((t) => !p.tools.includes(t));
      if (unknown !== undefined) throw new PackError(`Tool "${unknown}" is not one that persona suggests.`);
      return { slug: p.slug, name: p.name, role: p.role, description: p.description, tier: p.tier, toolsSuggested: p.tools, toolsAccepted: [...new Set(accepted)], tags: p.tags, inferred: p.inferred, body: p.body, path: p.path };
    });
    const m = pack.manifest;
    const existing = this.store.findCatalogPack(m.name, m.version);
    if (existing) throw new PackError(existing.removedAt ? `${m.name} ${m.version} was removed but an employee still uses it. Import it under a new version.` : `${m.name} ${m.version} is already in the catalog. Remove it first to import it again.`, 409);
    const saved = this.store.addCatalogPack(
      { name: m.name, version: m.version, license: m.license ?? pack.license.detected, licenseStatus: missing ? "overridden" : pack.license.status === "ok" ? "ok" : "declared-only", licenseText: pack.license.text, noticeText: pack.license.noticeText, copyright: m.copyright, source: m.source, sourceKind: s.sourceKind, format: pack.format },
      chosen,
    );
    this.staged.delete(req.previewId);
    this.writePackFolder(saved);
    this.writeNotice();
    return saved;
  }

  /** The stored pack folder keeps the pack's own LICENSE and NOTICE, unchanged. */
  private writePackFolder(p: CatalogPack): void {
    const dir = join(this.root, "packs", p.id);
    mkdirSync(dir, { recursive: true });
    if (p.licenseText !== null) writeFileSync(join(dir, "LICENSE"), p.licenseText);
    if (p.noticeText !== null) writeFileSync(join(dir, "NOTICE"), p.noticeText);
    writeFileSync(join(dir, "pack.json"), `${JSON.stringify({ name: p.name, version: p.version, license: p.license, licenseStatus: p.licenseStatus, source: p.source, copyright: p.copyright, importedAt: p.importedAt }, null, 2)}\n`);
  }

  /** Attribution for every third-party pack held, in app data. The repository's own NOTICE is never touched. */
  private writeNotice(): void {
    const entries = this.store.listCatalogPacks({ includeRemoved: true }).map((p) =>
      [
        `## ${p.name} ${p.version}`,
        `License: ${p.license ?? "unknown"}${p.licenseStatus === "overridden" ? " (NO LICENSE FOUND: imported by the owner against the warning)" : ""}`,
        ...(p.copyright ? [p.copyright] : []),
        ...(p.source ? [`Source: ${p.source}`] : []),
        ...(p.removedAt ? ["Removed from the catalog; kept because an employee still uses a copy."] : []),
        ...(p.licenseText !== null ? [`License text: packs/${p.id}/LICENSE`] : []),
        ...(p.noticeText !== null ? [`Notice: packs/${p.id}/NOTICE`] : []),
      ].join("\n"),
    );
    mkdirSync(this.root, { recursive: true });
    writeFileSync(join(this.root, "NOTICE.md"), `# Third-party persona packs\n\nGenerated by Covenant HQ. Personas copied onto employees keep this attribution.\n\n${entries.join("\n\n")}\n`);
  }

  remove(packId: string): { attributionKept: boolean } {
    const result = this.store.removeCatalogPack(packId);
    if (result === "deleted") rmSync(join(this.root, "packs", packId), { recursive: true, force: true });
    this.writeNotice();
    return { attributionKept: result === "kept" };
  }

  /** A self-contained copy: later edits to the employee and removal of the pack do not touch each other. */
  copyOf(personaId: string): PersonaCopy {
    const p = this.store.getCatalogPersona(personaId);
    if (!p) throw new NotFoundError("persona", personaId);
    const pack = this.store.getCatalogPack(p.packId);
    if (!pack) throw new NotFoundError("pack", p.packId);
    return {
      role: p.role,
      title: p.name,
      voice: p.description.slice(0, 400),
      tier: p.tier,
      personaPrompt: p.body,
      personaSource: { packId: pack.id, packName: pack.name, packVersion: pack.version, personaName: p.name, license: pack.license ?? "unknown", copyright: pack.copyright, source: pack.source },
      tools: p.toolsAccepted,
    };
  }

  applyToEmployee(repo: CompanyRepo, employeeId: string, personaId: string): Employee {
    const e = repo.getEmployee(employeeId);
    if (!e) throw new NotFoundError("employee", employeeId);
    const c = this.copyOf(personaId);
    const updated = repo.updateEmployee(employeeId, { role: c.role, title: c.title, persona: { ...e.persona, voice: c.voice }, modelPolicy: { tier: c.tier }, toolAllowlist: [...new Set([...e.toolAllowlist, ...c.tools])].slice(0, MAX_TOOLS), personaPrompt: c.personaPrompt, personaSource: c.personaSource });
    repo.event("employee.persona_applied", "employee", employeeId, { persona: c.personaSource.personaName, pack: c.personaSource.packName, license: c.personaSource.license });
    return updated;
  }

  /** Org plan still in the inbox: pin a copy to one proposed employee. Approving creates the employee with it. */
  pinToOrgPlan(repo: CompanyRepo, approvalId: string, employeeKey: string, personaId: string, actor: Actor) {
    const c = this.copyOf(personaId);
    const approval = editOrgPlan(repo, approvalId, { [employeeKey]: { role: c.role, title: c.title, tier: c.tier, persona: { voice: c.voice }, catalog: { personaPrompt: c.personaPrompt, personaSource: c.personaSource, toolAllowlist: c.tools } } });
    repo.event("employee.persona_applied", "approval", approvalId, { employeeKey, persona: c.personaSource.personaName, pack: c.personaSource.packName, license: c.personaSource.license, by: actor.id });
    return approval;
  }
}
