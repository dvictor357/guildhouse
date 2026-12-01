// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Minimal secret scan for `pnpm check` (no external tools). Fails on likely credentials in tracked
// sources and on any non-blank, non-false value in .env.example. Also refuses committed .env files.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.env.SECRET_SCAN_ROOT || new URL("..", import.meta.url).pathname;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".data", "artifacts", "test-results", "playwright-report"]);
const SKIP_FILES = new Set(["pnpm-lock.yaml"]);
const PATTERNS = [
  ["OpenAI-style key", /\bsk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Private key block", /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["Bearer/access token assignment", /\b(?:access_token|refresh_token|id_token|session_token|api_key|apikey|secret)\b["']?\s*[:=]\s*["'][A-Za-z0-9_\-.]{16,}["']/i],
];

const findings = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else check(p, name, st.size);
  }
};
const check = (p, name, size) => {
  const rel = relative(ROOT, p);
  if (/^\.env(\..+)?$/.test(name) && name !== ".env.example") findings.push(`${rel}: .env files must not be in the repo`);
  if (SKIP_FILES.has(name) || size > 2_000_000 || /\.(png|jpg|jpeg|gif|ico|sqlite|woff2?)$/i.test(name)) return;
  const text = readFileSync(p, "utf8");
  text.split("\n").forEach((line, i) => {
    for (const [label, re] of PATTERNS) if (re.test(line)) findings.push(`${rel}:${i + 1}: possible ${label}`);
  });
  if (name === ".env.example") {
    text.split("\n").forEach((line, i) => {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m && m[2].trim() !== "" && m[2].trim() !== "false") findings.push(`${rel}:${i + 1}: ${m[1]} must be blank or false in .env.example`);
    });
  }
};

walk(ROOT);
if (findings.length) {
  console.error(`secret-scan: ${findings.length} finding(s):\n  ${findings.join("\n  ")}`);
  process.exit(1);
}
console.log("secret-scan: ok (no secrets found)");
