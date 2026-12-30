// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { CovenantEvent, EmployeeStatus, Persona, Priority, Sprite, TaskState } from "@covenant-hq/core";

export interface PortfolioCompany {
  id: string;
  slug: string;
  name: string;
  status: string;
  goalPct: number;
  windowShare: number;
  inboxCount: number;
  employees: Array<{ id: string; name: string; status: EmployeeStatus; sprite: Sprite }>;
  guard: "ok" | "warn" | "pause";
}
export interface Employee {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title: string;
  reportsTo: string | null;
  persona: Persona;
  sprite: Sprite;
  status: EmployeeStatus;
  usageShare: number;
  personaPrompt: string | null;
  personaSource: { packName: string; packVersion: string; personaName: string; license: string; copyright: string; source: string } | null;
  toolAllowlist: string[];
}
export interface PackPreview {
  id: string;
  sourceKind: string;
  format: "v1" | "agency-agents";
  manifest: { name: string; version: string; license: string | null; source: string; copyright: string };
  inferredManifest: string[];
  license: { status: "ok" | "declared-only" | "missing"; declared: string | null; detected: string | null; excerpt: string | null; hasNotice: boolean };
  personas: Array<{ slug: string; name: string; role: string; description: string; tier: string; tools: string[]; tags: string[]; inferred: string[]; path: string; excerpt: string; bodyChars: number; promptTokens: number; trimmed: boolean }>;
  errors: Array<{ file: string; message: string }>;
  warnings: string[];
  skipped: number;
  duplicate: boolean;
}
export interface CatalogPack {
  id: string;
  name: string;
  version: string;
  license: string | null;
  licenseStatus: "ok" | "declared-only" | "overridden";
  copyright: string;
  source: string;
  personaCount: number;
}
export interface CatalogPersona {
  id: string;
  packId: string;
  name: string;
  role: string;
  description: string;
  tier: string;
  toolsSuggested: string[];
  toolsAccepted: string[];
  tags: string[];
  inferred: string[];
  excerpt: string;
  bodyChars: number;
}
export interface Task {
  spec: string;
  acceptanceCriteria: string;
  id: string;
  companyId: string;
  assigneeId: string | null;
  title: string;
  priority: Priority;
  state: TaskState;
  attempts: number;
  stateReason: string | null;
  notBefore: string | null;
  reviewMode: "auto" | "human";
}
/** The exact action an approval is bound to (hash-checked by the broker). */
export interface BoundAction {
  action: string;
  category: string;
  target: string;
  args: Record<string, unknown>;
  executor?: string;
  destination?: { host: string };
}
export interface RecentAction {
  approval: { id: string; status: string; resolution: string | null; decidedAt: string | null };
  boundAction: BoundAction | null;
  companyName: string;
  execution: { executor: string; outcome: string | null; result: Record<string, unknown> | null } | null;
}
export interface ToolInfo {
  name: string;
  description: string;
}
export interface InboxItem {
  id: string;
  companyId: string;
  companyName: string;
  kind: string;
  boundAction: BoundAction | null;
  expiresAt: string | null;
  payload: Record<string, unknown>;
  proposedBy: string;
  status: string;
  summary: string;
  reason: string | null;
  createdAt: string;
}
export interface UsageSum {
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  total: number;
  runs: number;
  costUsd: number | null;
}
export interface Savings {
  runs: number;
  actualTokens: number;
  baselineTokens: number;
  routingSaved: number;
  compactionSaved: number;
  batchingSaved: number;
  /** Not a saving: extra tokens a measured codex per-turn overhead would have added. */
  transportComparison: number;
  transportComparisonRuns: number;
  tokensIn: number;
  tokensCached: number;
  baselineInvalid: boolean;
  /** tokensOut includes tokensReasoning. */
  byTier: Array<{ tier: string; runs: number; tokens: number; tokensOut: number; tokensReasoning: number }>;
  /** Cut-off runs: left out of baseline, actual and saved. */
  truncation: { continued: number; flagged: number; tokens: number };
}
export interface TierOutput {
  model: string | null;
  effort: string | null;
  effortSource: "collision" | "pinned" | null;
  effortRejected: string | null;
  answerTokens: number | null;
  maxOutputTokens: number | null;
}
export type OutputPlan = Record<"light" | "standard" | "strong", TierOutput>;
export interface Usage {
  adapter: string;
  billing: string;
  usageReported: boolean;
  snapshots: Array<{ window: string; usedPct: number; resetsAt: string | null; source: string; ts: string }>;
  usageUrl: string;
  overheadTokens: number;
  usageLimitPause: { since: string; message: string } | null;
  tierModels: Record<"light" | "standard" | "strong", string | null> | null;
  outputPlan: OutputPlan | null;
  effortSupported: boolean;
  companies: Array<{ companyId: string; name: string; windowShare: number; guard: { level: string; reason: string; effectivePct: number; resumeAt: string | null }; today: UsageSum; week: UsageSum; savings: Savings }>;
}
export interface EmployeeSummary {
  employee: Employee;
  currentTask: Task | null;
  lastOutput: string | null;
  tokens: { today: number; week: number };
  windowShare: { company: number; employeeOfCompanyPct: number; planned: number };
  recentRuns: Array<{ id: string; outcome: string; tokensIn: number; tokensOut: number; startedAt: string; usageSource: string; tier: string | null; model: string }>;
  summaries: Array<{ id: string; version: number; content: string; runCount: number; tokensCovered: number; createdAt: string }>;
}
export interface ScoreItem {
  kind: "decision" | "claim" | "source";
  id: string;
  title: string;
  text: string;
  status: string;
  rationale: string | null;
  alternatives: string[];
  dissent: Array<{ by: string; note: string }>;
  evidence: Array<{ recordId: string; stance: string; title: string; quote: string | null; sourceId: string | null; digest: string | null }>;
  supersedesId: string | null;
  supersededById: string | null;
  createdAt: string;
}
export interface MemoryView {
  decisions: ScoreItem[];
  claims: Array<{ id: string; text: string; sourceId: string; quote: string; status: string; proposedBy: string; createdAt: string }>;
  sources: Array<{ id: string; title: string; kind: string; contentHash: string; byteSize: number; createdAt: string }>;
  supersessions: Array<{ oldDecisionId: string; newDecisionId: string; createdAt: string }>;
}
export interface ChatgptStatus {
  connected: boolean;
  planEnabled: boolean;
  registered: boolean;
  account: { email: string | null; name: string | null } | null;
  showPlanNotice: boolean;
}
export interface LiveStatus {
  allowed: boolean;
  active: boolean;
  adapter: string;
  transport?: "chatgpt-direct" | "codex" | "local";
  requireLive?: boolean;
  /** `none`: Guildhouse sends prompts only to this machine. */
  dataEgress?: "none" | "cloud";
  canEnable?: boolean;
  reason?: string | null;
  tierModels?: Record<"light" | "standard" | "strong", string | null>;
  tierWarning?: string | null;
  outputPlan?: OutputPlan | null;
  effortSupported?: boolean;
  usageLimitPause?: { since: string; message: string } | null;
  account: { available: boolean; signedIn: boolean; planType: string | null; version: string | null } | null;
}
export type { CovenantEvent };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

let tokenPromise: Promise<string> | null = null;
/** Local UI token from the same-origin bootstrap (PLAN §15); required on every mutating request. */
function uiToken(): Promise<string> {
  tokenPromise ??= fetch("/api/session", { credentials: "same-origin" })
    .then(async (res) => {
      if (!res.ok) throw new ApiError(res.status, `GET /api/session failed with ${res.status}`);
      return ((await res.json()) as { token: string }).token;
    })
    .catch((err: unknown) => {
      tokenPromise = null; // retry on the next call
      throw err;
    });
  return tokenPromise;
}

/** Upload a file's raw bytes (the persona pack zip). */
export async function apiUpload<T>(path: string, file: Blob, contentType = "application/zip"): Promise<T> {
  const res = await fetch(`/api${path}`, { method: "POST", headers: { "x-covenant-token": await uiToken(), "content-type": contentType }, body: file });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, json?.error ?? `upload failed with ${res.status}`);
  return json as T;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json" };
  if (method !== "GET") headers["x-covenant-token"] = await uiToken();
  const res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, json?.error ?? `${method} ${path} failed with ${res.status}`);
  return json as T;
}
