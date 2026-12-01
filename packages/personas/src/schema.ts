// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Covenant persona pack format v1: `pack.json` plus one `.md` per persona (YAML frontmatter, body = system prompt).
import { MODEL_TIERS, type ModelTier } from "@covenant-hq/core";
import { z } from "zod";

export const MAX_PERSONA_BODY_CHARS = 64 * 1024;
export const MAX_PERSONAS_PER_PACK = 500;

/** An SPDX identifier or simple expression: `MIT`, `Apache-2.0`, `MIT OR Apache-2.0`, `GPL-3.0-or-later`. */
const SPDX = /^[A-Za-z0-9.+-]+( (AND|OR|WITH) [A-Za-z0-9.+-]+)*$/;
/** SPDX words that say there is no license to rely on. */
const NOT_A_LICENSE = new Set(["NONE", "NOASSERTION", "UNLICENSED", "PROPRIETARY"]);
export const isUsableLicense = (id: string | null | undefined): id is string => Boolean(id) && SPDX.test(id!) && !NOT_A_LICENSE.has(id!.toUpperCase());

export const PackManifestSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    version: z.string().trim().min(1).max(40),
    license: z.string().trim().min(1).max(120).regex(SPDX, "license must be an SPDX identifier, e.g. MIT"),
    source: z.string().trim().max(500).regex(/^https?:\/\//, "source must be an http(s) URL"),
    copyright: z.string().trim().min(1).max(500),
  })
  .strict();
export type PackManifest = z.infer<typeof PackManifestSchema>;

/** Tool names are only ever shown and compared, but they must still look like tool names. */
const ToolName = z.string().trim().min(1).max(100).regex(/^[\w.:*()/-]+$/, "tool names use letters, digits and . : * ( ) / - _");

export const PersonaFrontmatterSchema = z.object({
  name: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1000),
  tier: z.enum(MODEL_TIERS).optional(),
  tools: z.array(ToolName).max(50).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});
export type PersonaFrontmatter = z.infer<typeof PersonaFrontmatterSchema>;
export const isToolName = (v: string): boolean => ToolName.safeParse(v).success;

export interface ParsedPersona {
  /** Unique inside the pack. */
  slug: string;
  name: string;
  role: string;
  description: string;
  tier: ModelTier;
  /** Suggested only: nothing here reaches an employee unless the owner accepts it at import. */
  tools: string[];
  tags: string[];
  /** System prompt. Untrusted text. */
  body: string;
  /** Field names worked out by Covenant HQ, not stated by the pack. The preview flags these. */
  inferred: string[];
  /** Path inside the pack. */
  path: string;
}

export interface PackFileError {
  file: string;
  message: string;
}

export type PackFormat = "v1" | "agency-agents";

/** `ok`: license text found. `declared-only`: pack.json names one, no text. `missing`: neither. */
export type LicenseStatus = "ok" | "declared-only" | "missing";

export interface ParsedPack {
  format: PackFormat;
  manifest: { name: string; version: string; license: string | null; source: string; copyright: string };
  /** Manifest fields worked out by Covenant HQ. */
  inferredManifest: string[];
  license: { status: LicenseStatus; declared: string | null; detected: string | null; text: string | null; noticeText: string | null };
  personas: ParsedPersona[];
  errors: PackFileError[];
  warnings: string[];
  /** Files looked at and left out because they are not personas. */
  skipped: number;
}
