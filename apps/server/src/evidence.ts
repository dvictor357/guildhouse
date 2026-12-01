// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Evidence for a review. A hero's files can be overwritten by later work, so every indexed artifact also gets a copy
// here, named by its hash and outside anything a tool writes to. The review reads this copy: the recorded hash is the
// proof, and the live file is only reported as same, changed or missing.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@covenant-hq/approvals";
import type { CompanyRepo, QuestArtifact } from "@covenant-hq/db";
import { evidenceRoot, workspaceRoot } from "./sandbox.js";
import { workspacePaths } from "./workspace.js";

type Readback = Pick<QuestArtifact, "root" | "path" | "sha256">;
export type LiveCopy = "same" | "changed" | "missing";

const hashOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const readOrNull = (file: string): Buffer | null => {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
};

/** Keep `content` under its hash. The rename is atomic, so a crash leaves the old copy or the new one, never half. */
function preserve(dataDir: string, companyId: string, content: string, sha256: string): void {
  const dir = evidenceRoot(dataDir, companyId);
  const file = join(dir, sha256);
  const existing = readOrNull(file);
  if (existing && hashOf(existing) === sha256) return;
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o400 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Index an artifact for review. The copy lands first, so no row ever points at evidence that was never kept. */
export function indexArtifact(dataDir: string, repo: CompanyRepo, artifact: Omit<QuestArtifact, "id" | "companyId" | "bytes" | "sha256" | "createdAt">, content: string): void {
  const sha256 = sha256Hex(content);
  preserve(dataDir, repo.companyId, content, sha256);
  repo.recordArtifact({ ...artifact, bytes: Buffer.byteLength(content, "utf8"), sha256 });
}

/** The preserved text, or null when the copy is gone or no longer matches its hash. */
export function readEvidence(dataDir: string, companyId: string, sha256: string): string | null {
  const bytes = readOrNull(join(evidenceRoot(dataDir, companyId), sha256));
  return bytes && hashOf(bytes) === sha256 ? bytes.toString("utf8") : null;
}

/** Whether the file a run wrote still holds what it wrote. Its contents are only hashed here, never returned. */
export function liveCopy(dataDir: string, repo: CompanyRepo, a: Readback): LiveCopy {
  const base = a.root === "workspace" ? workspaceRoot(dataDir, repo.companyId) : workspacePaths(dataDir, repo.company().slug).artifacts;
  const bytes = readOrNull(join(base, a.path));
  if (!bytes) return "missing";
  return hashOf(bytes) === a.sha256 ? "same" : "changed";
}

/** An artifact as the API shows it: where its evidence stands, without the text. */
export const artifactStatus = <A extends Readback>(dataDir: string, repo: CompanyRepo, a: A) => ({
  ...a,
  evidence: readEvidence(dataDir, repo.companyId, a.sha256) === null ? ("damaged" as const) : ("intact" as const),
  liveCopy: liveCopy(dataDir, repo, a),
});
