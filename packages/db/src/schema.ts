// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** PLAN §13. Every company-owned row carries company_id; the repo layer requires it on every query. */

export const companies = sqliteTable("companies", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  mission: text("mission").notNull().default(""),
  status: text("status").notNull().default("active"),
  limitPolicyJson: text("limit_policy_json").notNull(),
  createdAt: text("created_at").notNull(),
});

export const goals = sqliteTable(
  "goals",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    title: text("title").notNull(),
    successCriteria: text("success_criteria").notNull().default(""),
    dueAt: text("due_at"),
    status: text("status").notNull().default("active"),
  },
  (t) => [index("goals_company_idx").on(t.companyId)],
);

export const employees = sqliteTable(
  "employees",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    name: text("name").notNull(),
    role: text("role").notNull(),
    title: text("title").notNull().default(""),
    reportsTo: text("reports_to"),
    personaJson: text("persona_json").notNull(),
    modelPolicyJson: text("model_policy_json").notNull(),
    toolAllowlistJson: text("tool_allowlist_json").notNull().default("[]"),
    usageShare: real("usage_share").notNull().default(0),
    spriteJson: text("sprite_json").notNull(),
    status: text("status").notNull().default("idle"),
    /** M3a: system prompt copied from a catalog persona, and where it came from. Null for hand-made employees. */
    personaPrompt: text("persona_prompt"),
    personaSourceJson: text("persona_source_json"),
  },
  (t) => [index("employees_company_idx").on(t.companyId)],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    goalId: text("goal_id"),
    parentId: text("parent_id"),
    assigneeId: text("assignee_id"),
    title: text("title").notNull(),
    spec: text("spec").notNull().default(""),
    priority: text("priority").notNull().default("normal"),
    state: text("state").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    idempotencyKey: text("idempotency_key").notNull(),
    tokenCap: integer("token_cap"),
    notBefore: text("not_before"),
    /** Human-readable reason the task is waiting/blocked (limit guard, token cap, logic error). */
    stateReason: text("state_reason"),
    /** What the owner checks at review. */
    acceptanceCriteria: text("acceptance_criteria").notNull().default(""),
    /** auto | human. Rows from before quests are `auto`, so they keep closing the way they did. */
    reviewMode: text("review_mode").notNull().default("auto"),
    /** JSON tool names this quest may use, on top of the hero's allowlist. Null: no extra limit. */
    allowedToolsJson: text("allowed_tools_json"),
    /** M3b: the declared output schema as JSON (a JSON Schema subset). Null: the answer is free text. */
    outputSchemaJson: text("output_schema_json"),
    /** M3b: where the host writes the checked output, relative to the workspace. Set exactly when the schema is. */
    outputPath: text("output_path"),
    /** M3c: how many fields the form should have, when the owner knows. Fewer listed flags the quest "possibly incomplete". */
    expectedFields: integer("expected_fields"),
    /** M3e: overlapping horizontal strips a form quest's image is read in (null or 1: the whole image). */
    extractionTiles: integer("extraction_tiles"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("tasks_idempotency_key_unique").on(t.idempotencyKey), index("tasks_company_state_idx").on(t.companyId, t.state)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    taskId: text("task_id").notNull(),
    employeeId: text("employee_id"),
    adapter: text("adapter").notNull(),
    model: text("model").notNull(),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    tokensCached: integer("tokens_cached").notNull().default(0),
    costUsd: real("cost_usd"),
    usageSource: text("usage_source").notNull().default("estimated"),
    startedAt: text("started_at").notNull(),
    endedAt: text("ended_at"),
    outcome: text("outcome").notNull().default("running"),
    output: text("output"),
    error: text("error"),
    limitSnapshotJson: text("limit_snapshot_json"),
    /** Router tier (light|standard|strong); null for runs recorded before M2. */
    tier: text("tier"),
    /** M2 accounting (estimates): a strong-only, full-history prompt for the same task. */
    baselineTokensEst: integer("baseline_tokens_est"),
    /** Estimated tokens saved by routing to a lighter tier, and by compaction (summary instead of transcript). */
    routingSavedEst: integer("routing_saved_est"),
    compactionSavedEst: integer("compaction_saved_est"),
    /**
     * M2c: estimated tokens saved by batching (shared per-turn overhead). `overhead_saved_est` is NOT a saving:
     * it is the extra per-turn overhead a measured other transport (codex app-server) would have added, shown
     * as a separate comparison; null when no measured comparison exists.
     */
    batchingSavedEst: integer("batching_saved_est"),
    overheadSavedEst: integer("overhead_saved_est"),
    /** M2c: the transport's per-turn fixed overhead (tokens) used for this run's accounting. */
    overheadTokens: integer("overhead_tokens"),
    /** M2d: reasoning tokens (already inside tokens_out), when the provider reports them. */
    tokensReasoning: integer("tokens_reasoning"),
    /** M2d: reasoning effort actually sent (null = model default) and the answer budget in force (null = off). */
    effort: text("effort"),
    answerBudgetTokens: integer("answer_budget_tokens"),
    /** M2d: null = not cut off; `continued` = cut off, finished by one continuation; `flagged` = left for the owner. */
    truncation: text("truncation"),
    /** Runs merged into one turn share a batch id. */
    batchId: text("batch_id"),
    /** sha256 of the stable prompt prefix (company-level since M2c: system → charter → tools → memory format). */
    promptPrefixHash: text("prompt_prefix_hash"),
  },
  (t) => [index("runs_company_idx").on(t.companyId), index("runs_task_idx").on(t.taskId), index("runs_employee_idx").on(t.employeeId)],
);

/** M2c: measured per-turn fixed input overhead of a transport (system instructions, tool schemas …). */
export const transportOverhead = sqliteTable("transport_overhead", {
  adapter: text("adapter").primaryKey(),
  tokens: integer("tokens").notNull(),
  /** probe | first_turn | default */
  source: text("source").notNull(),
  measuredAt: text("measured_at").notNull(),
});

/** Limit windows belong to the shared plan (adapter), not to a company. */
export const limitSnapshots = sqliteTable("limit_snapshots", {
  id: text("id").primaryKey(),
  adapter: text("adapter").notNull(),
  window: text("window").notNull(),
  usedPct: real("used_pct").notNull(),
  resetsAt: text("resets_at"),
  source: text("source").notNull(),
  ts: text("ts").notNull(),
});

export const approvals = sqliteTable(
  "approvals",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    kind: text("kind").notNull(),
    payloadJson: text("payload_json").notNull(),
    proposedBy: text("proposed_by").notNull(),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    /** What approving actually did (e.g. "approved (simulated, not executed)"). */
    resolution: text("resolution"),
    /** sha256 of the canonical action, for external actions (vendored broker binding). */
    actionHash: text("action_hash"),
    /** M3b: the exact canonical JSON that `action_hash` covers. Executors read this, never `payload_json`. */
    canonicalAction: text("canonical_action"),
    /** M3b: after this an external action can no longer be approved or executed. */
    expiresAt: text("expires_at"),
    createdAt: text("created_at").notNull(),
    decidedAt: text("decided_at"),
  },
  (t) => [index("approvals_company_status_idx").on(t.companyId, t.status)],
);

/**
 * M3b: one-time execution receipts. One per approval, at most. Triggers refuse DELETE and any change to a consumed
 * receipt's `consumed_at` (see migration 0007). Only the hash of the receipt secret is stored.
 */
export const executionReceipts = sqliteTable(
  "execution_receipts",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    approvalId: text("approval_id").notNull().references(() => approvals.id),
    actionHash: text("action_hash").notNull(),
    secretHash: text("secret_hash").notNull(),
    executor: text("executor").notNull(),
    issuedAt: text("issued_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    consumedAt: text("consumed_at"),
    /** succeeded | failed; null while running, or forever if the process died mid-execution (never retried). */
    outcome: text("outcome"),
    resultJson: text("result_json"),
    finishedAt: text("finished_at"),
  },
  (t) => [uniqueIndex("execution_receipts_approval_unique").on(t.approvalId), index("execution_receipts_company_idx").on(t.companyId)],
);

/** M3b: every tool call an employee attempted, allowed or not. Backs the per-task cap and the audit trail. */
export const toolCalls = sqliteTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    taskId: text("task_id").notNull(),
    runId: text("run_id").notNull(),
    employeeId: text("employee_id").notNull(),
    tool: text("tool").notNull(),
    category: text("category"),
    /** ok | approval | denied */
    outcome: text("outcome").notNull(),
    code: text("code"),
    argsHash: text("args_hash"),
    /** The approval this call raised or joined, so a quest can find its own pending external actions. */
    approvalId: text("approval_id"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("tool_calls_company_task_idx").on(t.companyId, t.taskId)],
);

/** Append-only. UPDATE and DELETE are rejected by triggers (see migrations). */
export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    companyId: text("company_id"),
    type: text("type").notNull(),
    entity: text("entity").notNull(),
    entityId: text("entity_id"),
    dataJson: text("data_json").notNull(),
    ts: text("ts").notNull(),
  },
  (t) => [index("events_company_idx").on(t.companyId, t.id)],
);

/** API adapters only; subscription adapters have no per-token price. */
export const prices = sqliteTable(
  "prices",
  {
    model: text("model").notNull(),
    version: integer("version").notNull(),
    inPerMtok: real("in_per_mtok").notNull(),
    outPerMtok: real("out_per_mtok").notNull(),
    cachedPerMtok: real("cached_per_mtok").notNull(),
    effectiveFrom: text("effective_from").notNull(),
  },
  (t) => [uniqueIndex("prices_model_version_unique").on(t.model, t.version)],
);

// ------------------------------------------------------------------ Score memory (PLAN §13)
// Every row carries company_id.

/** Captured sources: immutable (triggers reject UPDATE/DELETE); identity is sha256 of the content. */
export const sources = sqliteTable(
  "sources",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    uri: text("uri"),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    byteSize: integer("byte_size").notNull(),
    addedBy: text("added_by").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("sources_company_hash_unique").on(t.companyId, t.contentHash), index("sources_company_idx").on(t.companyId)],
);

/** Claims: the quote was found verbatim in the source at insert time (quote_start is its offset). */
export const claims = sqliteTable(
  "claims",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    text: text("text").notNull(),
    sourceId: text("source_id").notNull(),
    quote: text("quote").notNull(),
    quoteStart: integer("quote_start").notNull(),
    status: text("status").notNull().default("verified"),
    proposedBy: text("proposed_by").notNull(),
    originRunId: text("origin_run_id"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("claims_company_idx").on(t.companyId)],
);

/** Decisions: content immutable; status follows proposed → approved|rejected, approved → superseded. */
export const decisions = sqliteTable(
  "decisions",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    title: text("title").notNull(),
    topic: text("topic"),
    selectedOption: text("selected_option").notNull(),
    alternativesJson: text("alternatives_json").notNull().default("[]"),
    rationale: text("rationale").notNull(),
    evidenceJson: text("evidence_json").notNull().default("[]"),
    dissentJson: text("dissent_json").notNull().default("[]"),
    supersedesId: text("supersedes_id"),
    status: text("status").notNull().default("proposed"),
    proposedBy: text("proposed_by").notNull(),
    originRunId: text("origin_run_id"),
    /** The inbox approval (kind `decision`) that decides this proposal. */
    approvalId: text("approval_id"),
    decidedBy: text("decided_by"),
    decidedAt: text("decided_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("decisions_company_status_idx").on(t.companyId, t.status)],
);

/** Append-only supersession history: one successor per decision. */
export const decisionSupersessions = sqliteTable(
  "decision_supersessions",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    oldDecisionId: text("old_decision_id").notNull(),
    newDecisionId: text("new_decision_id").notNull(),
    approvedBy: text("approved_by").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("decision_supersessions_old_unique").on(t.oldDecisionId), index("decision_supersessions_company_idx").on(t.companyId)],
);

/** Rolling per-employee summaries (compaction). Append-only; the highest version is current. */
export const summaries = sqliteTable(
  "summaries",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    employeeId: text("employee_id").notNull(),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    /** Runs folded into this summary (cumulative) and the last one included. */
    runCount: integer("run_count").notNull(),
    tokensCovered: integer("tokens_covered").notNull(),
    lastRunId: text("last_run_id"),
    lastRunStartedAt: text("last_run_started_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [uniqueIndex("summaries_employee_version_unique").on(t.companyId, t.employeeId, t.version)],
);

/** M2d: a model refused a reasoning effort (HTTP 400); that effort is not sent to it again for a while. */
export const effortRejections = sqliteTable(
  "effort_rejections",
  {
    model: text("model").notNull(),
    effort: text("effort").notNull(),
    reason: text("reason").notNull(),
    rejectedAt: text("rejected_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.model, t.effort] })],
);

/**
 * M3a persona catalog. Global, not company-owned: a company gets a copy on the employee when a persona is used, so
 * nothing here is read at run time and company scoping is unchanged.
 */
export const catalogPacks = sqliteTable(
  "catalog_packs",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    version: text("version").notNull(),
    /** SPDX id, or null when the owner imported an unlicensed pack anyway. */
    license: text("license"),
    /** ok | declared-only | overridden */
    licenseStatus: text("license_status").notNull(),
    licenseText: text("license_text"),
    noticeText: text("notice_text"),
    copyright: text("copyright").notNull().default(""),
    source: text("source").notNull().default(""),
    sourceKind: text("source_kind").notNull(),
    format: text("format").notNull(),
    importedAt: text("imported_at").notNull(),
    /** Set when removed from the catalog while an employee still uses a copy: its attribution must stay. */
    removedAt: text("removed_at"),
  },
  (t) => [uniqueIndex("catalog_packs_name_version_unique").on(t.name, t.version)],
);

export const catalogPersonas = sqliteTable(
  "catalog_personas",
  {
    id: text("id").primaryKey(),
    packId: text("pack_id").notNull().references(() => catalogPacks.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    role: text("role").notNull(),
    description: text("description").notNull(),
    tier: text("tier").notNull(),
    /** What the pack suggested, and the part of it the owner accepted at import. Only the latter is ever applied. */
    toolsSuggestedJson: text("tools_suggested_json").notNull().default("[]"),
    toolsAcceptedJson: text("tools_accepted_json").notNull().default("[]"),
    tagsJson: text("tags_json").notNull().default("[]"),
    inferredJson: text("inferred_json").notNull().default("[]"),
    body: text("body").notNull(),
    path: text("path").notNull(),
  },
  (t) => [uniqueIndex("catalog_personas_pack_slug_unique").on(t.packId, t.slug), index("catalog_personas_pack_idx").on(t.packId)],
);

/**
 * What a quest produced. `root` says which tree `path` is relative to: `artifacts` is companies/<slug>/artifacts,
 * `workspace` is workspaces/<companyId>. Append-only (migration 0008): a rewrite adds a row with a new hash.
 */
export const questArtifacts = sqliteTable(
  "quest_artifacts",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    taskId: text("task_id").notNull().references(() => tasks.id),
    runId: text("run_id").notNull().references(() => runs.id),
    employeeId: text("employee_id"),
    root: text("root").notNull(),
    path: text("path").notNull(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("quest_artifacts_company_task_idx").on(t.companyId, t.taskId)],
);

/** A human verdict on one run of a quest. Append-only (migration 0008). */
export const questReviews = sqliteTable(
  "quest_reviews",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    taskId: text("task_id").notNull().references(() => tasks.id),
    runId: text("run_id").notNull().references(() => runs.id),
    approvalId: text("approval_id").notNull().references(() => approvals.id),
    /** accepted | rejected */
    verdict: text("verdict").notNull(),
    reason: text("reason"),
    reviewer: text("reviewer").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("quest_reviews_company_task_idx").on(t.companyId, t.taskId), uniqueIndex("quest_reviews_approval_unique").on(t.approvalId)],
);

/** Declared quest inputs. `content` is set for shared inputs only; a private one is a label and a hash. Append-only. */
export const questInputs = sqliteTable(
  "quest_inputs",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id").notNull().references(() => companies.id),
    taskId: text("task_id").notNull().references(() => tasks.id),
    /** shared | private */
    scope: text("scope").notNull(),
    label: text("label").notNull(),
    content: text("content"),
    sha256: text("sha256").notNull(),
    createdAt: text("created_at").notNull(),
    /** text | image. Rows from before M2 are text. */
    kind: text("kind").notNull().default("text"),
    /** image only: the type read from the bytes. */
    mediaType: text("media_type"),
    /** image only: raw size in bytes. */
    bytes: integer("bytes"),
  },
  (t) => [index("quest_inputs_company_task_idx").on(t.companyId, t.taskId)],
);
