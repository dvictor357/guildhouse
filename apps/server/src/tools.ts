// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Tool runner. The registry below is the whole tool surface: it lives in host code, so persona text, prompts, packs
// and memory can never add or widen a tool. Every call, from any source, passes the same gate:
//   exists → on the employee's allowlist → inside the quest's scope → args match the schema → host policy says allow.
// `requires_approval` creates an approval and never runs. Anything else is denied, logged and told to the model.
import { authorize, policyForTool, sha256Hex, canonicalJson, EXTERNAL_ACTION_CATEGORY, ApprovalError, type Broker, type ToolCategory } from "@covenant-hq/approvals";
import { ExternalActionRequestSchema, type ExternalActionRequest } from "@covenant-hq/core";
import type { CompanyRepo, Store } from "@covenant-hq/db";
import { DEFAULT_BOUNDS } from "@covenant-hq/router";
import { renderItemForPrompt, scoreFor } from "@covenant-hq/score";
import { z } from "zod";
import { indexArtifact } from "./evidence.js";
import { SandboxError, writeWorkspaceFile, WORKSPACE_MAX_FILE_BYTES } from "./sandbox.js";

export const MAX_TOOL_CALLS_PER_TURN = 8;
export const MAX_TOOL_CALLS_PER_TASK = 24;
/** Follow-up turns after the first answer. */
export const MAX_TOOL_ROUNDS = 3;
const MAX_EXTERNAL_ARGS_CHARS = 16_000;

interface ToolContext {
  store: Store;
  repo: CompanyRepo;
  dataDir: string;
  turn: ToolTurn;
}

interface Tool<A = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  category: ToolCategory | ((args: A) => ToolCategory);
  /** Runs only when the host policy says `allow`. */
  handler?: (ctx: ToolContext, args: A) => string;
  /** Used only when the host policy says `requires_approval`: what to ask the owner. */
  proposal?: (args: A) => Omit<ExternalActionRequest, "employeeId">;
}

const define = <A>(t: Tool<A>): Tool => t as unknown as Tool;

const ExternalRequestArgs = ExternalActionRequestSchema.omit({ employeeId: true }).refine((a) => JSON.stringify(a.args).length <= MAX_EXTERNAL_ARGS_CHARS, { message: `args are over ${MAX_EXTERNAL_ARGS_CHARS} characters` });

export const TOOLS: ReadonlyMap<string, Tool> = new Map(
  [
    define({
      name: "memory.search",
      description: 'memory.search {"query":"…"}: search this company\'s approved decisions and verified claims (read-only).',
      schema: z.object({ query: z.string().trim().min(1).max(500) }).strict(),
      category: "READ_LOCAL_PROJECT",
      handler: ({ store, repo }, { query }) => {
        const items = scoreFor(store, repo.companyId).topK(query, DEFAULT_BOUNDS.maxItems);
        return items.length ? items.map((i) => renderItemForPrompt(i, DEFAULT_BOUNDS.itemChars)).join("\n") : "no matching records";
      },
    }),
    define({
      name: "workspace.write",
      description: 'workspace.write {"path":"notes/plan.md","content":"…"}: write a file in this company\'s workspace (relative path).',
      schema: z.object({ path: z.string().max(1000), content: z.string().max(WORKSPACE_MAX_FILE_BYTES * 2) }).strict(),
      category: "WRITE_WORKSPACE",
      handler: ({ repo, dataDir, turn }, { path, content }) => {
        const w = writeWorkspaceFile(dataDir, repo.companyId, path, content);
        indexArtifact(dataDir, repo, { taskId: turn.taskId, runId: turn.runId, employeeId: turn.employeeId, root: "workspace", path: w.path }, content);
        return `wrote ${w.bytes} bytes to ${w.path}`;
      },
    }),
    define({
      name: "external.request",
      description: 'external.request {"action":"post_social","target":"…","args":{"message":"…"},"reason":"…"}: ask the owner to approve an external action (post_social, contact_client, publish_ads, spend_budget). It does not run until they do.',
      schema: ExternalRequestArgs,
      category: (a) => EXTERNAL_ACTION_CATEGORY[a.action],
      proposal: (a) => a,
    }),
  ].map((t) => [t.name, t]),
);

/** What a hero may use on a quest. A quest can only take tools away, so its list never adds to the allowlist. */
export const questTools = (allowlist: readonly string[], scope: readonly string[] | null): string[] => (scope ? allowlist.filter((t) => scope.includes(t)) : [...allowlist]);

/** Lines for the prompt: only tools that exist and that this employee has. */
export const toolLines = (allowlist: readonly string[]): string[] => [...TOOLS.values()].filter((t) => allowlist.includes(t.name)).map((t) => t.description);

export interface RawToolCall {
  tool: unknown;
  args?: unknown;
  /**
   * `block`: a fenced block in the answer, so the model gets a reply. `proposal`: adapter-structured, no reply.
   * `host`: the host writing a quest's checked structured output (M3b). The model made no call; no reply.
   */
  source: "block" | "proposal" | "host";
}

export interface ToolResult {
  tool: string;
  ok: boolean;
  text: string;
  source: RawToolCall["source"];
  approvalId?: string;
}

export interface ToolTurn {
  runId: string;
  taskId: string;
  employeeId: string;
  /** Calls already made in this task run: a repeat is dropped, which also ends a model stuck on one call. */
  seen: Set<string>;
}

// Closing fence must start a line: JSON strings escape newlines, so ``` inside `content` cannot end the block.
const FENCE = /^```covenant-tool[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm;

/** Extract tool calls from model output. A malformed block still counts as an attempt, so it is denied out loud. */
export function parseToolCalls(output: string): RawToolCall[] {
  const calls: RawToolCall[] = [];
  for (const m of output.matchAll(FENCE)) {
    let json: unknown;
    try {
      json = JSON.parse(m[1] ?? "");
    } catch {
      calls.push({ tool: null, source: "block" });
      continue;
    }
    for (const item of Array.isArray(json) ? json : [json]) {
      const o = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
      calls.push({ tool: o.tool ?? null, args: o.args ?? {}, source: "block" });
    }
  }
  return calls;
}

/** On a host write's events: who wrote, and from what. Never mistakable for a call the model made. */
const hostNote = (source: RawToolCall["source"]) => (source === "host" ? { source: "host", writtenBy: "host", from: "model_output", note: "written by the host from the model's structured output, not by a model tool call" } : {});

const label = (tool: unknown): string => (typeof tool === "string" ? tool.replace(/[^\x20-\x7e]/g, "?").slice(0, 64) : "(malformed)");

export class ToolRunner {
  constructor(private readonly deps: { store: Store; dataDir: string; broker: Broker }) {}

  /** Run one turn's calls. Over a cap, the whole turn is refused: running the first N would still obey a flood. */
  run(repo: CompanyRepo, turn: ToolTurn, raw: readonly RawToolCall[]): ToolResult[] {
    const calls = raw.filter((c) => {
      const key = canonicalJson({ tool: c.tool, args: c.args });
      if (turn.seen.has(key)) return false;
      turn.seen.add(key);
      return true;
    });
    if (calls.length === 0) return [];
    const source = calls.some((c) => c.source === "block") ? "block" : calls.some((c) => c.source === "host") ? "host" : "proposal";
    const used = repo.countToolCalls(turn.taskId);
    if (calls.length > MAX_TOOL_CALLS_PER_TURN) return [this.deny(repo, turn, "(turn)", null, null, "TURN_CAP", `${calls.length} tool calls in one turn; the limit is ${MAX_TOOL_CALLS_PER_TURN}, so none ran`, source)];
    if (used + calls.length > MAX_TOOL_CALLS_PER_TASK) return [this.deny(repo, turn, "(turn)", null, null, "TASK_CAP", `this task reached its limit of ${MAX_TOOL_CALLS_PER_TASK} tool calls, so none ran`, source)];
    return calls.map((c) => this.one(repo, turn, c));
  }

  private one(repo: CompanyRepo, turn: ToolTurn, call: RawToolCall): ToolResult {
    const name = label(call.tool);
    const argsHash = sha256Hex(canonicalJson(call.args ?? null));
    const no = (code: string, text: string, category: string | null = null) => this.deny(repo, turn, name, category, argsHash, code, text, call.source);

    const tool = typeof call.tool === "string" ? TOOLS.get(call.tool) : undefined;
    if (!tool) return no("UNKNOWN_TOOL", `unknown tool ${name}`);
    // Read fresh: an allowlist the owner just narrowed applies to the very next call.
    const employee = repo.getEmployee(turn.employeeId);
    if (!employee?.toolAllowlist.includes(tool.name)) return no("NOT_ALLOWED", `${tool.name} is not one of your tools`);
    if (!questTools(employee.toolAllowlist, repo.getTask(turn.taskId)?.allowedTools ?? null).includes(tool.name)) return no("QUEST_SCOPE", `${tool.name} is outside this quest's tools`);
    const parsed = tool.schema.safeParse(call.args);
    if (!parsed.success) return no("INVALID_ARGS", `invalid arguments for ${tool.name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ").slice(0, 200)}`);

    const category = typeof tool.category === "function" ? tool.category(parsed.data) : tool.category;
    const decision = authorize(category, policyForTool(tool.name, category));
    const ok = (outcome: "ok" | "approval", text: string, approvalId?: string): ToolResult => {
      repo.recordToolCall({ ...this.base(turn), tool: tool.name, category, outcome, code: null, argsHash, approvalId: approvalId ?? null });
      repo.event("tool.called", "task", turn.taskId, { tool: tool.name, category, outcome, runId: turn.runId, employeeId: turn.employeeId, ...(approvalId ? { approvalId } : {}), ...hostNote(call.source) });
      return { tool: tool.name, ok: true, text, source: call.source, ...(approvalId ? { approvalId } : {}) };
    };

    if (decision.outcome === "requires_approval") {
      if (!tool.proposal) return no("POLICY_DENY", `${tool.name} is denied by host policy`, category);
      try {
        const approval = this.deps.broker.requestExternalAction(repo, { ...tool.proposal(parsed.data), employeeId: turn.employeeId }, { type: "agent", id: turn.employeeId });
        return ok("approval", "approval requested from the owner; nothing has run", approval.id);
      } catch (err) {
        if (err instanceof ApprovalError) return no(err.code, "the approval request was refused", category);
        throw err;
      }
    }
    if (decision.outcome !== "allow" || !tool.handler) return no("POLICY_DENY", `${tool.name} is denied by host policy`, category);
    try {
      return ok("ok", tool.handler({ store: this.deps.store, repo, dataDir: this.deps.dataDir, turn }, parsed.data));
    } catch (err) {
      if (err instanceof SandboxError) return no("SANDBOX", err.message, category);
      throw err;
    }
  }

  private base(turn: ToolTurn) {
    return { taskId: turn.taskId, runId: turn.runId, employeeId: turn.employeeId };
  }

  private deny(repo: CompanyRepo, turn: ToolTurn, tool: string, category: string | null, argsHash: string | null, code: string, text: string, source: RawToolCall["source"]): ToolResult {
    repo.recordToolCall({ ...this.base(turn), tool, category, outcome: "denied", code, argsHash });
    repo.event("tool.denied", "task", turn.taskId, { tool, category, code, runId: turn.runId, employeeId: turn.employeeId, ...hostNote(source) });
    return { tool, ok: false, text: `denied: ${text}`, source };
  }
}
