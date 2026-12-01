// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// The rule for a relative path inside a guild workspace. The server's sandbox enforces it; the questboard checks a form
// quest's output path with the same function before posting. Pure: the browser uses it too.

export const WORKSPACE_MAX_PATH_CHARS = 255;
export const WORKSPACE_MAX_DEPTH = 8;
/** Starts with a letter or digit, so no hidden files and no `..`. `%`, `\`, `:` and non-ASCII look-alikes never match. */
export const SAFE_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;

/** Why this relative workspace path is refused, or null when it is allowed. */
export function workspacePathRefusal(path: string): string | null {
  if (path.length === 0 || path.length > WORKSPACE_MAX_PATH_CHARS) return `path must be 1 to ${WORKSPACE_MAX_PATH_CHARS} characters`;
  if (path.startsWith("/")) return "absolute paths are refused";
  const segments = path.split("/");
  if (segments.length > WORKSPACE_MAX_DEPTH) return `path is deeper than ${WORKSPACE_MAX_DEPTH} levels`;
  for (const s of segments) {
    if (!SAFE_PATH_SEGMENT.test(s) || s.endsWith(".") || s.endsWith(" ")) return "path has a refused segment: use relative paths of letters, digits, dot, dash, underscore and space";
  }
  return null;
}

/** A form quest's default output file: `forms/<image label without its extension>.json`, within the rule above. */
export function formOutputPath(imageLabel: string): string {
  const stem = imageLabel.trim().replace(/\.[a-z0-9]+$/i, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._ -]+|[._ -]+$/g, "").slice(0, 120);
  return `forms/${stem || "form"}.json`;
}
