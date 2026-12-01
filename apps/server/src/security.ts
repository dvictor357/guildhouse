// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Local UI token + Host/Origin checks (PLAN §15). The server binds 127.0.0.1, but any web page the
// owner visits can still send requests to localhost, and DNS rebinding can make a foreign site look
// same-origin. So:
//   - every /api request must carry an allowed Host header (blocks DNS rebinding),
//   - a request with an Origin header must come from an allowed origin (blocks cross-site requests),
//   - every mutating request (POST/PUT/PATCH/DELETE, which includes approvals) must carry the
//     per-start random token in `X-Covenant-Token`. The web UI gets it from GET /api/session,
//     which a foreign page cannot read (no CORS headers, and the Host/Origin checks above apply).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";

export const TOKEN_HEADER = "x-covenant-token";
export const TOKEN_FILE = "ui-token";

/** Generate a fresh token and store it in `<dataDir>/ui-token` with mode 0600. */
export function createUiToken(dataDir: string): string {
  const token = randomBytes(32).toString("hex");
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, TOKEN_FILE);
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // `mode` only applies when the file is created
  return token;
}

/** host:port values the UI may be served from: the API port, plus the Vite dev server port. */
export function defaultAllowedHosts(env: Record<string, string | undefined> = process.env): string[] {
  const ports = [env.COVENANT_HQ_PORT || "4317", env.COVENANT_HQ_WEB_PORT || "5173"];
  return ports.flatMap((p) => [`127.0.0.1:${p}`, `localhost:${p}`]);
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function sameToken(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface LocalGuardOptions {
  token: string;
  allowedHosts: readonly string[];
}

export function localGuard({ token, allowedHosts }: LocalGuardOptions): MiddlewareHandler {
  const hosts = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const origins = new Set([...hosts].map((h) => `http://${h}`));
  return async (c, next) => {
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    if (!hosts.has(host)) return c.json({ error: `Host "${host}" is not allowed; open the UI via one of: ${[...hosts].join(", ")}` }, 403);
    const origin = c.req.header("origin");
    if (origin !== undefined && !origins.has(origin.toLowerCase())) return c.json({ error: `Origin "${origin}" is not allowed` }, 403);
    if (c.req.header("sec-fetch-site") === "cross-site") return c.json({ error: "Cross-site requests are not allowed" }, 403);
    if (MUTATING.has(c.req.method) && !sameToken(c.req.header(TOKEN_HEADER), token)) {
      return c.json({ error: `Missing or invalid ${TOKEN_HEADER} header (the UI gets it from GET /api/session)` }, 401);
    }
    await next();
  };
}
