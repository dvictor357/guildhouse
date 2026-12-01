// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// A2: a database created at migration 0007 keeps its rows, upgrades in place, and gets append-only quest evidence.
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

function database0007() {
  const dir = mkdtempSync(join(tmpdir(), "chq-mig8-"));
  dirs.push(dir);
  const old = join(dir, "migrations");
  cpSync(MIGRATIONS_DIR, old, { recursive: true });
  const journalPath = join(old, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.filter((e) => e.tag < "0008");
  writeFileSync(journalPath, JSON.stringify(journal));
  const file = join(dir, "old.sqlite");
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: old });
  sqlite.prepare("INSERT INTO companies (id, slug, name, limit_policy_json, created_at) VALUES ('co_1', 'old', 'Old', ?, 'x')").run(JSON.stringify({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20000 }));
  sqlite.prepare("INSERT INTO tasks (id, company_id, title, state, idempotency_key, created_at, updated_at) VALUES ('tsk_1', 'co_1', 'Old task', 'queued', 'k1', 'x', 'x'), ('tsk_2', 'co_1', 'Old done', 'done', 'k2', 'x', 'x')").run();
  sqlite.prepare("INSERT INTO runs (id, company_id, task_id, adapter, model, started_at, outcome) VALUES ('run_1', 'co_1', 'tsk_2', 'mock', 'm', 'x', 'success')").run();
  sqlite.prepare("INSERT INTO tool_calls (id, company_id, task_id, run_id, employee_id, tool, outcome, created_at) VALUES ('tcl_1', 'co_1', 'tsk_2', 'run_1', 'emp_1', 'memory.search', 'ok', 'x')").run();
  sqlite.prepare("INSERT INTO approvals (id, company_id, kind, payload_json, proposed_by, created_at) VALUES ('apr_1', 'co_1', 'decision', '{}', 'x', 'x')").run();
  expect(() => sqlite.prepare("SELECT review_mode FROM tasks").get()).toThrow(/no such column/);
  sqlite.close();
  return file;
}

it("upgrades a 0007 database: old tasks keep their state and read as auto review with no scope", () => {
  const db = openDb(database0007());
  const repo = new Store(db, systemClock).forCompany("co_1");
  expect(repo.getTask("tsk_1")).toMatchObject({ title: "Old task", state: "queued", reviewMode: "auto", acceptanceCriteria: "", allowedTools: null });
  expect(repo.getTask("tsk_2")).toMatchObject({ state: "done", reviewMode: "auto" });
  expect(repo.listRuns({ taskId: "tsk_2" })).toHaveLength(1);
  expect(repo.countToolCalls("tsk_2")).toBe(1);
  expect(repo.pendingApprovalsForTask("tsk_2")).toEqual([]); // an old call links to nothing
  expect(repo.listArtifacts("tsk_2")).toEqual([]);
  db.close();
});

it("quest evidence refuses UPDATE and DELETE, and is scoped to its company", () => {
  const db = openDb(database0007());
  const store = new Store(db, systemClock);
  const repo = store.forCompany("co_1");
  const other = store.createCompany({ slug: "other", name: "Other", mission: "", limitPolicy: { windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20000 } });
  const a = repo.recordArtifact({ taskId: "tsk_2", runId: "run_1", employeeId: null, root: "artifacts", path: "run_1/x.md", bytes: 1, sha256: "a".repeat(64) });
  const r = repo.recordReview({ taskId: "tsk_2", runId: "run_1", approvalId: "apr_1", verdict: "accepted", reason: null, reviewer: "human:owner" });
  db.sqlite.prepare("INSERT INTO quest_inputs (id, company_id, task_id, scope, label, sha256, created_at) VALUES ('qin_1', 'co_1', 'tsk_2', 'private', 'l', 'h', 'x')").run();

  for (const [table, id] of [["quest_artifacts", a.id], ["quest_reviews", r.id], ["quest_inputs", "qin_1"]] as const) {
    expect(() => db.sqlite.prepare(`UPDATE ${table} SET created_at = 'y' WHERE id = ?`).run(id)).toThrow(/append-only: UPDATE rejected/);
    expect(() => db.sqlite.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)).toThrow(/append-only: DELETE rejected/);
  }
  expect(() => repo.recordReview({ taskId: "tsk_2", runId: "run_1", approvalId: "apr_1", verdict: "rejected", reason: "x", reviewer: "human:owner" })).toThrow(/UNIQUE/); // one verdict per card
  expect(store.forCompany(other.id).listArtifacts("tsk_2")).toEqual([]);
  expect(store.forCompany(other.id).listReviews("tsk_2")).toEqual([]);
  expect(store.forCompany(other.id).listInputs("tsk_2")).toEqual([]);
  db.close();
});
