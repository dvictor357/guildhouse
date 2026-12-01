// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// The one place an employee can write: <dataDir>/workspaces/<companyId>/. Paths come from model output, so they are
// allowlisted (not blocklisted) segment by segment, then every existing component is checked for symlinks.
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, writeSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { workspacePathRefusal } from "@covenant-hq/core";

export const WORKSPACE_MAX_FILE_BYTES = 256 * 1024;
export const WORKSPACE_MAX_FILES = 200;
const SAFE_COMPANY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A refusal the model may read: it names the rule, never a host path. */
export class SandboxError extends Error {}

export function workspaceRoot(dataDir: string, companyId: string): string {
  if (!SAFE_COMPANY_ID.test(companyId)) throw new SandboxError("invalid company");
  return join(resolve(dataDir, "workspaces"), companyId);
}

/** Review evidence for a company. A sibling of the workspaces, so no workspace path can reach it. */
export function evidenceRoot(dataDir: string, companyId: string): string {
  if (!SAFE_COMPANY_ID.test(companyId)) throw new SandboxError("invalid company");
  return join(resolve(dataDir, "evidence"), companyId);
}

/** Uploaded image inputs (M2), named by hash. Outside every root a tool writes to. */
export function inputsRoot(dataDir: string, companyId: string): string {
  if (!SAFE_COMPANY_ID.test(companyId)) throw new SandboxError("invalid company");
  return join(resolve(dataDir, "inputs"), companyId);
}

/** The segments of a relative path, or a refusal (the rule is workspacePathRefusal in @covenant-hq/core). */
export function safeSegments(path: string): string[] {
  const refused = workspacePathRefusal(path);
  if (refused) throw new SandboxError(refused);
  return path.split("/");
}

function countFiles(dir: string, cap: number): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) n += countFiles(join(dir, e.name), cap);
    else n++;
    if (n > cap) return n;
  }
  return n;
}

const lstatOrNull = (p: string) => lstatSync(p, { throwIfNoEntry: false }) ?? null;

export interface WorkspaceWrite {
  path: string;
  bytes: number;
}

/** Write one file inside the company workspace. Replaces an existing regular file; never follows a link. */
export function writeWorkspaceFile(dataDir: string, companyId: string, path: string, content: string): WorkspaceWrite {
  const segments = safeSegments(path);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > WORKSPACE_MAX_FILE_BYTES) throw new SandboxError(`file is over the ${WORKSPACE_MAX_FILE_BYTES} byte cap`);

  const root = workspaceRoot(dataDir, companyId);
  mkdirSync(root, { recursive: true });
  if (lstatSync(root).isSymbolicLink() || lstatSync(dirname(root)).isSymbolicLink()) throw new SandboxError("workspace is a symlink; refused");
  const realRoot = realpathSync(root);

  let dir = root;
  for (const s of segments.slice(0, -1)) {
    dir = join(dir, s);
    const st = lstatOrNull(dir);
    if (st === null) mkdirSync(dir);
    else if (st.isSymbolicLink()) throw new SandboxError("path goes through a symlink; refused");
    else if (!st.isDirectory()) throw new SandboxError("path goes through a file; refused");
  }
  const realDir = realpathSync(dir);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) throw new SandboxError("path leaves the workspace; refused");

  const file = join(dir, segments[segments.length - 1]!);
  const existing = lstatOrNull(file);
  if (existing?.isSymbolicLink()) throw new SandboxError("target is a symlink; refused");
  if (existing && !existing.isFile()) throw new SandboxError("target is not a file; refused");
  if (!existing && countFiles(root, WORKSPACE_MAX_FILES) >= WORKSPACE_MAX_FILES) throw new SandboxError(`workspace is at the ${WORKSPACE_MAX_FILES} file cap`);

  // O_NOFOLLOW closes the gap between the check above and this open. A hard link would write through to another file.
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new SandboxError("target is linked elsewhere; refused");
    const buf = Buffer.from(content, "utf8");
    // Truncate only after the checks: O_TRUNC on open would have emptied a hard-linked target before refusing it.
    ftruncateSync(fd, 0);
    writeSync(fd, buf, 0, buf.length, 0);
  } finally {
    closeSync(fd);
  }
  return { path: segments.join("/"), bytes };
}
