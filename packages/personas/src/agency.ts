// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Mapper for msitarzewski/agency-agents (MIT) and repositories shaped like it: `<category>/<agent>.md` with
// frontmatter `name`, `description` and display fields (`color`, `emoji`, `vibe`), no role and no pack.json.
// Written from that shape; none of its content is in this repository.
import type { ModelTier } from "@covenant-hq/core";
import { isToolName } from "./schema.js";

/**
 * Tier from the persona's name and description, first match wins:
 *   strong: architects, strategists, leads, directors, reviewers and auditors, the planning and judging work the
 *           router also sends to strong;
 *   light:  assistants, summarizers, formatters, schedulers and support roles, narrow repetitive work;
 *   else standard.
 * "support" counts only as a job: a stated role "Support", customer/technical/help-desk support, customer service,
 * or support agents. Alone the word is too common ("decision support", "to support teams"). `role` must be one the
 * pack states: a role taken from a support/ folder says where a file sits, not what the persona does.
 * A guess, flagged as inferred in the preview. The router still picks the tier per task.
 */
const SUPPORT_ROLE = /\b(customer|technical|tech|it|user|help[\s-]?desk)\s+support\b|\bcustomer\s+service\b|\bsupport\s+(agent|engineer|specialist|representative|rep|responder|technician)\b/i;

export function inferTier(text: string, statedRole?: string | null): ModelTier {
  if (/\b(architect|strateg\w*|lead|director|chief|principal|orchestrator|auditor|reviewer|planner)\b/i.test(text)) return "strong";
  if (/\b(assistant|summari[sz]er|formatter|transcrib\w*|scheduler|tagger|classifier)\b/i.test(text)) return "light";
  if (SUPPORT_ROLE.test(text) || /^support$/i.test(statedRole?.trim() ?? "")) return "light";
  return "standard";
}

const titleCase = (s: string) => s.split(/[-_\s]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

/** Folders in that repository that hold tooling or generated copies, not personas. */
export const NON_PERSONA_DIRS = new Set(["integrations", "examples", "scripts", "docs", "test", "tests"]);

/** Role when the file states none: its top folder, title-cased; a file at the root falls back to its own name. */
export const roleFromPath = (path: string, name: string): string => {
  const parts = path.split("/");
  return parts.length > 1 ? titleCase(parts[0]!) : name;
};

/** `tools` may be a list or a comma string here. Anything that does not look like a tool name is dropped. */
export function toolsFrom(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return list.map((t) => String(t).trim()).filter(isToolName).slice(0, 50);
}

export function agencyTags(path: string, data: Record<string, unknown>): string[] {
  const stated = Array.isArray(data.tags) ? data.tags.map(String) : [];
  const parts = path.split("/");
  const category = parts.length > 1 ? parts[0]!.toLowerCase() : null;
  return [...new Set([...(category ? [category] : []), ...stated])].map((t) => t.slice(0, 40)).slice(0, 20);
}
