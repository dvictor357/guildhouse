// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { MockAdapter } from "@covenant-hq/adapters";
import { AddClaimSchema, AddSourceSchema, isFormSchema, MemorySearchSchema, ProposeDecisionSchema } from "@covenant-hq/core";
import { ScoreError, scoreFor } from "@covenant-hq/score";
import { ApprovalError } from "@covenant-hq/approvals";
import {
  CreateCompanySchema,
  CreateEmployeeSchema,
  CreateGoalSchema,
  CreateQuestSchema,
  ExternalActionRequestSchema,
  ForceMockLimitSchema,
  IllegalTransitionError,
  MAX_IMAGE_BYTES,
  OwnerPinnedEditsSchema,
  UpdateCompanySchema,
  UpdateEmployeeSchema,
  UpdateGoalSchema,
  UpdateTaskSchema,
  type CovenantEvent,
} from "@covenant-hq/core";
import { NotFoundError, summarizeApproval, type Approval, type CompanyRepo, type Store } from "@covenant-hq/db";
import { rollup, startOfLocalDay, startOfLocalWeek } from "@covenant-hq/meter";
import { DEFAULT_LIMITS, PackError } from "@covenant-hq/personas";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { CatalogService, packView, personaView } from "./catalog.js";
import { artifactStatus, readEvidence } from "./evidence.js";
import { ImageInputError, readImage, storeImage } from "./inputs.js";
import { decideQuestReview } from "./quests.js";
import { safeSegments, SandboxError } from "./sandbox.js";
import { stripRefusal } from "./png-strips.js";
import { FORM_TOKEN_CAP } from "./structured.js";
import { TOOLS } from "./tools.js";
import { approveOrgPlan, decideBlockedTask, decideBlockedTaskById, editOrgPlan, proposeOrg, rejectOrgPlan } from "./org.js";
import type { Orchestrator } from "./orchestrator.js";
import { localGuard, type LocalGuardOptions } from "./security.js";
import { ensureWorkspace } from "./workspace.js";

/** Output levers for one live session; unset = COVENANT_HQ_EFFORT / COVENANT_HQ_ANSWER_BUDGET. */
export interface OutputModes {
  effort?: "tier" | "off";
  answerBudget?: "on" | "off";
}

export interface LiveControl {
  allowed: boolean;
  transport?: string;
  isActive(): boolean;
  status(): Promise<Record<string, unknown>>;
  setEnabled(enabled: boolean, modes?: OutputModes): Promise<Record<string, unknown>>;
  /** Owner resumes dispatch after a usage-limit pause. */
  resume?(): void;
  /** Sign in with ChatGPT (chatgpt-direct). Tokens never leave the server. */
  chatgpt?: {
    status(): Promise<unknown>;
    begin(redirectUri: string): Promise<string>;
    finish(params: URLSearchParams): Promise<{ planEnabled: boolean; account: { email: string | null; name: string | null } | null }>;
    acknowledgeNotice(): Promise<unknown>;
    logout(): Promise<unknown>;
  };
}

export interface AppDeps {
  live?: LiveControl;
  store: Store;
  orchestrator: Orchestrator;
  dataDir: string;
  /** Local UI token + allowed Host values (PLAN §15). */
  security: LocalGuardOptions;
  /** Port of this server: the SIWC loopback callback is http://127.0.0.1:<port>/auth/callback. */
  callbackPort?: number;
  /** Fetch for GitHub pack downloads; tests inject a fake. */
  catalogFetch?: typeof fetch;
}

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
function authPage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)} · Guildhouse</title><style>body{font:15px system-ui;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:32rem;padding:2rem;border:1px solid #334155;border-radius:.75rem}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p>You can close this tab and return to Guildhouse.</p></main></body></html>`;
}

const OWNER = { type: "human" as const, id: "owner" };

class HttpError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let json: unknown;
  try {
    const text = await c.req.text();
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
  const r = schema.safeParse(json);
  if (!r.success) throw new HttpError(400, "Invalid request body", r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return r.data;
}

/**
 * Request body caps, checked before anything is parsed. The largest JSON body the schemas accept is a quest: a 10,000
 * character spec plus 20 shared inputs of 10,000 characters, about 210,000 characters, or at most ~630 KB of UTF-8 (3
 * bytes per character). 1 MiB covers that with room for JSON escaping. A memory source may hold 1,000,000 bytes of text,
 * and escaping can double that, so its route gets 3 MiB. Raw-bytes routes (zip, image) set their own limit.
 */
export const JSON_BODY_LIMIT = 1024 * 1024;
export const SOURCE_BODY_LIMIT = 3 * 1024 * 1024;
const RAW_BODY_ROUTE = /\/(?:catalog\/preview\/zip|inputs\/blob)$/;
const tooLarge = (max: number) => (c: Context) => c.json({ error: `Request body is over the ${max}-byte limit` }, 413);
const jsonLimit = bodyLimit({ maxSize: JSON_BODY_LIMIT, onError: tooLarge(JSON_BODY_LIMIT) });
const sourceLimit = bodyLimit({ maxSize: SOURCE_BODY_LIMIT, onError: tooLarge(SOURCE_BODY_LIMIT) });

/** What will actually run: read from the hash-bound JSON, never from the display payload. */
const boundActionOf = (a: Approval): unknown => (a.canonicalAction ? JSON.parse(a.canonicalAction) : null);

export function createApp({ store, orchestrator, dataDir, security, live, callbackPort = 4317, catalogFetch }: AppDeps): Hono {
  const app = new Hono();
  const catalog = new CatalogService({ store, dataDir, ...(catalogFetch ? { fetch: catalogFetch } : {}) });
  const wake = () => void orchestrator.tick();
  const broker = orchestrator.broker;
  const repoOf = (c: Context): CompanyRepo => store.forCompany(c.req.param("cid")!);
  const nowMs = () => store.clock.now();

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, details: err.details }, err.status);
    if (err instanceof PackError) return c.json({ error: err.message }, err.status);
    if (err instanceof ImageInputError) return c.json({ error: err.message }, 415);
    if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
    if (err instanceof IllegalTransitionError) return c.json({ error: err.message }, 409);
    if (err instanceof ApprovalError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "HUMAN_REQUIRED" || err.code === "POLICY_DENY" ? 403 : err.code === "INVALID" ? 400 : 409;
      return c.json({ error: err.message, code: err.code }, status);
    }
    if (err instanceof ScoreError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "HUMAN_REQUIRED" ? 403 : err.code === "QUOTE_NOT_FOUND" || err.code === "INVALID_REFERENCE" ? 422 : 409;
      return c.json({ error: err.message, code: err.code }, status);
    }
    if (err instanceof z.ZodError) return c.json({ error: "Invalid data", details: err.issues }, 400);
    if (/UNIQUE constraint failed: companies.slug/.test(String(err))) return c.json({ error: "A company with this slug already exists" }, 409);
    if ((err as { status?: number }).status === 409) return c.json({ error: (err as Error).message }, 409);
    if ((err as { status?: number }).status === 403) return c.json({ error: (err as Error).message }, 403);
    if ((err as { name?: string }).name === "ChatgptAuthError") return c.json({ error: (err as Error).message, kind: (err as { kind?: string }).kind }, (err as { status?: number }).status === 400 ? 400 : 502);
    if (/Cannot switch adapters/.test(String(err))) return c.json({ error: (err as Error).message }, 409);
    console.error("[covenant-hq] unhandled error:", err);
    return c.json({ error: "Internal error" }, 500);
  });

  // SIWC loopback callback: a browser navigation from OpenAI's consent page (no UI token possible). The Host
  // check still applies; the one-time `state` (bound to PKCE + nonce) is what authenticates the callback.
  const allowedHosts = new Set(security.allowedHosts.map((h) => h.toLowerCase()));
  app.get("/auth/callback", async (c) => {
    c.header("cache-control", "no-store");
    c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    if (!allowedHosts.has(host)) return c.html(authPage("ChatGPT sign-in failed", `Host "${host}" is not allowed.`), 403);
    if (!live?.chatgpt) return c.html(authPage("ChatGPT sign-in failed", "Sign in with ChatGPT is not available on this server."), 404);
    try {
      const s = await live.chatgpt.finish(new URL(c.req.url).searchParams);
      const who = s.account?.email ?? s.account?.name ?? "your ChatGPT account";
      return c.html(authPage("ChatGPT connected", s.planEnabled ? `Signed in as ${who}. Live runs can now use your ChatGPT plan.` : `Signed in as ${who}, but ChatGPT plan usage was not allowed, so live runs cannot use it. Sign in again and allow plan usage.`));
    } catch (err) {
      const status = (err as { status?: number }).status;
      return c.html(authPage("ChatGPT sign-in failed", (err as Error).message), status === 400 ? 400 : 502);
    }
  });

  const api = new Hono();
  api.use("*", localGuard(security));
  api.use("*", (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD" || RAW_BODY_ROUTE.test(c.req.path)) return next();
    return (c.req.path.endsWith("/memory/sources") ? sourceLimit : jsonLimit)(c, next);
  });

  api.get("/health", (c) => c.json({ ok: true, adapter: orchestrator.adapter.id, live: live?.isActive() ?? orchestrator.adapter.id !== "mock" }));

  // ---- live mode (PLAN §12): only when the server started with GUILDHOUSE_ALLOW_LIVE=1 and Codex is signed in
  api.get("/live", async (c) => c.json(live ? await live.status() : { allowed: false, active: false, adapter: orchestrator.adapter.id, account: null, reason: "Server started without GUILDHOUSE_ALLOW_LIVE=1" }));
  api.post("/live", async (c) => {
    const { enabled } = await body(c, z.object({ enabled: z.boolean() }).strict());
    if (!live?.allowed) throw new HttpError(403, "Live mode is disabled: restart the server with GUILDHOUSE_ALLOW_LIVE=1");
    return c.json(await live.setEnabled(enabled));
  });
  api.post("/live/resume", (c) => {
    if (!live?.resume) throw new HttpError(404, "No live control");
    live.resume();
    return c.json({ resumed: true });
  });
  // ---- Sign in with ChatGPT (chatgpt-direct transport). Mutations need the UI token (localGuard).
  const chatgpt = () => {
    if (!live?.chatgpt) throw new HttpError(404, "Sign in with ChatGPT is not available on this server");
    return live.chatgpt;
  };
  api.get("/chatgpt", async (c) => c.json(await chatgpt().status()));
  api.post("/chatgpt/login", async (c) => c.json({ url: await chatgpt().begin(`http://127.0.0.1:${callbackPort}/auth/callback`) }));
  api.post("/chatgpt/notice", async (c) => c.json(await chatgpt().acknowledgeNotice()));
  api.post("/chatgpt/logout", async (c) => c.json(await chatgpt().logout()));
  // Same-origin bootstrap: the UI reads the token here (Host/Origin already checked; no CORS headers).
  api.get("/session", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ token: security.token });
  });

  // ---- companies
  api.get("/companies", (c) => c.json(store.listCompanies()));
  api.post("/companies", async (c) => {
    const input = await body(c, CreateCompanySchema);
    const company = store.createCompany(input);
    ensureWorkspace(dataDir, company.slug);
    return c.json(company, 201);
  });
  api.get("/companies/:cid", (c) => c.json(repoOf(c).company()));
  api.patch("/companies/:cid", async (c) => {
    const patch = await body(c, UpdateCompanySchema);
    return c.json(store.updateCompany(repoOf(c).companyId, patch));
  });
  api.delete("/companies/:cid", (c) => c.json(store.updateCompany(repoOf(c).companyId, { status: "archived" })));

  // ---- goals
  api.get("/companies/:cid/goals", (c) => c.json(repoOf(c).listGoals()));
  api.post("/companies/:cid/goals", async (c) => c.json(repoOf(c).createGoal(await body(c, CreateGoalSchema)), 201));
  api.get("/companies/:cid/goals/:id", (c) => {
    const g = repoOf(c).getGoal(c.req.param("id"));
    if (!g) throw new NotFoundError("goal", c.req.param("id"));
    return c.json(g);
  });
  api.patch("/companies/:cid/goals/:id", async (c) => c.json(repoOf(c).updateGoal(c.req.param("id"), await body(c, UpdateGoalSchema))));
  api.delete("/companies/:cid/goals/:id", (c) => c.json(repoOf(c).updateGoal(c.req.param("id"), { status: "dropped" })));

  // ---- employees
  api.get("/companies/:cid/employees", (c) => c.json(repoOf(c).listEmployees()));
  api.post("/companies/:cid/employees", async (c) => c.json(repoOf(c).createEmployee(await body(c, CreateEmployeeSchema)), 201));
  api.get("/companies/:cid/employees/:id", (c) => {
    const e = repoOf(c).getEmployee(c.req.param("id"));
    if (!e) throw new NotFoundError("employee", c.req.param("id"));
    return c.json(e);
  });
  api.patch("/companies/:cid/employees/:id", async (c) => c.json(repoOf(c).updateEmployee(c.req.param("id"), await body(c, UpdateEmployeeSchema))));
  api.get("/companies/:cid/employees/:id/summary", (c) => {
    const repo = repoOf(c);
    const e = repo.getEmployee(c.req.param("id"));
    if (!e) throw new NotFoundError("employee", c.req.param("id"));
    const tasks = repo.listTasks({ assigneeId: e.id });
    const current = tasks.find((t) => t.state === "running" || t.state === "claimed") ?? tasks.find((t) => t.state === "queued" || t.state === "blocked") ?? null;
    const runs = repo.listRuns({ employeeId: e.id, limit: 10 });
    const lastOutput = runs.find((r) => r.outcome === "success")?.output ?? null;
    const day = new Date(startOfLocalDay(nowMs())).toISOString();
    const week = new Date(startOfLocalWeek(nowMs())).toISOString();
    const today = repo.usageSum({ employeeId: e.id, sinceIso: day });
    const weekSum = repo.usageSum({ employeeId: e.id, sinceIso: week });
    const companyWeek = repo.usageSum({ sinceIso: week }).total;
    return c.json({
      employee: e,
      currentTask: current,
      lastOutput,
      tokens: { today: today.total, week: weekSum.total, todayDetail: today, weekDetail: weekSum },
      windowShare: { company: repo.company().limitPolicy.windowShare, employeeOfCompanyPct: companyWeek > 0 ? Math.round((weekSum.total / companyWeek) * 1000) / 10 : 0, planned: e.usageShare },
      recentRuns: runs.slice(0, 5),
      summaries: scoreFor(store, repo.companyId).listSummaries(e.id).slice(0, 5),
    });
  });

  // ---- tasks
  api.get("/companies/:cid/tasks", (c) => {
    const state = c.req.query("state");
    return c.json(repoOf(c).listTasks(state ? { state: state as never } : {}));
  });
  api.post("/companies/:cid/tasks", async (c) => {
    const input = await body(c, CreateQuestSchema);
    const unknown = input.allowedTools?.filter((t) => !TOOLS.has(t)) ?? [];
    if (unknown.length) throw new HttpError(400, `Unknown tools: ${unknown.join(", ")}`);
    // M3b: a declared output needs both halves, a workspace path, and workspace.write in scope: the host writes through it.
    if (!input.outputSchema !== !input.outputPath) throw new HttpError(400, "outputSchema and outputPath go together: declare both, or neither");
    if (input.outputPath) {
      try {
        safeSegments(input.outputPath);
      } catch (err) {
        if (err instanceof SandboxError) throw new HttpError(400, `outputPath is refused: ${err.message}`);
        throw err;
      }
      if (input.allowedTools && !input.allowedTools.includes("workspace.write")) throw new HttpError(400, "outputSchema needs workspace.write in allowedTools: the host writes the output file through it");
    }
    // M3c: a field count only means something for the form shape, whose output is a list of fields.
    if (input.expectedFields !== null && !(input.outputSchema && isFormSchema(input.outputSchema))) throw new HttpError(400, 'expectedFields needs the form outputSchema {"fields":[{"label":string,"value":string,"empty":boolean}]}');
    // M3e: strips are cut from one PNG, for a form.
    const tiled = (input.extractionTiles ?? 1) > 1;
    const images = input.inputs.filter((i) => i.kind === "image");
    if (tiled && !(input.outputSchema && isFormSchema(input.outputSchema))) throw new HttpError(400, 'extractionTiles needs the form outputSchema {"fields":[{"label":string,"value":string,"empty":boolean}]}');
    if (tiled && (images.length !== 1 || images[0]!.scope !== "shared" || images[0]!.mediaType !== "image/png")) throw new HttpError(400, `extractionTiles needs exactly one shared image input, a PNG (this quest has ${images.length} image input(s)${images.length === 1 ? `: ${images[0]!.scope}, ${images[0]!.mediaType}` : ""})`);
    const repo = repoOf(c);
    // A shared image must already be in this guild's store, as exactly what the quest says it is.
    for (const i of input.inputs) {
      if (i.kind !== "image" || i.scope !== "shared") continue;
      const got = readImage(dataDir, repo.companyId, i.sha256);
      if (!got || got.data.byteLength !== i.bytes || got.mediaType !== i.mediaType) throw new HttpError(400, `Shared image "${i.label}" (sha256 ${i.sha256.slice(0, 12)}…) is not uploaded to this guild as ${i.mediaType}, ${i.bytes} bytes. Upload it to /inputs/blob first.`);
      const refused = tiled ? stripRefusal(got.data) : null;
      if (refused) throw new HttpError(400, `extractionTiles cannot cut "${i.label}" into strips: it is ${refused}`);
    }
    // M4: a form read from an image gets the form cap when the owner sets none (or the company's cap, if higher).
    const form = input.outputSchema && isFormSchema(input.outputSchema) && images.some((i) => i.scope === "shared");
    const tokenCap = input.tokenCap ?? (form ? Math.max(FORM_TOKEN_CAP, repo.company().limitPolicy.perTaskTokenCap) : input.tokenCap);
    const { task, created } = repo.createTask({ ...input, tokenCap });
    wake();
    return c.json({ ...task, created }, created ? 201 : 200);
  });
  api.get("/companies/:cid/tasks/:id", (c) => {
    const repo = repoOf(c);
    const t = repo.getTask(c.req.param("id"));
    if (!t) throw new NotFoundError("task", c.req.param("id"));
    return c.json({ ...t, runs: repo.listRuns({ taskId: t.id }), usage: repo.usageSum({ taskId: t.id }), artifacts: repo.listArtifacts(t.id).map((a) => artifactStatus(dataDir, repo, a)), reviews: repo.listReviews(t.id), inputs: repo.listInputs(t.id), pendingApprovals: repo.pendingApprovalsForTask(t.id).map((a) => a.id) });
  });
  // ---- image inputs (M2). Raw bytes in, a reference out; the bytes never appear in JSON.
  api.post(
    "/companies/:cid/inputs/blob",
    bodyLimit({ maxSize: MAX_IMAGE_BYTES, onError: (c) => c.json({ error: `Image refused: over the ${MAX_IMAGE_BYTES}-byte limit` }, 413) }),
    async (c) => {
      const repo = repoOf(c);
      repo.company(); // 404 for an unknown guild, before anything is written
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const { image, created } = storeImage(dataDir, repo.companyId, bytes, c.req.header("content-type"));
      return c.json({ ...image, created }, created ? 201 : 200);
    },
  );
  // For the owner's eyes: the stored bytes, re-checked, sent only as the type they really are.
  api.get("/companies/:cid/inputs/blob/:sha256", (c) => {
    const repo = repoOf(c);
    repo.company();
    const got = readImage(dataDir, repo.companyId, c.req.param("sha256"));
    if (!got) throw new HttpError(404, "Image not found in this guild, or it no longer matches its hash");
    return new Response(new Uint8Array(got.data), {
      headers: {
        "content-type": got.mediaType,
        "content-length": String(got.data.byteLength),
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "private, no-store",
      },
    });
  });

  // What the review judges: the preserved bytes, not whatever the live file holds now.
  api.get("/companies/:cid/tasks/:id/artifacts/:artifactId", (c) => {
    const repo = repoOf(c);
    const t = repo.getTask(c.req.param("id"));
    if (!t) throw new NotFoundError("task", c.req.param("id"));
    const a = repo.listArtifacts(t.id).find((x) => x.id === c.req.param("artifactId"));
    if (!a) throw new NotFoundError("artifact", c.req.param("artifactId"));
    return c.json({ ...artifactStatus(dataDir, repo, a), content: readEvidence(dataDir, repo.companyId, a.sha256) });
  });
  api.patch("/companies/:cid/tasks/:id", async (c) => c.json(repoOf(c).updateTask(c.req.param("id"), await body(c, UpdateTaskSchema))));
  api.delete("/companies/:cid/tasks/:id", (c) => {
    const repo = repoOf(c);
    const t = repo.getTask(c.req.param("id"));
    if (!t) throw new NotFoundError("task", c.req.param("id"));
    const r = orchestrator.cancelTask(repo, t.id);
    if (!r) throw new HttpError(409, `Task is ${t.state}; cannot cancel`);
    return c.json(r);
  });

  // Owner decision on a blocked task (inbox): unblock with a note, or cancel.
  api.post("/companies/:cid/tasks/:id/decision", async (c) => {
    const { action, note } = await body(c, z.object({ action: z.enum(["unblock", "cancel"]), note: z.string().trim().max(1000).optional() }).strict());
    const r = decideBlockedTaskById(repoOf(c), c.req.param("id"), action, note || null, OWNER);
    wake();
    return c.json(r);
  });

  // ---- org proposals (M1)
  api.post("/companies/:cid/org-proposals", async (c) => {
    const { goalId } = await body(c, z.object({ goalId: z.string().min(1) }).strict());
    return c.json(proposeOrg(repoOf(c), goalId), 201);
  });

  // ---- approvals / inbox
  api.get("/inbox", (c) => {
    const companies = new Map(store.listCompanies().map((co) => [co.id, co]));
    return c.json(store.inbox().map((a) => ({ ...a, summary: summarizeApproval(a), boundAction: boundActionOf(a), companyName: companies.get(a.companyId)?.name ?? "?", companySlug: companies.get(a.companyId)?.slug ?? "?" })));
  });
  api.get("/actions/recent", (c) => {
    const companies = new Map(store.listCompanies().map((co) => [co.id, co]));
    return c.json(store.recentActions(10).map((r) => ({ ...r, boundAction: boundActionOf(r.approval), companyName: companies.get(r.approval.companyId)?.name ?? "?" })));
  });
  api.get("/tools", (c) => c.json([...TOOLS.values()].map((t) => ({ name: t.name, description: t.description }))));
  api.get("/companies/:cid/approvals", (c) => c.json(repoOf(c).listApprovals()));
  api.patch("/companies/:cid/approvals/:id", async (c) => {
    const { pinned } = await body(c, z.object({ pinned: OwnerPinnedEditsSchema }).strict());
    return c.json(editOrgPlan(repoOf(c), c.req.param("id"), pinned));
  });
  const decideRoute = (verdict: "approve" | "reject") => async (c: Context) => {
    const { note } = await body(c, z.object({ note: z.string().max(1000).optional() }).strict());
    const repo = repoOf(c);
    const id = c.req.param("id")!;
    const a = repo.getApproval(id);
    if (!a) throw new NotFoundError("approval", id);
    let result;
    if (a.kind === "org_plan") result = verdict === "approve" ? approveOrgPlan(repo, id, OWNER, wake).approval : rejectOrgPlan(repo, id, note ?? null, OWNER);
    else if (a.kind === "decision" && a.payload.type === "task_blocked") result = decideBlockedTask(repo, id, verdict, note ?? null, OWNER);
    else if (a.kind === "decision" && a.payload.type === "quest_review") result = decideQuestReview(repo, dataDir, id, verdict, note ?? null, OWNER, scoreFor(store, repo.companyId));
    else if (a.kind === "decision" && a.payload.type === "score_decision") {
      scoreFor(store, repo.companyId).decideDecision(String(a.payload.decisionId), verdict, note ?? null, OWNER);
      result = repo.getApproval(id);
    }
    else result = await broker.decide(repo, id, verdict, note ?? null, OWNER);
    wake();
    return c.json(result);
  };
  api.post("/companies/:cid/approvals/:id/approve", decideRoute("approve"));
  api.post("/companies/:cid/approvals/:id/reject", decideRoute("reject"));

  // ---- external actions: calling one only creates an approval; only the broker runs it, after the owner approves
  api.post("/companies/:cid/external-actions", async (c) => {
    const req = await body(c, ExternalActionRequestSchema);
    return c.json(broker.requestExternalAction(repoOf(c), req, { type: "agent", id: req.employeeId }), 202);
  });

  // ---- Score memory (company-scoped). Owner writes; decisions still go through the inbox.
  api.get("/companies/:cid/memory", (c) => {
    const score = scoreFor(store, repoOf(c).companyId);
    return c.json({ decisions: score.describe(score.listDecisions().map((d) => ({ kind: "decision" as const, id: d.id }))), claims: score.listClaims(), sources: score.listSources(), supersessions: score.supersessions() });
  });
  api.get("/companies/:cid/memory/search", (c) => {
    const { q } = MemorySearchSchema.parse({ q: c.req.query("q") ?? "" });
    return c.json({ question: q, decisions: scoreFor(store, repoOf(c).companyId).why(q) });
  });
  api.get("/companies/:cid/memory/sources/:id", (c) => {
    const src = scoreFor(store, repoOf(c).companyId).getSource(c.req.param("id"));
    if (!src) throw new NotFoundError("source", c.req.param("id"));
    return c.json(src);
  });
  api.post("/companies/:cid/memory/sources", async (c) => {
    const r = scoreFor(store, repoOf(c).companyId).addSource(await body(c, AddSourceSchema), OWNER);
    return c.json(r.source, r.created ? 201 : 200);
  });
  api.post("/companies/:cid/memory/claims", async (c) => c.json(scoreFor(store, repoOf(c).companyId).addClaim(await body(c, AddClaimSchema), OWNER), 201));
  api.post("/companies/:cid/memory/decisions", async (c) => c.json(scoreFor(store, repoOf(c).companyId).proposeDecision(await body(c, ProposeDecisionSchema), OWNER), 201));

  // ---- persona catalog (global; every mutation needs the UI token, like the rest of /api)
  api.get("/catalog/packs", (c) => c.json(store.listCatalogPacks().map(packView)));
  api.get("/catalog/personas", (c) => c.json(store.listCatalogPersonas({ q: c.req.query("q") }).map(personaView)));
  api.post("/catalog/preview", async (c) => {
    const req = await body(
      c,
      z.discriminatedUnion("source", [
        z.object({ source: z.literal("folder"), path: z.string().min(1).max(1000) }).strict(),
        z.object({ source: z.literal("github"), url: z.string().min(1).max(500), ref: z.string().max(200).optional() }).strict(),
      ]),
    );
    return c.json(req.source === "folder" ? catalog.previewFolder(req.path) : await catalog.previewGithub(req.url, req.ref));
  });
  api.post("/catalog/preview/zip", bodyLimit({ maxSize: DEFAULT_LIMITS.maxArchiveBytes, onError: () => { throw new PackError(`Archive refused: over the ${DEFAULT_LIMITS.maxArchiveBytes}-byte limit.`, 413); } }), async (c) => c.json(catalog.previewZip(Buffer.from(await c.req.arrayBuffer()), c.req.query("name") ?? "uploaded-pack")));
  api.post("/catalog/import", async (c) => {
    const req = await body(c, z.object({ previewId: z.string().min(1).max(60), personas: z.array(z.string().max(100)).max(500), acceptTools: z.record(z.string(), z.array(z.string().max(100)).max(50)).optional(), allowUnlicensed: z.boolean().optional() }).strict());
    return c.json(packView(catalog.import(req)), 201);
  });
  api.delete("/catalog/packs/:id", (c) => c.json(catalog.remove(c.req.param("id"))));
  const PersonaChoice = z.object({ personaId: z.string().min(1).max(60) }).strict();
  api.post("/companies/:cid/employees/:id/persona", async (c) => {
    const { personaId } = await body(c, PersonaChoice);
    return c.json(catalog.applyToEmployee(repoOf(c), c.req.param("id")!, personaId));
  });
  api.post("/companies/:cid/approvals/:id/persona", async (c) => {
    const { personaId, employeeKey } = await body(c, PersonaChoice.extend({ employeeKey: z.string().min(1).max(32) }).strict());
    return c.json(catalog.pinToOrgPlan(repoOf(c), c.req.param("id")!, employeeKey, personaId, OWNER));
  });

  // ---- meter / limits / portfolio
  api.get("/companies/:cid/meter", (c) => c.json(rollup(repoOf(c), nowMs())));
  api.get("/usage", (c) => {
    const snapshots = store.latestLimitSnapshots(orchestrator.adapter.id);
    return c.json({
      adapter: orchestrator.adapter.id,
      billing: orchestrator.adapter.billing,
      usageReported: orchestrator.adapter.capabilities().supportsUsageReporting,
      snapshots,
      usageUrl: "https://chatgpt.com/settings/usage",
      overheadTokens: orchestrator.overheadFor(),
      usageLimitPause: orchestrator.usageLimitPause,
      tierModels: (orchestrator.adapter as { tierModels?: unknown }).tierModels ?? null,
      outputPlan: orchestrator.outputPlan,
      effortSupported: orchestrator.adapter.capabilities().reasoningEffort ?? false,
      companies: store.listCompanies().map((co) => {
        const repo = store.forCompany(co.id);
        const r = rollup(repo, nowMs());
        return { companyId: co.id, name: co.name, windowShare: co.limitPolicy.windowShare, guard: orchestrator.guardFor(co), today: r.today, week: r.week, savings: repo.savingsSum() };
      }),
    });
  });
  api.get("/portfolio", (c) => {
    const inbox = store.inbox();
    return c.json(
      store.listCompanies().map((co) => {
        const repo = store.forCompany(co.id);
        const tasks = repo.listTasks();
        const counted = tasks.filter((t) => t.state !== "cancelled");
        const done = counted.filter((t) => t.state === "done").length;
        return {
          id: co.id,
          slug: co.slug,
          name: co.name,
          status: co.status,
          goalPct: counted.length ? Math.round((done / counted.length) * 100) : 0,
          windowShare: co.limitPolicy.windowShare,
          inboxCount: inbox.filter((a) => a.companyId === co.id).length,
          employees: repo.listEmployees().map((e) => ({ id: e.id, name: e.name, status: e.status, sprite: e.sprite })),
          guard: orchestrator.guardFor(co).level,
        };
      }),
    );
  });

  // ---- events (append-only log) + SSE
  api.get("/events", (c) => {
    const after = c.req.query("after");
    return c.json(store.listEvents({ companyId: c.req.query("companyId") ?? null, afterId: after ? Number(after) : undefined, limit: Number(c.req.query("limit") ?? 200) }));
  });
  api.get("/events/stream", (c) => {
    const companyId = c.req.query("companyId") ?? null;
    const lastId = Number(c.req.header("Last-Event-ID") ?? c.req.query("after") ?? NaN);
    return streamSSE(c, async (stream) => {
      const queue: CovenantEvent[] = [];
      let wakeUp: (() => void) | null = null;
      const unsub = store.subscribe((e) => {
        if (companyId && e.companyId !== companyId && e.companyId !== null) return;
        queue.push(e);
        wakeUp?.();
      });
      if (Number.isFinite(lastId)) queue.push(...store.listEvents({ companyId, afterId: lastId, limit: 1000 }));
      stream.onAbort(() => {
        unsub();
        wakeUp?.();
      });
      await stream.writeSSE({ event: "ready", data: JSON.stringify({ companyId }) });
      while (!stream.aborted) {
        while (queue.length) {
          const e = queue.shift()!;
          await stream.writeSSE({ id: String(e.id), event: "covenant", data: JSON.stringify(e) });
        }
        await new Promise<void>((resolve) => {
          wakeUp = resolve;
          setTimeout(resolve, 15_000);
        });
        wakeUp = null;
        if (!queue.length && !stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
      unsub();
    });
  });

  // ---- dev-only mock controls (only when the mock adapter is wired)
  api.post("/dev/mock/limits", async (c) => {
    const adapter = orchestrator.adapter;
    if (!(adapter instanceof MockAdapter)) throw new HttpError(403, "Mock controls are only available with the mock adapter");
    const { window, usedPct } = await body(c, ForceMockLimitSchema);
    const snaps = adapter.forceUsedPct(window, usedPct);
    orchestrator.recordLimits(snaps, "estimated");
    await orchestrator.tick();
    return c.json(snaps);
  });

  app.route("/api", api);
  return app;
}
