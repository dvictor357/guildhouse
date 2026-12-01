// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M3c: a database created at migration 0010 keeps its quests, structured ones included, with no expected field count.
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

const FORM = { type: "object", properties: { fields: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" }, empty: { type: "boolean" } }, required: ["label", "value", "empty"] } } }, required: ["fields"] };

function database0010() {
  const dir = mkdtempSync(join(tmpdir(), "chq-mig11-"));
  dirs.push(dir);
  const old = join(dir, "migrations");
  cpSync(MIGRATIONS_DIR, old, { recursive: true });
  const journalPath = join(old, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.filter((e) => e.tag < "0011");
  writeFileSync(journalPath, JSON.stringify(journal));
  const file = join(dir, "old.sqlite");
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: old });
  sqlite.prepare("INSERT INTO companies (id, slug, name, limit_policy_json, created_at) VALUES ('co_1', 'old', 'Old', ?, 'x')").run(JSON.stringify({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20000 }));
  sqlite.prepare("INSERT INTO tasks (id, company_id, title, state, idempotency_key, review_mode, output_schema_json, output_path, created_at, updated_at) VALUES ('tsk_1', 'co_1', 'Old form', 'queued', 'k1', 'human', ?, 'forms/a.json', 'x', 'x')").run(JSON.stringify(FORM));
  expect(() => sqlite.prepare("SELECT expected_fields FROM tasks").get()).toThrow(/no such column/);
  sqlite.close();
  return file;
}

it("upgrades a 0010 database: a structured quest keeps its schema and path, with no expected field count", () => {
  const db = openDb(database0010());
  const repo = new Store(db, systemClock).forCompany("co_1");
  expect(repo.getTask("tsk_1")).toMatchObject({ title: "Old form", outputSchema: FORM, outputPath: "forms/a.json", expectedFields: null });
  db.close();
});
