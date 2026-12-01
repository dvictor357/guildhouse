// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// G3 gate: executors are reachable only from the broker. Walks every source file in the repo, tests included.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as approvals from "./index.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const BROKER = "packages/approvals/src/broker.ts";
const EXECUTORS = "packages/approvals/src/executors/";

function sources(): string[] {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (["node_modules", "dist", ".data", "artifacts", ".git", "migrations", "test-results", "playwright-report"].includes(n)) continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|mjs|js)$/.test(n)) files.push(p);
    }
  };
  for (const d of ["packages", "apps", "scripts", "e2e"]) walk(join(ROOT, d));
  return files;
}

/** Any static import, re-export, dynamic import or require whose specifier points into the executors folder. */
const IMPORTS_EXECUTOR = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`][^"'`]*executors?(?:\/|\.js|["'`])/;

describe("only the broker imports an executor", () => {
  it("the check itself catches each import form", () => {
    for (const bad of ['import { outboxExecutor } from "./executors/outbox.js";', 'export * from "./executors/webhook.js";', 'const m = await import("./executors/outbox.js");', 'const m = require("../src/executors/outbox.js");', 'import "@covenant-hq/approvals/src/executors/outbox.js";', 'import x from "./executors";']) {
      expect(IMPORTS_EXECUTOR.test(bad), bad).toBe(true);
    }
    expect(IMPORTS_EXECUTOR.test('import { Broker } from "@covenant-hq/approvals";')).toBe(false);
  });

  it("no module outside broker.ts imports one", () => {
    const self = relative(ROOT, import.meta.filename);
    const offenders = sources()
      .map((f) => relative(ROOT, f).split("\\").join("/"))
      .filter((f) => f !== BROKER && f !== self && !f.startsWith(EXECUTORS))
      .filter((f) => readFileSync(join(ROOT, f), "utf8").split("\n").some((line) => IMPORTS_EXECUTOR.test(line)));
    expect(offenders).toEqual([]);
  });

  it("inside the executors folder, files only import types from each other", () => {
    const dir = join(ROOT, EXECUTORS);
    for (const n of readdirSync(dir)) {
      for (const line of readFileSync(join(dir, n), "utf8").split("\n")) if (/^import /.test(line) && /\.\/(outbox|webhook)/.test(line)) expect.fail(`${n}: ${line}`);
    }
  });

  it("the package surface exposes no executor, and no deep import path exists", () => {
    expect(Object.entries(approvals).filter(([k, v]) => /executor/i.test(k) && typeof v !== "string")).toEqual([]);
    const pkg = JSON.parse(readFileSync(join(ROOT, "packages/approvals/package.json"), "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports).toEqual({ ".": "./src/index.ts" });
  });
});
