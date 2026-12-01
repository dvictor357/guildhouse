// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2d: a database created before migration 0005 keeps its runs and upgrades in place.
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS_DIR, openDb } from "./client.js";
import { Store, systemClock } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

it("upgrades a 0004 database: old runs survive, read as untruncated, and still count in savings", () => {
  const dir = mkdtempSync(join(tmpdir(), "chq-mig-"));
  dirs.push(dir);
  const old = join(dir, "migrations");
  cpSync(MIGRATIONS_DIR, old, { recursive: true });
  const journalPath = join(old, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.filter((e) => e.tag < "0005");
  writeFileSync(journalPath, JSON.stringify(journal));

  const file = join(dir, "old.sqlite");
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: old });
  sqlite.prepare("INSERT INTO companies (id, slug, name, limit_policy_json, created_at) VALUES ('co_1', 'old', 'Old', ?, 'x')").run(JSON.stringify({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20000 }));
  sqlite.prepare("INSERT INTO runs (id, company_id, task_id, adapter, model, tokens_in, tokens_out, started_at, outcome, tier, baseline_tokens_est) VALUES ('run_1', 'co_1', 'tsk_1', 'chatgpt-direct', 'm', 100, 200, '2026-11-01T00:00:00.000Z', 'success', 'light', 350)").run();
  expect(() => sqlite.prepare("SELECT truncation FROM runs").get()).toThrow(/no such column/);
  sqlite.close();

  const db = openDb(file);
  const repo = new Store(db, systemClock).forCompany("co_1");
  expect(db.sqlite.prepare("SELECT count(*) AS n FROM catalog_packs").get()).toEqual({ n: 0 }); // 0006 ran too
  expect(repo.listRuns()[0]).toMatchObject({ id: "run_1", tokensReasoning: null, effort: null, answerBudgetTokens: null, truncation: null });
  expect(repo.savingsSum()).toMatchObject({ runs: 1, actualTokens: 300, baselineTokens: 350, truncation: { continued: 0, flagged: 0, tokens: 0 } });
  expect(repo.savingsSum().byTier).toEqual([{ tier: "light", runs: 1, tokens: 300, tokensOut: 200, tokensReasoning: 0 }]);
  db.close();
});

it("upgrades a 0006 database: approvals survive, and a pending one can be decided but never runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "chq-mig-"));
  dirs.push(dir);
  const old = join(dir, "migrations");
  cpSync(MIGRATIONS_DIR, old, { recursive: true });
  const journalPath = join(old, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.filter((e) => e.tag < "0007");
  writeFileSync(journalPath, JSON.stringify(journal));

  const file = join(dir, "old.sqlite");
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: old });
  sqlite.prepare("INSERT INTO companies (id, slug, name, limit_policy_json, created_at) VALUES ('co_1', 'old', 'Old', ?, 'x')").run(JSON.stringify({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20000 }));
  const insert = sqlite.prepare("INSERT INTO approvals (id, company_id, kind, payload_json, proposed_by, status, resolution, action_hash, created_at) VALUES (?, 'co_1', 'external_action', ?, 'emp_1', ?, ?, 'abc', '2026-11-01T00:00:00.000Z')");
  insert.run("apr_old", JSON.stringify({ action: "post_social", args: {} }), "approved", "approved (simulated, not executed)");
  insert.run("apr_pending", JSON.stringify({ action: "post_social", args: {} }), "pending", null);
  expect(() => sqlite.prepare("SELECT canonical_action FROM approvals").get()).toThrow(/no such column/);
  sqlite.close();

  const db = openDb(file);
  const repo = new Store(db, systemClock).forCompany("co_1");
  expect(repo.listApprovals()).toHaveLength(2);
  expect(repo.getApproval("apr_old")).toMatchObject({ status: "approved", resolution: "approved (simulated, not executed)", actionHash: "abc", canonicalAction: null, expiresAt: null });
  expect(repo.getApproval("apr_pending")).toMatchObject({ status: "pending", canonicalAction: null });
  expect(db.sqlite.prepare("SELECT count(*) AS n FROM execution_receipts").get()).toEqual({ n: 0 });
  expect(db.sqlite.prepare("SELECT count(*) AS n FROM tool_calls").get()).toEqual({ n: 0 });
  db.close();
});
