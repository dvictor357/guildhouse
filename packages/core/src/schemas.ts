// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { z } from "zod";
import { EXTERNAL_ACTIONS, LIMIT_WINDOWS, MODEL_TIERS, PRIORITIES, REVIEW_MODES } from "./enums.js";
import { IMAGE_MEDIA_TYPES, MAX_IMAGE_BYTES, MAX_IMAGE_INPUTS } from "./images.js";
import { OutputSchemaError, parseOutputSchema, type OutputSchema } from "./output-schema.js";

export const SlugSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "slug must be lowercase letters, digits and single dashes");

export const LimitPolicySchema = z
  .object({
    /** Share of the shared subscription window this company may use (0..1). */
    windowShare: z.number().min(0).max(1).default(1),
    dailyTokenCap: z.number().int().positive().nullable().default(null),
    weeklyTokenCap: z.number().int().positive().nullable().default(null),
    /** Default per-task token cap for new tasks. */
    perTaskTokenCap: z.number().int().positive().default(20_000),
  })
  .strict();
export type LimitPolicy = z.infer<typeof LimitPolicySchema>;

export const CreateCompanySchema = z
  .object({
    slug: SlugSchema,
    name: z.string().trim().min(1).max(120),
    mission: z.string().trim().max(2000).default(""),
    limitPolicy: LimitPolicySchema.default({ windowShare: 1, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000 }),
  })
  .strict();
export type CreateCompany = z.infer<typeof CreateCompanySchema>;
export const UpdateCompanySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    mission: z.string().trim().max(2000).optional(),
    status: z.enum(["active", "paused", "archived"]).optional(),
    limitPolicy: LimitPolicySchema.optional(),
  })
  .strict();

export const CreateGoalSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    successCriteria: z.string().trim().max(2000).default(""),
    dueAt: z.string().datetime().nullable().default(null),
  })
  .strict();
export const UpdateGoalSchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    successCriteria: z.string().trim().max(2000).optional(),
    dueAt: z.string().datetime().nullable().optional(),
    status: z.enum(["active", "achieved", "dropped"]).optional(),
  })
  .strict();

export const PersonaSchema = z
  .object({
    voice: z.string().trim().max(400),
    values: z.string().trim().max(400),
    dont: z.string().trim().max(400),
  })
  .strict();
export type Persona = z.infer<typeof PersonaSchema>;

const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const SpriteSchema = z.object({ shirt: HexColor, hair: HexColor, skin: HexColor }).strict();
export type Sprite = z.infer<typeof SpriteSchema>;

/** Longest persona system prompt an employee can hold (same limit as a catalog persona). */
export const MAX_PERSONA_PROMPT_CHARS = 64 * 1024;

/** Where an employee's persona came from. Copied with it, so the attribution outlives the catalog entry. */
export const PersonaSourceSchema = z
  .object({
    packId: z.string().max(60),
    packName: z.string().max(120),
    packVersion: z.string().max(40),
    personaName: z.string().max(120),
    license: z.string().max(120),
    copyright: z.string().max(500),
    source: z.string().max(500),
  })
  .strict();
export type PersonaSource = z.infer<typeof PersonaSourceSchema>;

export const CreateEmployeeSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    role: z.string().trim().min(1).max(120),
    title: z.string().trim().max(120).default(""),
    reportsTo: z.string().nullable().default(null),
    persona: PersonaSchema,
    modelPolicy: z.object({ tier: z.enum(MODEL_TIERS) }).strict().default({ tier: "light" }),
    toolAllowlist: z.array(z.string().max(100)).max(50).default([]),
    usageShare: z.number().min(0).max(1).default(0),
    sprite: SpriteSchema,
    /** System prompt copied from a catalog persona. Untrusted text; see packages/router buildPrompt. */
    personaPrompt: z.string().max(MAX_PERSONA_PROMPT_CHARS).nullable().default(null),
    personaSource: PersonaSourceSchema.nullable().default(null),
  })
  .strict();
export type CreateEmployee = z.infer<typeof CreateEmployeeSchema>;
/**
 * Every field optional and none defaulted: `.partial()` on CreateEmployeeSchema keeps its defaults, so a patch of
 * one field would reset the others. personaSource is not editable: only applying a catalog persona sets it.
 */
export const UpdateEmployeeSchema = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    role: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().max(120).optional(),
    reportsTo: z.string().nullable().optional(),
    persona: PersonaSchema.optional(),
    modelPolicy: z.object({ tier: z.enum(MODEL_TIERS) }).strict().optional(),
    toolAllowlist: z.array(z.string().max(100)).max(50).optional(),
    usageShare: z.number().min(0).max(1).optional(),
    sprite: SpriteSchema.optional(),
    personaPrompt: z.string().max(MAX_PERSONA_PROMPT_CHARS).nullable().optional(),
  })
  .strict();

/**
 * Shared input text reaches the hero. A private input never leaves its owner: the host keeps only a label and a hash.
 * Hash rule, the same for both scopes: SHA-256 (hex) of the UTF-8 text with leading and trailing whitespace trimmed,
 * which is exactly the text the host keeps for a shared input. Private hashes made by the quest form before this rule
 * (commit 5093cd5 and earlier) covered the untrimmed text; those rows are kept as they are and nothing re-checks them.
 */
const InputLabel = z.string().trim().min(1).max(120);
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
/**
 * An image input (M2) is a reference, never bytes: its SHA-256 (of the raw file), real type and size. A shared image must
 * already be uploaded to the guild (POST /inputs/blob) and is sent only to a local model; a private one is hashed in the
 * browser and never uploaded.
 */
export const QuestImageInputSchema = z
  .object({ scope: z.enum(["shared", "private"]), kind: z.literal("image"), label: InputLabel, mediaType: z.enum(IMAGE_MEDIA_TYPES), sha256: Sha256, bytes: z.number().int().positive().max(MAX_IMAGE_BYTES) })
  .strict();
export const QuestInputSchema = z.union([
  z.object({ scope: z.literal("shared"), kind: z.literal("text").default("text"), label: InputLabel, content: z.string().trim().min(1).max(10_000) }).strict(),
  z.object({ scope: z.literal("private"), kind: z.literal("text").default("text"), label: InputLabel, sha256: Sha256 }).strict(),
  QuestImageInputSchema,
]);
export type QuestInput = z.infer<typeof QuestInputSchema>;

/** A declared output schema, checked against the subset; anything outside it is refused with the path that broke it. */
const OutputSchemaField = z
  .unknown()
  .optional()
  .transform((v, ctx): OutputSchema | null => {
    if (v === undefined || v === null) return null;
    try {
      return parseOutputSchema(v);
    } catch (err) {
      if (!(err instanceof OutputSchemaError)) throw err;
      ctx.addIssue({ code: "custom", message: err.message });
      return z.NEVER;
    }
  });

export const CreateTaskSchema = z
  .object({
    goalId: z.string().nullable().default(null),
    parentId: z.string().nullable().default(null),
    assigneeId: z.string().nullable().default(null),
    title: z.string().trim().min(1).max(300),
    spec: z.string().trim().max(10_000).default(""),
    priority: z.enum(PRIORITIES).default("normal"),
    tokenCap: z.number().int().positive().nullable().default(null),
    acceptanceCriteria: z.string().trim().max(4000).default(""),
    reviewMode: z.enum(REVIEW_MODES).default("auto"),
    /** Narrows the hero's allowlist for this quest, never widens it. Null: no extra limit. */
    allowedTools: z.array(z.string().min(1).max(100)).max(50).nullable().default(null),
    inputs: z
      .array(QuestInputSchema)
      .max(20)
      .refine((a) => a.filter((i) => i.kind === "image").length <= MAX_IMAGE_INPUTS, `at most ${MAX_IMAGE_INPUTS} image inputs per quest`)
      .default([]),
    /**
     * M3b: the JSON the hero must return, in a small JSON Schema subset (see output-schema.ts). The host checks the reply
     * against it and writes `outputPath` itself, through workspace.write's gates. Both or neither.
     */
    outputSchema: OutputSchemaField,
    outputPath: z.string().trim().min(1).max(255).regex(/\.json$/, "outputPath must end in .json").nullable().default(null),
    /**
     * M3c: how many fields a form quest's output should list (form schema only). Fewer flags the quest "possibly
     * incomplete" for the owner; the host never guesses the missing ones.
     */
    expectedFields: z.number().int().min(1).max(500).nullable().default(null),
    /**
     * M3e: read a form quest's one shared PNG image in this many overlapping horizontal strips, one extraction call each,
     * merged by the host. Form schema only; null or 1 reads the whole image in one call.
     */
    extractionTiles: z.number().int().min(1).max(4).nullable().default(null),
  })
  .strict();
export type CreateTask = z.infer<typeof CreateTaskSchema>;
/** A quest the owner creates: a human reviews it unless they say otherwise. Org-plan tasks stay on `auto`. */
export const CreateQuestSchema = CreateTaskSchema.extend({ reviewMode: z.enum(REVIEW_MODES).default("human") });
export const UpdateTaskSchema = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    priority: z.enum(PRIORITIES).optional(),
    assigneeId: z.string().nullable().optional(),
    tokenCap: z.number().int().positive().nullable().optional(),
  })
  .strict();

// ------------------------------------------------------------------ org proposals (PLAN §7)

export const MAX_HEADCOUNT = 8;

export const ProposedEmployeeSchema = z
  .object({
    /** Stable key inside the proposal (used for reporting lines, task assignment and pinned edits). */
    key: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    name: z.string().trim().min(1).max(60),
    role: z.string().trim().min(1).max(120),
    title: z.string().trim().max(120),
    reportsTo: z.string().nullable(),
    persona: PersonaSchema,
    tier: z.enum(MODEL_TIERS),
    sprite: SpriteSchema,
  })
  .strict();
export type ProposedEmployee = z.infer<typeof ProposedEmployeeSchema>;

export const ProposedTaskSchema = z
  .object({
    assignee: z.string(),
    title: z.string().trim().min(1).max(300),
    spec: z.string().trim().max(4000),
    priority: z.enum(PRIORITIES),
    estimatedTokens: z.number().int().nonnegative(),
  })
  .strict();

export const OrgProposalSchema = z
  .object({
    coordinator: z.string(),
    employees: z.array(ProposedEmployeeSchema).min(1).max(MAX_HEADCOUNT),
    firstTasks: z.array(ProposedTaskSchema).min(3).max(7),
    usageEstimate: z.object({ totalTokens: z.number().int().nonnegative(), note: z.string().max(500) }).strict(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const keys = new Set(p.employees.map((e) => e.key));
    if (keys.size !== p.employees.length) ctx.addIssue({ code: "custom", message: "employee keys must be unique" });
    if (!keys.has(p.coordinator)) ctx.addIssue({ code: "custom", message: `coordinator "${p.coordinator}" is not an employee` });
    for (const e of p.employees) {
      if (e.reportsTo !== null && !keys.has(e.reportsTo)) ctx.addIssue({ code: "custom", message: `${e.key} reports to unknown "${e.reportsTo}"` });
    }
    const coord = p.employees.find((e) => e.key === p.coordinator);
    if (coord && coord.reportsTo !== null) ctx.addIssue({ code: "custom", message: "coordinator must report to the owner (reportsTo null)" });
    for (const t of p.firstTasks) {
      if (!keys.has(t.assignee)) ctx.addIssue({ code: "custom", message: `task "${t.title}" assigned to unknown "${t.assignee}"` });
    }
  });
export type OrgProposal = z.infer<typeof OrgProposalSchema>;

const PinnedEditFields = {
  name: z.string().trim().min(1).max(60).optional(),
  title: z.string().trim().max(120).optional(),
  persona: PersonaSchema.partial().optional(),
};
/** What PATCH on an org plan may set. */
export const OwnerPinnedEditsSchema = z.record(z.string(), z.object(PinnedEditFields).strict());

/**
 * Owner edits that survive re-proposal, keyed by employee key. Stored pins also carry a catalog persona the owner
 * chose: only the server writes those (from the catalog), and they stay out of OrgProposalSchema so a proposal,
 * which may one day come from a model, can never set a system prompt or a tool.
 */
export const PinnedEditsSchema = z.record(
  z.string(),
  z
    .object({
      ...PinnedEditFields,
      role: z.string().trim().min(1).max(120).optional(),
      tier: z.enum(MODEL_TIERS).optional(),
      catalog: z.object({ personaPrompt: z.string().max(MAX_PERSONA_PROMPT_CHARS), personaSource: PersonaSourceSchema, toolAllowlist: z.array(z.string().max(100)).max(50) }).strict().optional(),
    })
    .strict(),
);
export type PinnedEdits = z.infer<typeof PinnedEditsSchema>;

export const OrgPlanPayloadSchema = z.object({ goalId: z.string(), proposal: OrgProposalSchema, pinned: PinnedEditsSchema }).strict();
export type OrgPlanPayload = z.infer<typeof OrgPlanPayloadSchema>;

export const ExternalActionRequestSchema = z
  .object({
    employeeId: z.string().min(1),
    action: z.enum(EXTERNAL_ACTIONS),
    target: z.string().trim().max(500).default(""),
    args: z.record(z.string(), z.unknown()).default({}),
    reason: z.string().trim().max(1000).default(""),
  })
  .strict();
export type ExternalActionRequest = z.infer<typeof ExternalActionRequestSchema>;

export const ForceMockLimitSchema = z.object({ window: z.enum(LIMIT_WINDOWS), usedPct: z.number().min(0).max(100) }).strict();

/** Apply pinned owner edits on top of a (re-)proposal. Pins for employees no longer proposed are kept but unused. */
export function applyPinnedEdits(proposal: OrgProposal, pinned: PinnedEdits): OrgProposal {
  return {
    ...proposal,
    employees: proposal.employees.map((e) => {
      const pin = pinned[e.key];
      if (!pin) return e;
      return {
        ...e,
        name: pin.name ?? e.name,
        title: pin.title ?? e.title,
        role: pin.role ?? e.role,
        tier: pin.tier ?? e.tier,
        persona: { ...e.persona, ...pin.persona },
      };
    }),
  };
}
