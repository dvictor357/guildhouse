// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M2: a database created at migration 0008 keeps its quest inputs, which read as text, and stays append-only.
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

function database0008() {
  const dir = mkdtempSync(join(tmpdir(), "chq-mig9-"));
  dirs.push(dir);
  const old = join(dir, "migrations");
  cpSync(MIGRATIONS_DIR, old, { recursive: true });
  const journalPath = join(old, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.filter((e) => e.tag < "0009");
  writeFileSync(journalPath, JSON.stringify(journal));
  const file = join(dir, "old.sqlite");
  const sqlite = new Database(file);
  migrate(drizzle(sqlite), { migrationsFolder: old });
  sqlite.prepare("INSERT INTO companies (id, slug, name, limit_policy_json, created_at) VALUES ('co_1', 'old', 'Old', ?, 'x')").run(JSON.stringify({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20000 }));
  sqlite.prepare("INSERT INTO tasks (id, company_id, title, state, idempotency_key, created_at, updated_at) VALUES ('tsk_1', 'co_1', 'Old quest', 'queued', 'k1', 'x', 'x')").run();
  sqlite
    .prepare("INSERT INTO quest_inputs (id, company_id, task_id, scope, label, content, sha256, created_at) VALUES ('qin_1', 'co_1', 'tsk_1', 'shared', 'Brief', 'Warm', ?, 'x'), ('qin_2', 'co_1', 'tsk_1', 'private', 'Key', NULL, ?, 'x')")
    .run("a".repeat(64), "b".repeat(64));
  expect(() => sqlite.prepare("SELECT kind FROM quest_inputs").get()).toThrow(/no such column/);
  sqlite.close();
  return file;
}

it("upgrades a 0008 database: old inputs read as text with no image fields, and stay append-only", () => {
  const db = openDb(database0008());
  const repo = new Store(db, systemClock).forCompany("co_1");
  expect(repo.listInputs("tsk_1")).toMatchObject([
    { id: "qin_1", scope: "shared", kind: "text", label: "Brief", content: "Warm", sha256: "a".repeat(64), mediaType: null, bytes: null },
    { id: "qin_2", scope: "private", kind: "text", label: "Key", content: null, sha256: "b".repeat(64), mediaType: null, bytes: null },
  ]);
  expect(() => db.sqlite.prepare("UPDATE quest_inputs SET kind = 'image' WHERE id = 'qin_1'").run()).toThrow(/append-only/);
  expect(() => db.sqlite.prepare("DELETE FROM quest_inputs WHERE id = 'qin_2'").run()).toThrow(/append-only/);
  db.close();
});
