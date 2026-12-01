// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { CreateCompany, OrgProposal } from "../schemas.js";

/** PLAN §7 example fixture. Lumen Ads and Kopi Senja are fictional. */
export const LUMEN_COMPANY: CreateCompany = {
  slug: "lumen-ads",
  name: "Lumen Ads",
  mission: "Performance ad agency for local SMB clients.",
  limitPolicy: { windowShare: 0.7, dailyTokenCap: null, weeklyTokenCap: null, perTaskTokenCap: 20_000 },
};

export const LUMEN_GOAL = {
  title: "Kopi Senja 4-week Meta + Google campaign, 200 leads at ≤ IDR 25k CPL, weekly reports",
  successCriteria: "200 qualified leads within 4 weeks; cost per lead ≤ IDR 25,000; a report every week.",
  dueAt: null,
} as const;

/** Normalized form used by the mock architect to recognize the Lumen goal. */
export const isLumenGoal = (title: string): boolean => /kopi senja/i.test(title) && /meta/i.test(title) && /google/i.test(title);

export const LUMEN_PROPOSAL: OrgProposal = {
  coordinator: "atlas",
  employees: [
    {
      key: "atlas",
      name: "Atlas",
      role: "Strategist / Coordinator",
      title: "Strategy Lead",
      reportsTo: null,
      persona: { voice: "Calm, structured", values: "Clarity and measurable goals", dont: "Never approves on the owner's behalf" },
      tier: "strong",
      sprite: { shirt: "#3b5bdb", hair: "#2b1d14", skin: "#e0b48a" },
    },
    {
      key: "nia",
      name: "Lyra",
      role: "Copywriter",
      title: "Copywriter",
      reportsTo: "atlas",
      persona: { voice: "Warm, punchy, bilingual ID/EN", values: "Brand voice", dont: "No exaggerated claims" },
      tier: "light",
      sprite: { shirt: "#e8590c", hair: "#1a1a1a", skin: "#c68a5e" },
    },
    {
      key: "bayu",
      name: "Orion",
      role: "Creative brief writer",
      title: "Creative Brief Writer",
      reportsTo: "atlas",
      persona: { voice: "Visual, specific", values: "Consistency", dont: "Doesn't design final assets, writes briefs" },
      tier: "light",
      sprite: { shirt: "#2f9e44", hair: "#3d2817", skin: "#b07a52" },
    },
    {
      key: "sari",
      name: "Astra",
      role: "Media buyer / Analyst",
      title: "Media Buyer",
      reportsTo: "atlas",
      persona: { voice: "Numbers-first, skeptical", values: "Efficient spend", dont: "Never spends without approval" },
      tier: "light",
      sprite: { shirt: "#ae3ec9", hair: "#121212", skin: "#d9a273" },
    },
    {
      key: "rio",
      name: "Cygnus",
      role: "Community / Social manager",
      title: "Community Manager",
      reportsTo: "atlas",
      persona: { voice: "Friendly, fast", values: "Responsiveness", dont: "Never posts/replies publicly without approval" },
      tier: "light",
      sprite: { shirt: "#f59f00", hair: "#4a2f1b", skin: "#a8714a" },
    },
    {
      key: "dewi",
      name: "Vega",
      role: "Reporting analyst",
      title: "Reporting Analyst",
      reportsTo: "atlas",
      persona: { voice: "Precise, concise", values: "Honest metrics", dont: "Flags uncertainty" },
      tier: "light",
      sprite: { shirt: "#1098ad", hair: "#22160e", skin: "#e3b98f" },
    },
  ],
  firstTasks: [
    {
      assignee: "atlas",
      title: "Write campaign brief + KPI tree and split into tasks",
      spec: "Campaign brief for Kopi Senja (4 weeks, Meta + Google), KPI tree from 200 leads at ≤ IDR 25k CPL down to channel metrics, then split into tasks per employee.",
      priority: "high",
      estimatedTokens: 6_000,
    },
    {
      assignee: "nia",
      title: "10 headline + 5 primary-text variants per channel",
      spec: "Bilingual ID/EN ad copy for Meta and Google: 10 headlines and 5 primary-text variants per channel. No exaggerated claims.",
      priority: "normal",
      estimatedTokens: 4_000,
    },
    {
      assignee: "bayu",
      title: "3 creative briefs (static, carousel, reel) with sizes/specs",
      spec: "Write three creative briefs (static, carousel, reel) with sizes and specs per placement. Briefs only, no final assets.",
      priority: "normal",
      estimatedTokens: 3_500,
    },
    {
      assignee: "sari",
      title: "Audience + budget split proposal, bid strategy, draft campaign structure",
      spec: "Propose audiences, budget split across Meta and Google, bid strategy, and a draft campaign structure. Proposal only; spending requires owner approval.",
      priority: "normal",
      estimatedTokens: 4_000,
    },
    {
      assignee: "rio",
      title: "2-week organic content calendar + reply templates",
      spec: "Two-week organic content calendar for Kopi Senja socials and reply templates. Nothing is posted without owner approval.",
      priority: "normal",
      estimatedTokens: 3_000,
    },
    {
      assignee: "dewi",
      title: "Weekly report template, KPI definitions, mock report from sample data",
      spec: "Weekly report template, KPI definitions, and a mock report from sample data. Flag uncertainty explicitly.",
      priority: "normal",
      estimatedTokens: 3_500,
    },
    {
      assignee: "atlas",
      title: "Daily summary",
      spec: "Daily summary of progress, blockers, and what needs the owner.",
      priority: "low",
      estimatedTokens: 1_500,
    },
  ],
  usageEstimate: { totalTokens: 25_500, note: "Mock estimate for the first tasks; labeled estimated." },
};
