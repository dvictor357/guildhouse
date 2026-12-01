// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { isLumenGoal, LUMEN_PROPOSAL, OrgProposalSchema, type OrgProposal } from "@covenant-hq/core";
import { fnv1a } from "./mock.js";

export interface ArchitectInput {
  companyName: string;
  mission: string;
  goalTitle: string;
  successCriteria: string;
  seed?: number;
}

const PALETTE = ["#3b5bdb", "#e8590c", "#2f9e44", "#ae3ec9", "#f59f00", "#1098ad", "#c92a2a", "#5c940d"];
const SKIN = ["#e0b48a", "#c68a5e", "#b07a52", "#d9a273", "#a8714a", "#e3b98f"];

/**
 * Mock architect (strong tier in M2). Returns exactly the PLAN §7 Lumen Ads proposal for the
 * Kopi Senja goal, and a small deterministic generic org for anything else. Output is untrusted
 * and always validated with the OrgProposal schema by the caller as well.
 */
export function mockArchitect(input: ArchitectInput): OrgProposal {
  if (isLumenGoal(input.goalTitle)) return structuredClone(LUMEN_PROPOSAL);
  const h = fnv1a(`${input.seed ?? 1}|${input.companyName}|${input.goalTitle}`);
  const color = (i: number) => PALETTE[(h + i) % PALETTE.length]!;
  const skin = (i: number) => SKIN[(h + i * 3) % SKIN.length]!;
  const goal = input.goalTitle.slice(0, 120);
  return OrgProposalSchema.parse({
    coordinator: "lead",
    employees: [
      { key: "lead", name: "Lead", role: "Coordinator", title: "Coordinator", reportsTo: null, persona: { voice: "Clear, brief", values: "Measurable progress", dont: "Never approves on the owner's behalf" }, tier: "strong", sprite: { shirt: color(0), hair: "#2b1d14", skin: skin(0) } },
      { key: "maker", name: "Maker", role: "Producer", title: "Producer", reportsTo: "lead", persona: { voice: "Practical", values: "Shipping small increments", dont: "No external actions without approval" }, tier: "light", sprite: { shirt: color(1), hair: "#1a1a1a", skin: skin(1) } },
      { key: "analyst", name: "Analyst", role: "Analyst", title: "Analyst", reportsTo: "lead", persona: { voice: "Precise", values: "Honest metrics", dont: "Flags uncertainty" }, tier: "light", sprite: { shirt: color(2), hair: "#3d2817", skin: skin(2) } },
    ],
    firstTasks: [
      { assignee: "lead", title: `Plan: ${goal}`, spec: `Break "${goal}" into measurable steps.`, priority: "high", estimatedTokens: 3000 },
      { assignee: "maker", title: "First deliverable draft", spec: `Draft the first deliverable for "${goal}".`, priority: "normal", estimatedTokens: 2500 },
      { assignee: "analyst", title: "Define success metrics", spec: `Define metrics for: ${input.successCriteria || goal}.`, priority: "normal", estimatedTokens: 1500 },
    ],
    usageEstimate: { totalTokens: 7000, note: "Mock estimate; labeled estimated." },
  });
}
