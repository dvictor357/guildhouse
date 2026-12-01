// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { SlugSchema } from "@covenant-hq/core";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/** The original Covenant HQ's data: its database, credentials and outbox. Guildhouse must never open it. */
const PROTECTED_DATA_DIR = ".covenant-hq";

/** The real path, following symlinks through the deepest part of `path` that exists. */
function realish(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realish(parent), basename(path));
}

/**
 * COVENANT_HQ_DATA_DIR, default ~/.guildhouse (never ~/.covenant or COVENANT_HOME).
 * Relative paths resolve against the directory pnpm was invoked from (INIT_CWD), not a package dir.
 * Throws for ~/.covenant-hq or anything inside it, however it is spelled or linked.
 */
export function resolveDataDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const v = env.COVENANT_HQ_DATA_DIR?.trim();
  const dir = v ? resolve(env.INIT_CWD ?? process.cwd(), v) : join(home, ".guildhouse");
  const real = realish(dir);
  const protectedPath = resolve(home, PROTECTED_DATA_DIR);
  const guarded = realish(protectedPath);
  if (dir === protectedPath || dir.startsWith(protectedPath + sep) || real === guarded || real.startsWith(guarded + sep)) {
    throw new Error(`Refusing data dir ${dir}: it is the original Covenant HQ's data (${guarded}). Unset COVENANT_HQ_DATA_DIR to use ~/.guildhouse, or point it somewhere else.`);
  }
  return dir;
}

export interface WorkspacePaths {
  root: string;
  files: string;
  docs: string;
  artifacts: string;
}

/** Per-company workspace under $DATA_DIR/companies/<slug>. The slug is validated, so no traversal. */
export function workspacePaths(dataDir: string, slug: string): WorkspacePaths {
  SlugSchema.parse(slug);
  const base = resolve(dataDir, "companies");
  const root = resolve(base, slug);
  if (!root.startsWith(base + sep)) throw new Error(`workspace path for "${slug}" escapes ${base}`);
  return { root, files: join(root, "files"), docs: join(root, "docs"), artifacts: join(root, "artifacts") };
}

export function ensureWorkspace(dataDir: string, slug: string): WorkspacePaths {
  const p = workspacePaths(dataDir, slug);
  for (const d of [p.files, p.docs, p.artifacts]) mkdirSync(d, { recursive: true });
  return p;
}
