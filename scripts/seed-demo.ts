// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `pnpm seed:demo [--reset]`: Lumen Ads (PLAN §7) with its goal and a pending org-plan approval.
// Uses COVENANT_HQ_DATA_DIR (default ~/.guildhouse). --reset only works for dirs under ./.data.
import { rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { LUMEN_COMPANY, LUMEN_GOAL } from "@covenant-hq/core";
import { createRuntime, ensureWorkspace, proposeOrg, resolveDataDir } from "@covenant-hq/server";

const dataDir = resolveDataDir();
if (process.argv.includes("--reset")) {
  const safeRoot = resolve(".data");
  if (!(dataDir + sep).startsWith(safeRoot + sep)) {
    console.error(`--reset refuses to delete ${dataDir}: only directories under ${safeRoot} can be reset`);
    process.exit(2);
  }
  rmSync(dataDir, { recursive: true, force: true });
}

const rt = createRuntime({ dataDir, dbFile: join(dataDir, "covenant-hq.sqlite"), env: {} });
const { store } = rt;
let company = store.getCompanyBySlug(LUMEN_COMPANY.slug);
if (company) {
  console.log(`seed:demo: ${company.name} already exists (${company.id}); nothing to do`);
} else {
  company = store.createCompany(LUMEN_COMPANY);
  ensureWorkspace(dataDir, company.slug);
  const repo = store.forCompany(company.id);
  const goal = repo.createGoal({ ...LUMEN_GOAL });
  const approval = proposeOrg(repo, goal.id);
  rt.orchestrator.recordLimits();
  console.log(`seed:demo: created ${company.name} (${company.id})`);
  console.log(`  goal: ${goal.title}`);
  console.log(`  org plan awaiting owner approval: ${approval.id} (${(approval.payload as { proposal: { employees: unknown[] } }).proposal.employees.length} employees)`);
}
console.log(`  data dir: ${dataDir}`);
rt.db.close();
