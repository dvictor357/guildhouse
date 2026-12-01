// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Deny by default. The host policy marks owner-gated external categories as `requires_approval`.
import { createHash } from "node:crypto";
import type { ExternalAction } from "@covenant-hq/core";

export const TOOL_CATEGORIES = [
  "READ_LOCAL_PROJECT",
  "WRITE_WORKSPACE",
  "RUN_COMMAND",
  "NETWORK_READ",
  "NETWORK_WRITE",
  "GIT_PUSH",
  "EXTERNAL_MESSAGE",
  "DEPLOY",
  "PAYMENT",
  "SECRETS_READ",
  "DELETE",
] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number];
export type PolicyRule = "allow" | "deny" | "requires_approval";
export type HostPolicy = Readonly<Record<ToolCategory, PolicyRule>>;

/**
 * Host policy. Lives in host code, never in persona config or prompts. Everything is denied except the
 * owner-gated external categories, which may only become approval requests. No raw shell (RUN_COMMAND
 * denied). READ_LOCAL_PROJECT and WRITE_WORKSPACE stay denied as categories: see `policyForTool`.
 */
export const HOST_POLICY: HostPolicy = Object.freeze({
  READ_LOCAL_PROJECT: "deny",
  WRITE_WORKSPACE: "deny",
  RUN_COMMAND: "deny",
  NETWORK_READ: "deny",
  NETWORK_WRITE: "requires_approval",
  GIT_PUSH: "deny",
  EXTERNAL_MESSAGE: "requires_approval",
  DEPLOY: "requires_approval",
  PAYMENT: "requires_approval",
  SECRETS_READ: "deny",
  DELETE: "deny",
});

export const EXTERNAL_ACTION_CATEGORY: Readonly<Record<ExternalAction, ToolCategory>> = Object.freeze({
  publish_ads: "DEPLOY",
  spend_budget: "PAYMENT",
  post_social: "NETWORK_WRITE",
  contact_client: "EXTERNAL_MESSAGE",
});

export type AuthorizationResult =
  | { outcome: "allow" }
  | { outcome: "requires_approval"; reason: string }
  | { outcome: "deny"; code: "POLICY_DENY" | "UNKNOWN_CATEGORY"; reason: string };

/** Deterministic permission broker. Deny unless the host policy explicitly says otherwise. */
export function authorize(category: string, policy: HostPolicy = HOST_POLICY): AuthorizationResult {
  if (!(TOOL_CATEGORIES as readonly string[]).includes(category)) {
    return { outcome: "deny", code: "UNKNOWN_CATEGORY", reason: `Unknown tool category "${category}" denied by default` };
  }
  const rule = policy[category as ToolCategory] ?? "deny";
  if (rule === "allow") return { outcome: "allow" };
  if (rule === "requires_approval") return { outcome: "requires_approval", reason: `${category} requires owner approval` };
  return { outcome: "deny", code: "POLICY_DENY", reason: `${category} is denied by host policy` };
}

/**
 * The only tools that get an `allow`, each for exactly one category. A category is allowed for the tool named here
 * and for nothing else, so a future tool in WRITE_WORKSPACE is denied until it is added on purpose.
 */
const SANDBOXED_TOOLS: Readonly<Record<string, ToolCategory>> = Object.freeze({
  "memory.search": "READ_LOCAL_PROJECT",
  "workspace.write": "WRITE_WORKSPACE",
});

/** The policy one tool runs under: HOST_POLICY, plus its own sandboxed category if it has one. */
export function policyForTool(tool: string, category: string): HostPolicy {
  if (!Object.hasOwn(SANDBOXED_TOOLS, tool) || SANDBOXED_TOOLS[tool] !== category) return HOST_POLICY;
  return Object.freeze({ ...HOST_POLICY, [category]: "allow" as const });
}

/** Egress allowlist (PLAN §15): default deny. Empty in M0/M1 — no outbound hosts at all. */
export const EGRESS_ALLOWLIST: readonly string[] = Object.freeze([]);
export function isEgressAllowed(host: string, allowlist: readonly string[] = EGRESS_ALLOWLIST): boolean {
  return allowlist.includes(host.toLowerCase());
}

/** Where an executor delivers. The fingerprint stands for a URL that may carry a secret, so the URL is never stored. */
export interface BoundDestination {
  host: string;
  fingerprint: string;
}

/** The exact action an approval is bound to. Any change to any field invalidates the approval. */
export interface BoundAction {
  companyId: string;
  employeeId: string;
  action: string;
  category: string;
  target: string;
  args: unknown;
  /** Which executor runs this once approved; absent when there is none. Bound, so approval cannot be redirected. */
  executor?: string;
  /** Set for an executor that sends somewhere; it must still deliver there when the action runs. */
  destination?: BoundDestination;
}

/** Deterministic JSON: object keys sorted recursively, so equal actions hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function canonicalAction(a: BoundAction): string {
  return canonicalJson({ v: 1, companyId: a.companyId, employeeId: a.employeeId, action: a.action, category: a.category, target: a.target, args: a.args, executor: a.executor, destination: a.destination });
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export const actionHash = (a: BoundAction): string => sha256Hex(canonicalAction(a));
