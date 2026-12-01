// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import {
  assertTransition,
  LimitPolicySchema,
  type ApprovalKind,
  type ApprovalStatus,
  type CovenantEvent,
  type CreateCompany,
  type CreateEmployee,
  type CreateTask,
  parseOutputSchema,
  type OutputSchema,
  type EmployeeStatus,
  type EventType,
  type LimitPolicy,
  type LimitWindow,
  type ModelTier,
  type Persona,
  type PersonaSource,
  type Priority,
  type ReviewMode,
  type RunOutcome,
  type Sprite,
  type TaskState,
  type UsageSource,
} from "@covenant-hq/core";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import type { Db, Orm } from "./client.js";
import { taskIdempotencyKey } from "./idempotency.js";
import * as s from "./schema.js";

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

export const newId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

// ------------------------------------------------------------------ row types

export interface Company {
  id: string;
  slug: string;
  name: string;
  mission: string;
  status: string;
  limitPolicy: LimitPolicy;
  createdAt: string;
}
export interface Goal {
  id: string;
  companyId: string;
  title: string;
  successCriteria: string;
  dueAt: string | null;
  status: string;
}
export interface Employee {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title: string;
  reportsTo: string | null;
  persona: Persona;
  modelPolicy: { tier: ModelTier };
  toolAllowlist: string[];
  usageShare: number;
  sprite: Sprite;
  status: EmployeeStatus;
  personaPrompt: string | null;
  personaSource: PersonaSource | null;
}
export interface Task {
  id: string;
  companyId: string;
  goalId: string | null;
  parentId: string | null;
  assigneeId: string | null;
  title: string;
  spec: string;
  priority: Priority;
  state: TaskState;
  attempts: number;
  idempotencyKey: string;
  tokenCap: number | null;
  notBefore: string | null;
  stateReason: string | null;
  acceptanceCriteria: string;
  reviewMode: ReviewMode;
  /** Narrows the hero's allowlist for this quest. Null: no extra limit. */
  allowedTools: string[] | null;
  /** M3b: the JSON the hero must return. Null: free text. */
  outputSchema: OutputSchema | null;
  /** M3b: where the host writes that JSON, relative to the workspace. */
  outputPath: string | null;
  /** M3c: fields a form quest's output should list; fewer flags it "possibly incomplete". Null: not declared. */
  expectedFields: number | null;
  /** M3e: strips a form quest's one image is read in, each its own extraction call; null: the whole image. */
  extractionTiles: number | null;
  createdAt: string;
  updatedAt: string;
}
type QuestFields = "acceptanceCriteria" | "reviewMode" | "allowedTools" | "inputs" | "outputSchema" | "outputPath" | "expectedFields" | "extractionTiles";
/** The quest fields are optional here: only callers that declare a contract pass them. */
export type NewTask = Omit<CreateTask, QuestFields> & Partial<Pick<CreateTask, QuestFields>>;
export interface QuestArtifact {
  id: string;
  companyId: string;
  taskId: string;
  runId: string;
  employeeId: string | null;
  root: "artifacts" | "workspace";
  path: string;
  bytes: number;
  sha256: string;
  createdAt: string;
}
export interface QuestReview {
  id: string;
  companyId: string;
  taskId: string;
  runId: string;
  approvalId: string;
  verdict: "accepted" | "rejected";
  reason: string | null;
  reviewer: string;
  createdAt: string;
}
export interface StoredQuestInput {
  id: string;
  companyId: string;
  taskId: string;
  scope: "shared" | "private";
  kind: "text" | "image";
  label: string;
  /** Shared text only. */
  content: string | null;
  sha256: string;
  /** Image only: the type read from its bytes, and its raw size. The bytes themselves are never in the database. */
  mediaType: string | null;
  bytes: number | null;
  createdAt: string;
}
export interface CatalogPack {
  id: string;
  name: string;
  version: string;
  license: string | null;
  licenseStatus: "ok" | "declared-only" | "overridden";
  licenseText: string | null;
  noticeText: string | null;
  copyright: string;
  source: string;
  sourceKind: string;
  format: string;
  importedAt: string;
  removedAt: string | null;
  personaCount: number;
}
export interface CatalogPersona {
  id: string;
  packId: string;
  slug: string;
  name: string;
  role: string;
  description: string;
  tier: ModelTier;
  toolsSuggested: string[];
  toolsAccepted: string[];
  tags: string[];
  inferred: string[];
  body: string;
  path: string;
}
/** `continued`: cut off, finished by one continuation. `flagged`: still cut off, left for the owner to review. */
export type RunTruncation = "continued" | "flagged";
export interface Run {
  id: string;
  companyId: string;
  taskId: string;
  employeeId: string | null;
  adapter: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  costUsd: number | null;
  usageSource: UsageSource;
  startedAt: string;
  endedAt: string | null;
  outcome: RunOutcome;
  output: string | null;
  error: string | null;
  limitSnapshot: unknown;
  tier: string | null;
  baselineTokensEst: number | null;
  routingSavedEst: number | null;
  compactionSavedEst: number | null;
  batchingSavedEst: number | null;
  overheadSavedEst: number | null;
  overheadTokens: number | null;
  tokensReasoning: number | null;
  effort: string | null;
  answerBudgetTokens: number | null;
  truncation: RunTruncation | null;
  batchId: string | null;
  promptPrefixHash: string | null;
}
/** M2 savings accounting, summed over runs (estimates; see packages/router baseline math). */
export interface SavingsSum {
  runs: number;
  actualTokens: number;
  baselineTokens: number;
  routingSaved: number;
  compactionSaved: number;
  batchingSaved: number;
  /** Not a saving: tokens a measured other transport's per-turn overhead would have added (runs.overhead_saved_est). */
  transportComparison: number;
  /** Runs that carry a transport comparison (0 = no measured comparison). */
  transportComparisonRuns: number;
  tokensIn: number;
  tokensCached: number;
  /** True when the (estimated) baseline is below the measured actual: the savings figures are then not trustworthy. */
  baselineInvalid: boolean;
  /** Per tier, all finished answers including truncated ones. tokensOut includes tokensReasoning. */
  byTier: Array<{ tier: string; runs: number; tokens: number; tokensOut: number; tokensReasoning: number }>;
  /** Runs cut off by the output limit. They are left out of baseline, actual and saved, and shown here instead. */
  truncation: { continued: number; flagged: number; tokens: number };
}
export interface Approval {
  id: string;
  companyId: string;
  kind: ApprovalKind;
  payload: Record<string, unknown>;
  proposedBy: string;
  status: ApprovalStatus;
  reason: string | null;
  resolution: string | null;
  actionHash: string | null;
  /** The exact JSON `actionHash` covers (external actions since M3b). Executors read this, never `payload`. */
  canonicalAction: string | null;
  expiresAt: string | null;
  createdAt: string;
  decidedAt: string | null;
}
export interface ExecutionReceiptRow {
  id: string;
  companyId: string;
  approvalId: string;
  actionHash: string;
  secretHash: string;
  executor: string;
  issuedAt: string;
  expiresAt: string;
  consumedAt: string | null;
  outcome: string | null;
  resultJson: string | null;
  finishedAt: string | null;
}
export interface ToolCallRecord {
  taskId: string;
  runId: string;
  employeeId: string;
  tool: string;
  category: string | null;
  outcome: "ok" | "approval" | "denied";
  code: string | null;
  argsHash: string | null;
  approvalId?: string | null;
}
/** A decided external action and what running it did, for the owner's "recent actions" list. */
export interface DecidedAction {
  approval: Approval;
  execution: { executor: string; consumedAt: string | null; outcome: string | null; result: Record<string, unknown> | null; finishedAt: string | null } | null;
}
export interface LimitSnapshot {
  id: string;
  adapter: string;
  window: LimitWindow;
  usedPct: number;
  resetsAt: string | null;
  source: string;
  ts: string;
}
export interface UsageSum {
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  total: number;
  costUsd: number | null;
  runs: number;
}

const toCompany = (r: typeof s.companies.$inferSelect): Company => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  mission: r.mission,
  status: r.status,
  limitPolicy: LimitPolicySchema.parse(JSON.parse(r.limitPolicyJson)),
  createdAt: r.createdAt,
});
const toGoal = (r: typeof s.goals.$inferSelect): Goal => ({ ...r });
const toEmployee = (r: typeof s.employees.$inferSelect): Employee => ({
  id: r.id,
  companyId: r.companyId,
  name: r.name,
  role: r.role,
  title: r.title,
  reportsTo: r.reportsTo,
  persona: JSON.parse(r.personaJson) as Persona,
  modelPolicy: JSON.parse(r.modelPolicyJson) as { tier: ModelTier },
  toolAllowlist: JSON.parse(r.toolAllowlistJson) as string[],
  personaPrompt: r.personaPrompt,
  personaSource: r.personaSourceJson ? (JSON.parse(r.personaSourceJson) as PersonaSource) : null,
  usageShare: r.usageShare,
  sprite: JSON.parse(r.spriteJson) as Sprite,
  status: r.status as EmployeeStatus,
});
const toTask = ({ allowedToolsJson, outputSchemaJson, ...r }: typeof s.tasks.$inferSelect): Task => ({
  ...r,
  priority: r.priority as Priority,
  state: r.state as TaskState,
  reviewMode: r.reviewMode as ReviewMode,
  allowedTools: allowedToolsJson === null ? null : (JSON.parse(allowedToolsJson) as string[]),
  outputSchema: readOutputSchema(outputSchemaJson),
});
/**
 * Re-checked on every read: a row edited by hand cannot hand the host a schema outside the subset. It reads as null, so
 * one bad row never breaks a listing; with its outputPath still set, the orchestrator blocks that quest instead of
 * running it as free text.
 */
function readOutputSchema(json: string | null): OutputSchema | null {
  if (json === null) return null;
  try {
    return parseOutputSchema(JSON.parse(json));
  } catch {
    return null;
  }
}
/** A refused effort is retried after a week, so a model that later takes it is not held back for good. */
export const EFFORT_REJECTION_TTL_MS = 7 * 24 * 3600_000;

const toRun = (r: typeof s.runs.$inferSelect): Run => {
  const { limitSnapshotJson, ...rest } = r;
  return {
    ...rest,
    usageSource: r.usageSource as UsageSource,
    outcome: r.outcome as RunOutcome,
    truncation: r.truncation as RunTruncation | null,
    limitSnapshot: limitSnapshotJson ? JSON.parse(limitSnapshotJson) : null,
  };
};
const toApproval = (r: typeof s.approvals.$inferSelect): Approval => {
  const { payloadJson, ...rest } = r;
  return { ...rest, kind: r.kind as ApprovalKind, status: r.status as ApprovalStatus, payload: JSON.parse(payloadJson) as Record<string, unknown> };
};
const toEvent = (r: typeof s.events.$inferSelect): CovenantEvent => ({
  id: r.id,
  companyId: r.companyId,
  type: r.type as EventType,
  entity: r.entity,
  entityId: r.entityId,
  data: JSON.parse(r.dataJson) as Record<string, unknown>,
  ts: r.ts,
});

export class NotFoundError extends Error {
  constructor(
    readonly entity: string,
    readonly id: string,
  ) {
    super(`${entity} ${id} not found`);
  }
}

type Listener = (e: CovenantEvent) => void;

const PRIORITY_RANK = sql`CASE ${s.tasks.priority} WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END`;

// ------------------------------------------------------------------ owner-level store

/**
 * Owner-level store. Anything that touches company-owned rows goes through `forCompany(id)`,
 * whose every query is filtered by that company id (PLAN §9).
 */
export class Store {
  readonly orm: Orm;
  private readonly listeners = new Set<Listener>();

  constructor(
    readonly db: Db,
    readonly clock: Clock = systemClock,
  ) {
    this.orm = db.orm;
  }

  nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  transaction<T>(fn: () => T): T {
    return this.db.sqlite.transaction(fn)();
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  appendEvent(companyId: string | null, type: EventType, entity: string, entityId: string | null, data: Record<string, unknown> = {}): CovenantEvent {
    const row = this.orm
      .insert(s.events)
      .values({ companyId, type, entity, entityId, dataJson: JSON.stringify(data), ts: this.nowIso() })
      .returning()
      .get();
    const ev = toEvent(row);
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {
        // a failing subscriber (e.g. a closed SSE stream) must not break writers
      }
    }
    return ev;
  }

  listEvents(opts: { companyId?: string | null; afterId?: number; limit?: number } = {}): CovenantEvent[] {
    const conds = [];
    if (opts.companyId) conds.push(or(eq(s.events.companyId, opts.companyId), isNull(s.events.companyId)));
    if (opts.afterId !== undefined) conds.push(gt(s.events.id, opts.afterId));
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    if (opts.afterId !== undefined) {
      return this.orm.select().from(s.events).where(and(...conds)).orderBy(asc(s.events.id)).limit(limit).all().map(toEvent);
    }
    // latest N, returned oldest-first
    return this.orm.select().from(s.events).where(and(...conds)).orderBy(desc(s.events.id)).limit(limit).all().reverse().map(toEvent);
  }

  createCompany(input: CreateCompany): Company {
    const row = this.orm
      .insert(s.companies)
      .values({
        id: newId("cmp"),
        slug: input.slug,
        name: input.name,
        mission: input.mission,
        status: "active",
        limitPolicyJson: JSON.stringify(input.limitPolicy),
        createdAt: this.nowIso(),
      })
      .returning()
      .get();
    const c = toCompany(row);
    this.appendEvent(c.id, "company.created", "company", c.id, { slug: c.slug, name: c.name });
    return c;
  }

  listCompanies(): Company[] {
    return this.orm.select().from(s.companies).orderBy(asc(s.companies.createdAt), asc(s.companies.id)).all().map(toCompany);
  }

  getCompany(id: string): Company | undefined {
    const r = this.orm.select().from(s.companies).where(eq(s.companies.id, id)).get();
    return r ? toCompany(r) : undefined;
  }

  getCompanyBySlug(slug: string): Company | undefined {
    const r = this.orm.select().from(s.companies).where(eq(s.companies.slug, slug)).get();
    return r ? toCompany(r) : undefined;
  }

  updateCompany(id: string, patch: { name?: string; mission?: string; status?: string; limitPolicy?: LimitPolicy }): Company {
    const set: Partial<typeof s.companies.$inferInsert> = {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.mission !== undefined) set.mission = patch.mission;
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.limitPolicy !== undefined) set.limitPolicyJson = JSON.stringify(patch.limitPolicy);
    const r = Object.keys(set).length
      ? this.orm.update(s.companies).set(set).where(eq(s.companies.id, id)).returning().get()
      : this.orm.select().from(s.companies).where(eq(s.companies.id, id)).get();
    if (!r) throw new NotFoundError("company", id);
    this.appendEvent(id, "company.updated", "company", id, { fields: Object.keys(patch) });
    return toCompany(r);
  }

  /** Company-scoped repository. Throws if the company does not exist. */
  forCompany(companyId: string): CompanyRepo {
    if (!this.getCompany(companyId)) throw new NotFoundError("company", companyId);
    return new CompanyRepo(this, companyId);
  }

  // ---- limit snapshots (plan-level, shared across companies)

  insertLimitSnapshot(snap: Omit<LimitSnapshot, "id" | "ts"> & { ts?: string }): LimitSnapshot {
    const row = this.orm
      .insert(s.limitSnapshots)
      .values({ id: newId("lim"), adapter: snap.adapter, window: snap.window, usedPct: snap.usedPct, resetsAt: snap.resetsAt, source: snap.source, ts: snap.ts ?? this.nowIso() })
      .returning()
      .get();
    return { ...row, window: row.window as LimitWindow };
  }

  /** Measured per-turn fixed overhead of a transport (M2c), or undefined. */
  transportOverhead(adapter: string): { adapter: string; tokens: number; source: string; measuredAt: string } | undefined {
    return this.db.orm.select().from(s.transportOverhead).where(eq(s.transportOverhead.adapter, adapter)).get();
  }
  setTransportOverhead(adapter: string, tokens: number, source: string): void {
    const row = { adapter, tokens: Math.max(0, Math.round(tokens)), source, measuredAt: new Date(this.clock.now()).toISOString() };
    this.db.orm.insert(s.transportOverhead).values(row).onConflictDoUpdate({ target: s.transportOverhead.adapter, set: row }).run();
  }

  /** Efforts a model refused within the last EFFORT_REJECTION_TTL_MS (older ones are tried again: models change). */
  effortRejections(): Array<{ model: string; effort: string; reason: string; rejectedAt: string }> {
    const since = new Date(this.clock.now() - EFFORT_REJECTION_TTL_MS).toISOString();
    return this.db.orm.select().from(s.effortRejections).where(gte(s.effortRejections.rejectedAt, since)).all();
  }
  recordEffortRejection(model: string, effort: string, reason: string): void {
    const row = { model, effort, reason: reason.slice(0, 300), rejectedAt: new Date(this.clock.now()).toISOString() };
    this.db.orm.insert(s.effortRejections).values(row).onConflictDoUpdate({ target: [s.effortRejections.model, s.effortRejections.effort], set: row }).run();
  }

  // ---- persona catalog (global; see schema.ts)

  /** One pack and its personas, in one transaction. A name + version already in the catalog is a conflict. */
  addCatalogPack(pack: Omit<CatalogPack, "id" | "importedAt" | "removedAt" | "personaCount">, personas: ReadonlyArray<Omit<CatalogPersona, "id" | "packId">>): CatalogPack {
    const importedAt = new Date(this.clock.now()).toISOString();
    const id = newId("pck");
    this.db.sqlite.transaction(() => {
      this.db.orm.insert(s.catalogPacks).values({ ...pack, id, importedAt }).run();
      for (const p of personas) {
        const { toolsSuggested, toolsAccepted, tags, inferred, ...rest } = p;
        this.db.orm.insert(s.catalogPersonas).values({ ...rest, id: newId("prs"), packId: id, toolsSuggestedJson: JSON.stringify(toolsSuggested), toolsAcceptedJson: JSON.stringify(toolsAccepted), tagsJson: JSON.stringify(tags), inferredJson: JSON.stringify(inferred) }).run();
      }
    })();
    this.appendEvent(null, "catalog.pack_imported", "pack", id, { name: pack.name, version: pack.version, license: pack.license, licenseStatus: pack.licenseStatus, personas: personas.length });
    return this.getCatalogPack(id)!;
  }
  /** Packs in the catalog; with `includeRemoved`, also those kept only for attribution. */
  listCatalogPacks(opts: { includeRemoved?: boolean } = {}): CatalogPack[] {
    const rows = this.db.sqlite
      .prepare(`SELECT p.id, (SELECT count(*) FROM catalog_personas c WHERE c.pack_id = p.id) AS n FROM catalog_packs p ${opts.includeRemoved ? "" : "WHERE p.removed_at IS NULL"} ORDER BY p.imported_at, p.rowid`)
      .all() as Array<{ id: string; n: number }>;
    return rows.map((r) => this.getCatalogPack(r.id)!);
  }
  getCatalogPack(id: string): CatalogPack | undefined {
    const r = this.db.orm.select().from(s.catalogPacks).where(eq(s.catalogPacks.id, id)).get();
    if (!r) return undefined;
    const { n } = this.db.sqlite.prepare("SELECT count(*) AS n FROM catalog_personas WHERE pack_id = ?").get(id) as { n: number };
    return { ...r, licenseStatus: r.licenseStatus as CatalogPack["licenseStatus"], personaCount: n };
  }
  findCatalogPack(name: string, version: string): CatalogPack | undefined {
    const r = this.db.orm.select({ id: s.catalogPacks.id }).from(s.catalogPacks).where(and(eq(s.catalogPacks.name, name), eq(s.catalogPacks.version, version))).get();
    return r ? this.getCatalogPack(r.id) : undefined;
  }
  /** Personas of packs still in the catalog, filtered by name, role or tag (case-insensitive substring). */
  listCatalogPersonas(filter: { q?: string; packId?: string; limit?: number } = {}): CatalogPersona[] {
    const rows = this.db.sqlite.prepare("SELECT c.id FROM catalog_personas c JOIN catalog_packs p ON p.id = c.pack_id WHERE p.removed_at IS NULL ORDER BY c.name, c.id").all() as Array<{ id: string }>;
    const q = filter.q?.trim().toLowerCase();
    const all = rows.map((r) => this.getCatalogPersona(r.id)!).filter((p) => !filter.packId || p.packId === filter.packId);
    const hits = q ? all.filter((p) => [p.name, p.role, ...p.tags].some((v) => v.toLowerCase().includes(q))) : all;
    return hits.slice(0, Math.min(filter.limit ?? 200, 1000));
  }
  getCatalogPersona(id: string): CatalogPersona | undefined {
    const r = this.db.orm.select().from(s.catalogPersonas).where(eq(s.catalogPersonas.id, id)).get();
    if (!r) return undefined;
    const { toolsSuggestedJson, toolsAcceptedJson, tagsJson, inferredJson, ...rest } = r;
    return { ...rest, tier: r.tier as ModelTier, toolsSuggested: JSON.parse(toolsSuggestedJson) as string[], toolsAccepted: JSON.parse(toolsAcceptedJson) as string[], tags: JSON.parse(tagsJson) as string[], inferred: JSON.parse(inferredJson) as string[] };
  }
  /** Does an employee, or an org plan still waiting for approval, hold a copy from this pack? */
  catalogPackInUse(id: string): boolean {
    const employee = this.db.sqlite.prepare("SELECT 1 FROM employees WHERE json_extract(persona_source_json, '$.packId') = ? LIMIT 1").get(id);
    const plan = this.db.sqlite.prepare("SELECT 1 FROM approvals WHERE kind = 'org_plan' AND status = 'pending' AND instr(payload_json, ?) > 0 LIMIT 1").get(`"packId":"${id}"`);
    return Boolean(employee || plan);
  }
  /** Remove from the catalog. Returns "kept" when a copy is in use, so its license and attribution must stay. */
  removeCatalogPack(id: string): "deleted" | "kept" {
    const pack = this.getCatalogPack(id);
    if (!pack || pack.removedAt) throw new NotFoundError("pack", id);
    const inUse = this.catalogPackInUse(id);
    this.db.sqlite.transaction(() => {
      this.db.orm.delete(s.catalogPersonas).where(eq(s.catalogPersonas.packId, id)).run();
      if (inUse) this.db.orm.update(s.catalogPacks).set({ removedAt: new Date(this.clock.now()).toISOString() }).where(eq(s.catalogPacks.id, id)).run();
      else this.db.orm.delete(s.catalogPacks).where(eq(s.catalogPacks.id, id)).run();
    })();
    this.appendEvent(null, "catalog.pack_removed", "pack", id, { name: pack.name, version: pack.version, attributionKept: inUse });
    return inUse ? "kept" : "deleted";
  }

  latestLimitSnapshots(adapter: string): LimitSnapshot[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM limit_snapshots l WHERE adapter = ? AND ts = (SELECT MAX(ts) FROM limit_snapshots WHERE adapter = l.adapter AND window = l.window) GROUP BY window ORDER BY window`,
      )
      .all(adapter) as Array<{ id: string; adapter: string; window: string; used_pct: number; resets_at: string | null; source: string; ts: string }>;
    return rows.map((r) => ({ id: r.id, adapter: r.adapter, window: r.window as LimitWindow, usedPct: r.used_pct, resetsAt: r.resets_at, source: r.source, ts: r.ts }));
  }

  /** Global count of in-flight tasks across all companies (for the global subscription cap; M0/M1 has one shared adapter). */
  countInFlight(): number {
    const r = this.orm
      .select({ n: sql<number>`count(*)` })
      .from(s.tasks)
      .where(inArray(s.tasks.state, ["claimed", "running"]))
      .get();
    return r?.n ?? 0;
  }

  /** Total tokens across ALL companies since `sinceIso` (owner-level; used to apportion the shared window). */
  totalTokensSince(sinceIso: string): number {
    const r = this.db.sqlite.prepare(`SELECT coalesce(sum(tokens_in + tokens_out), 0) AS n FROM runs WHERE started_at >= ?`).get(sinceIso) as { n: number };
    return r.n;
  }

  /** Decided external actions across all companies, newest first, with what running them did. */
  recentActions(limit = 10): DecidedAction[] {
    return this.orm
      .select()
      .from(s.approvals)
      .leftJoin(s.executionReceipts, eq(s.executionReceipts.approvalId, s.approvals.id))
      .where(and(eq(s.approvals.kind, "external_action"), sql`${s.approvals.status} <> 'pending'`))
      .orderBy(desc(s.approvals.decidedAt), desc(s.approvals.id))
      .limit(limit)
      .all()
      .map((r) => {
        const x = r.execution_receipts;
        return {
          approval: toApproval(r.approvals),
          execution: x ? { executor: x.executor, consumedAt: x.consumedAt, outcome: x.outcome, result: x.resultJson ? (JSON.parse(x.resultJson) as Record<string, unknown>) : null, finishedAt: x.finishedAt } : null,
        };
      });
  }

  /** Owner inbox: pending approvals across all companies, ranked. */
  inbox(): Approval[] {
    const rank = sql`CASE ${s.approvals.kind} WHEN 'external_action' THEN 0 WHEN 'limit_raise' THEN 1 WHEN 'decision' THEN 2 WHEN 'org_plan' THEN 3 ELSE 4 END`;
    return this.orm
      .select()
      .from(s.approvals)
      .where(eq(s.approvals.status, "pending"))
      .orderBy(rank, asc(s.approvals.createdAt), asc(s.approvals.id))
      .all()
      .map(toApproval);
  }

  // ---- prices (API adapters only)

  upsertPrice(p: typeof s.prices.$inferInsert): void {
    this.orm.insert(s.prices).values(p).onConflictDoNothing().run();
  }

  priceFor(model: string, atIso: string): typeof s.prices.$inferSelect | undefined {
    return this.orm
      .select()
      .from(s.prices)
      .where(and(eq(s.prices.model, model), lte(s.prices.effectiveFrom, atIso)))
      .orderBy(desc(s.prices.effectiveFrom), desc(s.prices.version))
      .get();
  }
}

// ------------------------------------------------------------------ company-scoped repo

export class CompanyRepo {
  constructor(
    private readonly store: Store,
    readonly companyId: string,
  ) {}

  private get orm(): Orm {
    return this.store.orm;
  }
  private now(): string {
    return this.store.nowIso();
  }
  event(type: EventType, entity: string, entityId: string | null, data: Record<string, unknown> = {}): CovenantEvent {
    return this.store.appendEvent(this.companyId, type, entity, entityId, data);
  }
  transaction<T>(fn: () => T): T {
    return this.store.transaction(fn);
  }
  /** The store clock, so expiry follows the same time as everything else. */
  nowMs(): number {
    return this.store.clock.now();
  }

  company(): Company {
    const c = this.store.getCompany(this.companyId);
    if (!c) throw new NotFoundError("company", this.companyId);
    return c;
  }

  // ---- goals
  createGoal(input: { title: string; successCriteria: string; dueAt: string | null }): Goal {
    const r = this.orm.insert(s.goals).values({ id: newId("gol"), companyId: this.companyId, ...input, status: "active" }).returning().get();
    this.event("goal.created", "goal", r.id, { title: r.title });
    return toGoal(r);
  }
  listGoals(): Goal[] {
    return this.orm.select().from(s.goals).where(eq(s.goals.companyId, this.companyId)).orderBy(asc(s.goals.id)).all().map(toGoal);
  }
  getGoal(id: string): Goal | undefined {
    const r = this.orm.select().from(s.goals).where(and(eq(s.goals.companyId, this.companyId), eq(s.goals.id, id))).get();
    return r ? toGoal(r) : undefined;
  }
  updateGoal(id: string, patch: Partial<Pick<Goal, "title" | "successCriteria" | "dueAt" | "status">>): Goal {
    const r = this.orm.update(s.goals).set(patch).where(and(eq(s.goals.companyId, this.companyId), eq(s.goals.id, id))).returning().get();
    if (!r) throw new NotFoundError("goal", id);
    this.event("goal.updated", "goal", id, { fields: Object.keys(patch) });
    return toGoal(r);
  }

  // ---- employees
  createEmployee(input: CreateEmployee): Employee {
    if (input.reportsTo && !this.getEmployee(input.reportsTo)) throw new NotFoundError("employee", input.reportsTo);
    const r = this.orm
      .insert(s.employees)
      .values({
        id: newId("emp"),
        companyId: this.companyId,
        name: input.name,
        role: input.role,
        title: input.title,
        reportsTo: input.reportsTo,
        personaJson: JSON.stringify(input.persona),
        modelPolicyJson: JSON.stringify(input.modelPolicy),
        toolAllowlistJson: JSON.stringify(input.toolAllowlist),
        usageShare: input.usageShare,
        spriteJson: JSON.stringify(input.sprite),
        status: "idle",
        personaPrompt: input.personaPrompt ?? null,
        personaSourceJson: input.personaSource ? JSON.stringify(input.personaSource) : null,
      })
      .returning()
      .get();
    this.event("employee.created", "employee", r.id, { name: r.name, role: r.role });
    return toEmployee(r);
  }
  listEmployees(): Employee[] {
    return this.orm.select().from(s.employees).where(eq(s.employees.companyId, this.companyId)).orderBy(sql`rowid`).all().map(toEmployee);
  }
  getEmployee(id: string): Employee | undefined {
    const r = this.orm.select().from(s.employees).where(and(eq(s.employees.companyId, this.companyId), eq(s.employees.id, id))).get();
    return r ? toEmployee(r) : undefined;
  }
  updateEmployee(id: string, patch: Partial<Omit<CreateEmployee, "personaSource">> & { personaSource?: CreateEmployee["personaSource"] }): Employee {
    const set: Partial<typeof s.employees.$inferInsert> = {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.role !== undefined) set.role = patch.role;
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.reportsTo !== undefined) set.reportsTo = patch.reportsTo;
    if (patch.persona !== undefined) set.personaJson = JSON.stringify(patch.persona);
    if (patch.modelPolicy !== undefined) set.modelPolicyJson = JSON.stringify(patch.modelPolicy);
    if (patch.toolAllowlist !== undefined) set.toolAllowlistJson = JSON.stringify(patch.toolAllowlist);
    if (patch.usageShare !== undefined) set.usageShare = patch.usageShare;
    if (patch.sprite !== undefined) set.spriteJson = JSON.stringify(patch.sprite);
    if (patch.personaPrompt !== undefined) set.personaPrompt = patch.personaPrompt;
    if (patch.personaSource !== undefined) set.personaSourceJson = patch.personaSource ? JSON.stringify(patch.personaSource) : null;
    const where = and(eq(s.employees.companyId, this.companyId), eq(s.employees.id, id));
    const r = Object.keys(set).length ? this.orm.update(s.employees).set(set).where(where).returning().get() : this.orm.select().from(s.employees).where(where).get();
    if (!r) throw new NotFoundError("employee", id);
    this.event("employee.updated", "employee", id, { fields: Object.keys(patch) });
    return toEmployee(r);
  }
  /** Status changes are always paired with an event, so the UI only ever reflects real events. */
  setEmployeeStatus(id: string, status: EmployeeStatus, data: Record<string, unknown> = {}): void {
    const r = this.orm
      .update(s.employees)
      .set({ status })
      .where(and(eq(s.employees.companyId, this.companyId), eq(s.employees.id, id)))
      .returning({ id: s.employees.id })
      .get();
    if (!r) throw new NotFoundError("employee", id);
    this.event("employee.status", "employee", id, { status, ...data });
  }

  // ---- tasks
  /** Idempotent: same (company, goal, parent, normalized spec) returns the existing task. */
  createTask(input: NewTask): { task: Task; created: boolean } {
    if (input.goalId && !this.getGoal(input.goalId)) throw new NotFoundError("goal", input.goalId);
    if (input.assigneeId && !this.getEmployee(input.assigneeId)) throw new NotFoundError("employee", input.assigneeId);
    if (input.parentId && !this.getTask(input.parentId)) throw new NotFoundError("task", input.parentId);
    const key = taskIdempotencyKey({ companyId: this.companyId, goalId: input.goalId, parentId: input.parentId, title: input.title, spec: input.spec });
    return this.store.transaction(() => {
      const existing = this.orm.select().from(s.tasks).where(and(eq(s.tasks.companyId, this.companyId), eq(s.tasks.idempotencyKey, key))).get();
      if (existing) return { task: toTask(existing), created: false };
      const now = this.now();
      const r = this.orm
        .insert(s.tasks)
        .values({
          id: newId("tsk"),
          companyId: this.companyId,
          goalId: input.goalId,
          parentId: input.parentId,
          assigneeId: input.assigneeId,
          title: input.title,
          spec: input.spec,
          priority: input.priority,
          state: "queued",
          attempts: 0,
          idempotencyKey: key,
          tokenCap: input.tokenCap ?? this.company().limitPolicy.perTaskTokenCap,
          notBefore: null,
          acceptanceCriteria: input.acceptanceCriteria ?? "",
          reviewMode: input.reviewMode ?? "auto",
          allowedToolsJson: input.allowedTools ? JSON.stringify(input.allowedTools) : null,
          outputSchemaJson: input.outputSchema ? JSON.stringify(input.outputSchema) : null,
          outputPath: input.outputSchema ? (input.outputPath ?? null) : null,
          expectedFields: input.outputSchema ? (input.expectedFields ?? null) : null,
          extractionTiles: input.outputSchema && (input.extractionTiles ?? 1) > 1 ? input.extractionTiles! : null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      for (const i of input.inputs ?? []) {
        const content = "content" in i ? i.content : null;
        const sha256 = "content" in i ? createHash("sha256").update(i.content, "utf8").digest("hex") : i.sha256;
        const image = i.kind === "image" ? { mediaType: i.mediaType, bytes: i.bytes } : { mediaType: null, bytes: null };
        this.orm.insert(s.questInputs).values({ id: newId("qin"), companyId: this.companyId, taskId: r.id, scope: i.scope, kind: i.kind, label: i.label, content, sha256, ...image, createdAt: now }).run();
      }
      this.event("task.created", "task", r.id, { title: r.title, assigneeId: r.assigneeId, priority: r.priority });
      return { task: toTask(r), created: true };
    });
  }
  listTasks(filter: { state?: TaskState; assigneeId?: string } = {}): Task[] {
    const conds = [eq(s.tasks.companyId, this.companyId)];
    if (filter.state) conds.push(eq(s.tasks.state, filter.state));
    if (filter.assigneeId) conds.push(eq(s.tasks.assigneeId, filter.assigneeId));
    return this.orm.select().from(s.tasks).where(and(...conds)).orderBy(asc(s.tasks.createdAt), asc(s.tasks.id)).all().map(toTask);
  }
  getTask(id: string): Task | undefined {
    const r = this.orm.select().from(s.tasks).where(and(eq(s.tasks.companyId, this.companyId), eq(s.tasks.id, id))).get();
    return r ? toTask(r) : undefined;
  }
  updateTask(id: string, patch: { title?: string; priority?: Priority; assigneeId?: string | null; tokenCap?: number | null }): Task {
    if (patch.assigneeId && !this.getEmployee(patch.assigneeId)) throw new NotFoundError("employee", patch.assigneeId);
    const r = this.orm
      .update(s.tasks)
      .set({ ...patch, updatedAt: this.now() })
      .where(and(eq(s.tasks.companyId, this.companyId), eq(s.tasks.id, id)))
      .returning()
      .get();
    if (!r) throw new NotFoundError("task", id);
    this.event("task.updated", "task", id, { fields: Object.keys(patch) });
    return toTask(r);
  }

  /** Annotate why a task is waiting (no state change). Emits task.updated only when it changes. */
  setTaskReason(id: string, reason: string | null): void {
    const r = this.orm
      .update(s.tasks)
      .set({ stateReason: reason, updatedAt: this.now() })
      .where(and(eq(s.tasks.companyId, this.companyId), eq(s.tasks.id, id)))
      .returning({ id: s.tasks.id })
      .get();
    if (!r) throw new NotFoundError("task", id);
    this.event("task.updated", "task", id, { stateReason: reason });
  }

  /** Queued tasks ready to claim now, highest priority first. */
  claimableTasks(nowIso: string, priorities?: Priority[]): Task[] {
    const conds = [
      eq(s.tasks.companyId, this.companyId),
      eq(s.tasks.state, "queued"),
      or(isNull(s.tasks.notBefore), lte(s.tasks.notBefore, nowIso)),
    ];
    if (priorities) conds.push(inArray(s.tasks.priority, priorities));
    return this.orm.select().from(s.tasks).where(and(...conds)).orderBy(PRIORITY_RANK, asc(s.tasks.createdAt), asc(s.tasks.id)).all().map(toTask);
  }

  countInFlight(): number {
    const r = this.orm
      .select({ n: sql<number>`count(*)` })
      .from(s.tasks)
      .where(and(eq(s.tasks.companyId, this.companyId), inArray(s.tasks.state, ["claimed", "running"])))
      .get();
    return r?.n ?? 0;
  }

  /**
   * Compare-and-set state transition. Returns undefined if the task was not in one of `from`
   * (someone else moved it first). The state machine is enforced for every edge.
   */
  transitionTask(id: string, from: TaskState[], to: TaskState, patch: { notBefore?: string | null; stateReason?: string | null; attemptsDelta?: number; tokenCap?: number } = {}): Task | undefined {
    for (const f of from) assertTransition(f, to);
    return this.store.transaction(() => {
      const set: Record<string, unknown> = { state: to, updatedAt: this.now() };
      if (patch.notBefore !== undefined) set.notBefore = patch.notBefore;
      if (patch.stateReason !== undefined) set.stateReason = patch.stateReason;
      if (patch.tokenCap !== undefined) set.tokenCap = patch.tokenCap;
      if (patch.attemptsDelta) set.attempts = sql`${s.tasks.attempts} + ${patch.attemptsDelta}`;
      const r = this.orm
        .update(s.tasks)
        .set(set as Partial<typeof s.tasks.$inferInsert>)
        .where(and(eq(s.tasks.companyId, this.companyId), eq(s.tasks.id, id), inArray(s.tasks.state, from)))
        .returning()
        .get();
      if (!r) return undefined;
      const t = toTask(r);
      this.event("task.state", "task", id, { state: to, from, attempts: t.attempts, notBefore: t.notBefore, reason: t.stateReason, assigneeId: t.assigneeId, title: t.title });
      return t;
    });
  }

  /** Atomic claim: queued → claimed and attempts+1, only if still queued. */
  claimTask(id: string): Task | undefined {
    return this.transitionTask(id, ["queued"], "claimed", { attemptsDelta: 1, stateReason: null });
  }

  // ---- runs
  startRun(input: { taskId: string; employeeId: string | null; adapter: string; model: string; tier?: string | null; batchId?: string | null; promptPrefixHash?: string | null; effort?: string | null; answerBudgetTokens?: number | null }): Run {
    if (!this.getTask(input.taskId)) throw new NotFoundError("task", input.taskId);
    const r = this.orm
      .insert(s.runs)
      .values({ id: newId("run"), companyId: this.companyId, ...input, startedAt: this.now(), outcome: "running" })
      .returning()
      .get();
    this.event("run.started", "run", r.id, { taskId: r.taskId, employeeId: r.employeeId, adapter: r.adapter });
    return toRun(r);
  }
  finishRun(
    id: string,
    result: {
      outcome: RunOutcome;
      tokensIn: number;
      tokensOut: number;
      tokensCached: number;
      costUsd: number | null;
      usageSource: UsageSource;
      output?: string | null;
      error?: string | null;
      limitSnapshot?: unknown;
      model?: string;
      baselineTokensEst?: number | null;
      routingSavedEst?: number | null;
      compactionSavedEst?: number | null;
      batchingSavedEst?: number | null;
      overheadSavedEst?: number | null;
      overheadTokens?: number | null;
      tokensReasoning?: number | null;
      /** The effort actually sent, when it differs from the one planned at startRun (rejected → null). */
      effort?: string | null;
      truncation?: RunTruncation | null;
    },
  ): Run {
    const r = this.orm
      .update(s.runs)
      .set({
        ...(result.model ? { model: result.model } : {}),
        ...(result.baselineTokensEst !== undefined ? { baselineTokensEst: result.baselineTokensEst } : {}),
        ...(result.routingSavedEst !== undefined ? { routingSavedEst: result.routingSavedEst } : {}),
        ...(result.compactionSavedEst !== undefined ? { compactionSavedEst: result.compactionSavedEst } : {}),
        ...(result.batchingSavedEst !== undefined ? { batchingSavedEst: result.batchingSavedEst } : {}),
        ...(result.overheadSavedEst !== undefined ? { overheadSavedEst: result.overheadSavedEst } : {}),
        ...(result.overheadTokens !== undefined ? { overheadTokens: result.overheadTokens } : {}),
        ...(result.tokensReasoning !== undefined ? { tokensReasoning: result.tokensReasoning } : {}),
        ...(result.effort !== undefined ? { effort: result.effort } : {}),
        ...(result.truncation !== undefined ? { truncation: result.truncation } : {}),
        outcome: result.outcome,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        tokensCached: result.tokensCached,
        costUsd: result.costUsd,
        usageSource: result.usageSource,
        output: result.output ?? null,
        error: result.error ?? null,
        limitSnapshotJson: result.limitSnapshot === undefined ? null : JSON.stringify(result.limitSnapshot),
        endedAt: this.now(),
      })
      .where(and(eq(s.runs.companyId, this.companyId), eq(s.runs.id, id)))
      .returning()
      .get();
    if (!r) throw new NotFoundError("run", id);
    const run = toRun(r);
    this.event("run.finished", "run", id, {
      taskId: run.taskId,
      employeeId: run.employeeId,
      outcome: run.outcome,
      tokens: run.tokensIn + run.tokensOut,
      tokensIn: run.tokensIn,
      tokensOut: run.tokensOut,
      tokensCached: run.tokensCached,
      tokensReasoning: run.tokensReasoning,
      effort: run.effort,
      truncation: run.truncation,
      usageSource: run.usageSource,
      tier: run.tier,
      model: run.model,
      batchId: run.batchId,
    });
    return run;
  }
  /** Successful runs of one employee recorded after run `afterRunId` (insertion order), oldest first. For compaction. */
  runsSince(employeeId: string, afterRunId: string | null): Run[] {
    const conds = [eq(s.runs.companyId, this.companyId), eq(s.runs.employeeId, employeeId), eq(s.runs.outcome, "success")];
    if (afterRunId) conds.push(sql`rowid > coalesce((SELECT rowid FROM runs WHERE id = ${afterRunId} AND company_id = ${this.companyId}), 0)`);
    return this.orm.select().from(s.runs).where(and(...conds)).orderBy(sql`rowid`).all().map(toRun);
  }
  /** Savings vs the strong-only, full-history baseline (successful runs with M2 accounting). */
  savingsSum(filter: { sinceIso?: string } = {}): SavingsSum {
    const since = filter.sinceIso ?? "";
    const row = this.store.db.sqlite
      .prepare(
        `SELECT count(*) AS runs, coalesce(sum(tokens_in + tokens_out), 0) AS actual, coalesce(sum(baseline_tokens_est), 0) AS baseline,
                coalesce(sum(routing_saved_est), 0) AS routing, coalesce(sum(compaction_saved_est), 0) AS compaction,
                coalesce(sum(batching_saved_est), 0) AS batching, coalesce(sum(overhead_saved_est), 0) AS overhead, count(overhead_saved_est) AS overheadRuns,
                coalesce(sum(tokens_in), 0) AS tin, coalesce(sum(tokens_cached), 0) AS tcached
           FROM runs WHERE company_id = ? AND outcome = 'success' AND truncation IS NULL AND baseline_tokens_est IS NOT NULL AND started_at >= ?`,
      )
      .get(this.companyId, since) as { runs: number; actual: number; baseline: number; routing: number; compaction: number; batching: number; overhead: number; overheadRuns: number; tin: number; tcached: number };
    const byTier = this.store.db.sqlite
      .prepare(
        `SELECT coalesce(tier, 'unrouted') AS tier, count(*) AS runs, coalesce(sum(tokens_in + tokens_out), 0) AS tokens,
                coalesce(sum(tokens_out), 0) AS tokensOut, coalesce(sum(tokens_reasoning), 0) AS tokensReasoning
           FROM runs WHERE company_id = ? AND outcome IN ('success', 'truncated') AND started_at >= ? GROUP BY tier ORDER BY tier`,
      )
      .all(this.companyId, since) as SavingsSum["byTier"];
    const cut = this.store.db.sqlite
      .prepare(
        `SELECT coalesce(sum(truncation = 'continued'), 0) AS continued, coalesce(sum(truncation = 'flagged'), 0) AS flagged, coalesce(sum(tokens_in + tokens_out), 0) AS tokens
           FROM runs WHERE company_id = ? AND truncation IS NOT NULL AND started_at >= ?`,
      )
      .get(this.companyId, since) as SavingsSum["truncation"];
    return {
      runs: row.runs,
      actualTokens: row.actual,
      baselineTokens: row.baseline,
      routingSaved: row.routing,
      compactionSaved: row.compaction,
      batchingSaved: row.batching,
      transportComparison: row.overhead,
      transportComparisonRuns: row.overheadRuns,
      tokensIn: row.tin,
      tokensCached: row.tcached,
      baselineInvalid: row.runs > 0 && row.baseline < row.actual,
      byTier,
      truncation: cut,
    };
  }
  listRuns(filter: { taskId?: string; employeeId?: string; limit?: number } = {}): Run[] {
    const conds = [eq(s.runs.companyId, this.companyId)];
    if (filter.taskId) conds.push(eq(s.runs.taskId, filter.taskId));
    if (filter.employeeId) conds.push(eq(s.runs.employeeId, filter.employeeId));
    return this.orm
      .select()
      .from(s.runs)
      .where(and(...conds))
      .orderBy(desc(s.runs.startedAt), desc(s.runs.id))
      .limit(Math.min(filter.limit ?? 100, 1000))
      .all()
      .map(toRun);
  }
  countRuns(taskId: string): number {
    const r = this.orm.select({ n: sql<number>`count(*)` }).from(s.runs).where(and(eq(s.runs.companyId, this.companyId), eq(s.runs.taskId, taskId))).get();
    return r?.n ?? 0;
  }
  usageSum(filter: { taskId?: string; employeeId?: string; sinceIso?: string; untilIso?: string } = {}): UsageSum {
    const conds = [eq(s.runs.companyId, this.companyId)];
    if (filter.taskId) conds.push(eq(s.runs.taskId, filter.taskId));
    if (filter.employeeId) conds.push(eq(s.runs.employeeId, filter.employeeId));
    if (filter.sinceIso) conds.push(gte(s.runs.startedAt, filter.sinceIso));
    if (filter.untilIso) conds.push(lte(s.runs.startedAt, filter.untilIso));
    const r = this.orm
      .select({
        tokensIn: sql<number>`coalesce(sum(${s.runs.tokensIn}), 0)`,
        tokensOut: sql<number>`coalesce(sum(${s.runs.tokensOut}), 0)`,
        tokensCached: sql<number>`coalesce(sum(${s.runs.tokensCached}), 0)`,
        costUsd: sql<number | null>`sum(${s.runs.costUsd})`,
        runs: sql<number>`count(*)`,
      })
      .from(s.runs)
      .where(and(...conds))
      .get();
    const tokensIn = r?.tokensIn ?? 0;
    const tokensOut = r?.tokensOut ?? 0;
    return { tokensIn, tokensOut, tokensCached: r?.tokensCached ?? 0, total: tokensIn + tokensOut, costUsd: r?.costUsd ?? null, runs: r?.runs ?? 0 };
  }
  /** Per-day (UTC date) usage buckets. */
  usageByDay(sinceIso: string): Array<{ day: string; total: number; runs: number }> {
    return this.store.db.sqlite
      .prepare(
        `SELECT substr(started_at, 1, 10) AS day, coalesce(sum(tokens_in + tokens_out), 0) AS total, count(*) AS runs
         FROM runs WHERE company_id = ? AND started_at >= ? GROUP BY day ORDER BY day`,
      )
      .all(this.companyId, sinceIso) as Array<{ day: string; total: number; runs: number }>;
  }

  // ---- approvals
  createApproval(input: { kind: ApprovalKind; payload: Record<string, unknown>; proposedBy: string; actionHash?: string | null; canonicalAction?: string | null; expiresAt?: string | null; reason?: string | null }): Approval {
    const r = this.orm
      .insert(s.approvals)
      .values({
        id: newId("apr"),
        companyId: this.companyId,
        kind: input.kind,
        payloadJson: JSON.stringify(input.payload),
        proposedBy: input.proposedBy,
        status: "pending",
        reason: input.reason ?? null,
        actionHash: input.actionHash ?? null,
        canonicalAction: input.canonicalAction ?? null,
        expiresAt: input.expiresAt ?? null,
        createdAt: this.now(),
      })
      .returning()
      .get();
    const a = toApproval(r);
    this.event("approval.requested", "approval", a.id, { kind: a.kind, proposedBy: a.proposedBy, summary: summarizeApproval(a) });
    return a;
  }
  listApprovals(filter: { status?: ApprovalStatus; kind?: ApprovalKind } = {}): Approval[] {
    const conds = [eq(s.approvals.companyId, this.companyId)];
    if (filter.status) conds.push(eq(s.approvals.status, filter.status));
    if (filter.kind) conds.push(eq(s.approvals.kind, filter.kind));
    return this.orm.select().from(s.approvals).where(and(...conds)).orderBy(asc(s.approvals.createdAt), asc(s.approvals.id)).all().map(toApproval);
  }
  getApproval(id: string): Approval | undefined {
    const r = this.orm.select().from(s.approvals).where(and(eq(s.approvals.companyId, this.companyId), eq(s.approvals.id, id))).get();
    return r ? toApproval(r) : undefined;
  }
  /** Edit a still-pending approval's payload. */
  updateApprovalPayload(id: string, payload: Record<string, unknown>): Approval | undefined {
    const r = this.orm
      .update(s.approvals)
      .set({ payloadJson: JSON.stringify(payload) })
      .where(and(eq(s.approvals.companyId, this.companyId), eq(s.approvals.id, id), eq(s.approvals.status, "pending")))
      .returning()
      .get();
    if (!r) return undefined;
    const a = toApproval(r);
    this.event("approval.updated", "approval", id, { kind: a.kind });
    return a;
  }
  /** Single-use decision: only pending → decided; returns undefined if already decided. */
  decideApproval(id: string, status: Exclude<ApprovalStatus, "pending">, reason: string | null, resolution: string | null): Approval | undefined {
    const r = this.orm
      .update(s.approvals)
      .set({ status, reason, resolution, decidedAt: this.now() })
      .where(and(eq(s.approvals.companyId, this.companyId), eq(s.approvals.id, id), eq(s.approvals.status, "pending")))
      .returning()
      .get();
    if (!r) return undefined;
    const a = toApproval(r);
    this.event("approval.decided", "approval", id, { kind: a.kind, status, resolution });
    return a;
  }
  /** Pending approval for the same bound action, so a repeated request does not stack up in the inbox. */
  findPendingByHash(actionHash: string): Approval | undefined {
    const r = this.orm.select().from(s.approvals).where(and(eq(s.approvals.companyId, this.companyId), eq(s.approvals.status, "pending"), eq(s.approvals.actionHash, actionHash))).get();
    return r ? toApproval(r) : undefined;
  }
  /** What an already-decided approval did. The status and decision time stay as they are. */
  setApprovalResolution(id: string, resolution: string): Approval | undefined {
    const r = this.orm.update(s.approvals).set({ resolution }).where(and(eq(s.approvals.companyId, this.companyId), eq(s.approvals.id, id))).returning().get();
    return r ? toApproval(r) : undefined;
  }

  // ---- execution receipts (broker only)
  insertReceipt(input: ReceiptInsert): ExecutionReceiptRow {
    return this.orm.insert(s.executionReceipts).values({ ...input, companyId: this.companyId, issuedAt: this.now() }).returning().get();
  }
  getReceipt(id: string): ExecutionReceiptRow | undefined {
    return this.orm.select().from(s.executionReceipts).where(and(eq(s.executionReceipts.companyId, this.companyId), eq(s.executionReceipts.id, id))).get();
  }
  /** Atomic single use: true for exactly one caller. */
  consumeReceipt(id: string): boolean {
    const r = this.orm
      .update(s.executionReceipts)
      .set({ consumedAt: this.now() })
      .where(and(eq(s.executionReceipts.companyId, this.companyId), eq(s.executionReceipts.id, id), isNull(s.executionReceipts.consumedAt)))
      .returning()
      .get();
    return r !== undefined;
  }
  finishReceipt(id: string, outcome: "succeeded" | "failed", result: Record<string, unknown>): void {
    this.orm
      .update(s.executionReceipts)
      .set({ outcome, resultJson: JSON.stringify(result), finishedAt: this.now() })
      .where(and(eq(s.executionReceipts.companyId, this.companyId), eq(s.executionReceipts.id, id)))
      .run();
  }

  // ---- tool calls
  recordToolCall(input: ToolCallRecord): void {
    this.orm.insert(s.toolCalls).values({ ...input, id: newId("tcl"), companyId: this.companyId, createdAt: this.now() }).run();
  }
  /** External actions this quest's runs asked for that nobody has decided yet. */
  pendingApprovalsForTask(taskId: string): Approval[] {
    const rows = this.orm.select({ id: s.toolCalls.approvalId }).from(s.toolCalls).where(and(eq(s.toolCalls.companyId, this.companyId), eq(s.toolCalls.taskId, taskId))).all();
    const ids = new Set(rows.map((r) => r.id));
    return this.listApprovals({ status: "pending", kind: "external_action" }).filter((a) => ids.has(a.id));
  }

  // ---- quest evidence (append-only: migration 0008 refuses UPDATE and DELETE). Rowid is insertion order, oldest first;
  // timestamps can tie, and what the last review said is what the hero is told.
  recordArtifact(input: Omit<QuestArtifact, "id" | "companyId" | "createdAt">): QuestArtifact {
    return this.orm.insert(s.questArtifacts).values({ ...input, id: newId("art"), companyId: this.companyId, createdAt: this.now() }).returning().get() as QuestArtifact;
  }
  listArtifacts(taskId: string, runId?: string): QuestArtifact[] {
    const conds = [eq(s.questArtifacts.companyId, this.companyId), eq(s.questArtifacts.taskId, taskId)];
    if (runId) conds.push(eq(s.questArtifacts.runId, runId));
    return this.orm.select().from(s.questArtifacts).where(and(...conds)).orderBy(sql`rowid`).all() as QuestArtifact[];
  }
  recordReview(input: Omit<QuestReview, "id" | "companyId" | "createdAt">): QuestReview {
    return this.orm.insert(s.questReviews).values({ ...input, id: newId("rev"), companyId: this.companyId, createdAt: this.now() }).returning().get() as QuestReview;
  }
  listReviews(taskId: string): QuestReview[] {
    return this.orm.select().from(s.questReviews).where(and(eq(s.questReviews.companyId, this.companyId), eq(s.questReviews.taskId, taskId))).orderBy(sql`rowid`).all() as QuestReview[];
  }
  listInputs(taskId: string): StoredQuestInput[] {
    return this.orm.select().from(s.questInputs).where(and(eq(s.questInputs.companyId, this.companyId), eq(s.questInputs.taskId, taskId))).orderBy(sql`rowid`).all() as StoredQuestInput[];
  }

  countToolCalls(taskId: string): number {
    const r = this.orm.select({ n: sql<number>`count(*)` }).from(s.toolCalls).where(and(eq(s.toolCalls.companyId, this.companyId), eq(s.toolCalls.taskId, taskId))).get();
    return r?.n ?? 0;
  }
}

/** Rows of the approval flow that only the broker touches. All scoped to this company by the caller's repo. */
export interface ReceiptInsert {
  id: string;
  approvalId: string;
  actionHash: string;
  secretHash: string;
  executor: string;
  expiresAt: string;
}

export function summarizeApproval(a: Pick<Approval, "kind" | "payload">): string {
  const p = a.payload;
  switch (a.kind) {
    case "org_plan":
      return "Approve org plan";
    case "external_action":
      return `Approve ${String(p.action ?? "external action")} (${p.executor ? `runs ${String(p.executor)}` : "no executor"})`;
    case "limit_raise":
      return `Usage ${String(p.window ?? "")} window at ${String(p.usedPct ?? "?")}% — high priority only`;
    case "decision":
      return String(p.title ?? "Decision needed");
    default:
      return a.kind;
  }
}
