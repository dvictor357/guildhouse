// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { createHash } from "node:crypto";

/** Case/whitespace-insensitive spec so trivially different restatements dedupe. */
export function normalizeSpec(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** PLAN §8: hash(company, goal, parent, normalized spec). */
export function taskIdempotencyKey(input: { companyId: string; goalId: string | null; parentId: string | null; title: string; spec: string }): string {
  const parts = [input.companyId, input.goalId ?? "-", input.parentId ?? "-", normalizeSpec(`${input.title}\n${input.spec}`)];
  return createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex");
}
