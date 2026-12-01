// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Where a pack's files come from: a local folder, or a public GitHub archive. Whatever the source, only `.md`,
// `pack.json`, LICENSE* and NOTICE* are read, under the same caps.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PackError extends Error {
  constructor(
    message: string,
    /** HTTP status for the API. */
    readonly status: 400 | 409 | 413 | 502 = 400,
  ) {
    super(message);
    this.name = "PackError";
  }
}

export interface ReadLimits {
  maxArchiveBytes: number;
  /** All entries in an archive, or all files walked in a folder. */
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}
export const DEFAULT_LIMITS: ReadLimits = { maxArchiveBytes: 32 * 1024 * 1024, maxFiles: 5000, maxFileBytes: 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 };

export interface PackFiles {
  files: Array<{ path: string; data: Buffer }>;
  warnings: string[];
  /** Files present but not of a kind that is read. */
  skipped: number;
}

/** Only these are ever read. */
export function wantedFile(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  return /\.md$/i.test(name) || name === "pack.json" || /^(LICEN[SC]E|NOTICE)/i.test(name);
}

const SKIP_DIRS = new Set(["node_modules"]);

/** `~` expands; relative paths and anything inside a hidden folder are refused (credentials live in those). */
export function resolveFolder(input: string): string {
  const raw = input.trim();
  const path = raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
  if (!isAbsolute(path)) throw new PackError(`Folder "${input}" must be an absolute path.`);
  const full = resolve(path);
  if (full.split(sep).some((s) => s.startsWith("."))) throw new PackError(`Folder "${input}" is inside a hidden folder, which is not read.`);
  return full;
}

export function readFolder(input: string, limits: ReadLimits = DEFAULT_LIMITS): PackFiles {
  const start = resolveFolder(input);
  let root: string;
  try {
    root = realpathSync(start);
    if (!lstatSync(root).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new PackError(`Folder "${input}" does not exist or is not a folder.`);
  }
  const out: PackFiles = { files: [], warnings: [], skipped: 0 };
  let seen = 0;
  let total = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (++seen > limits.maxFiles) throw new PackError(`Folder refused: more than ${limits.maxFiles} files.`);
      if (entry.isSymbolicLink()) {
        out.warnings.push(`Skipped symlink "${rel}" (links are never followed).`);
      } else if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)) walk(full);
      } else if (!entry.isFile() || !wantedFile(rel)) {
        out.skipped++;
      } else {
        const size = lstatSync(full).size;
        if (size > limits.maxFileBytes) {
          out.warnings.push(`Skipped "${rel}": ${size} bytes is over the ${limits.maxFileBytes}-byte file limit.`);
          continue;
        }
        total += size;
        if (total > limits.maxTotalBytes) throw new PackError(`Folder refused: over ${limits.maxTotalBytes} bytes to read.`);
        out.files.push({ path: rel, data: readFileSync(full) });
      }
    }
  };
  walk(root);
  return out;
}

export const folderName = (path: string): string => basename(resolveFolder(path));

/** GitHub archives wrap everything in `<repo>-<ref>/`; a zip of a folder often does too. */
export function stripTopFolder(pack: PackFiles): PackFiles {
  const tops = new Set(pack.files.map((f) => f.path.split("/")[0]));
  const [top] = tops;
  if (tops.size !== 1 || !top || pack.files.some((f) => !f.path.includes("/"))) return pack;
  return { ...pack, files: pack.files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) })) };
}

export interface GithubSource {
  owner: string;
  repo: string;
  ref: string;
  url: string;
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
/** `refs` in URLs: letters, digits, . _ - /, no `..`, no leading or trailing slash. */
const REF = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Accepts https://github.com/<owner>/<repo>[.git][/tree/<ref>]. `ref` wins over the URL's; default HEAD. */
export function parseGithubUrl(input: string, ref?: string): GithubSource {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new PackError(`"${input}" is not a URL.`);
  }
  if (u.protocol !== "https:" || u.hostname !== "github.com" || u.port || u.username || u.password) throw new PackError("Only https://github.com/<owner>/<repo> URLs can be imported.");
  const [owner, rawRepo, tree, ...rest] = u.pathname.split("/").filter(Boolean);
  const repo = rawRepo?.replace(/\.git$/, "");
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") throw new PackError("Only https://github.com/<owner>/<repo> URLs can be imported.");
  if (tree !== undefined && tree !== "tree") throw new PackError("Only a repository root or a /tree/<ref> URL can be imported.");
  const chosen = ref?.trim() || rest.join("/") || "HEAD";
  if (!REF.test(chosen) || chosen.split("/").includes("..")) throw new PackError(`"${chosen}" is not a valid git ref.`);
  return { owner, repo, ref: chosen, url: `https://github.com/${owner}/${repo}` };
}

/** The archive URL. codeload is fixed here, so an owner-supplied string can only choose a path on that host. */
export const githubArchiveUrl = (s: GithubSource): string => `https://codeload.github.com/${s.owner}/${s.repo}/zip/${s.ref}`;

/**
 * Download without credentials or redirects, stopping at the size limit. `fetchImpl` is injected: tests use a fake.
 */
export async function downloadGithubArchive(s: GithubSource, fetchImpl: typeof fetch, limits: ReadLimits = DEFAULT_LIMITS, timeoutMs = 60_000): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetchImpl(githubArchiveUrl(s), { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new PackError(`Could not download ${s.url} at ${s.ref} (${(e as Error).message}).`, 502);
  }
  if (res.status === 404) throw new PackError(`${s.url} at ref "${s.ref}" was not found. Is the repository public and the ref right?`, 400);
  if (!res.ok || !res.body) throw new PackError(`GitHub returned ${res.status} for ${s.url} at ${s.ref}.`, 502);
  const declared = Number(res.headers.get("content-length") ?? "0");
  const tooBig = () => new PackError(`Archive refused: over the ${limits.maxArchiveBytes}-byte limit.`, 413);
  if (declared > limits.maxArchiveBytes) throw tooBig();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let part: ReadableStreamReadResult<Uint8Array>;
    try {
      part = await reader.read();
    } catch (e) {
      throw new PackError(`Download of ${s.url} was interrupted (${(e as Error).message}).`, 502);
    }
    if (part.done) break;
    size += part.value.length;
    if (size > limits.maxArchiveBytes) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}
