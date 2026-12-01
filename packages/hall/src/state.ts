// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Status → visual mapping (pure; unit-tested). The isometric hall only renders what this returns,
// and status changes only come from real events. Clips are resolved against the clip names that are
// actually in the character GLB; a wanted clip that is missing falls back to `idle`, and the ring and
// badge still carry the status.
import type { EmployeeStatus } from "@covenant-hq/core";
import { MINI_CHARACTER_CLIPS } from "./clips.js";

export type Badge = "alert" | "check" | null;
export type Bubble = "dots" | "task" | null;

export interface Visual {
  status: EmployeeStatus;
  /** Clip to play, resolved against the available clips. null = no clip at all (static pose). */
  clip: string | null;
  /** Clips the design asked for, in preference order. */
  wanted: readonly string[];
  /** True when none of `wanted` exists and `clip` is the idle fallback. */
  fallback: boolean;
  ring: string;
  /** Amber "needs you" pulse. */
  ringPulse: boolean;
  /** Head badge: "!" (links to the owner inbox) or a check mark. */
  badge: Badge;
  /** Speech bubble: "…" or the current task title. */
  bubble: Bubble;
  /** Show the blocked reason as a tooltip. */
  reasonTooltip: boolean;
  /** The "!" badge opens the Owner Inbox. */
  linksToInbox: boolean;
  /** Text shown for accessibility (always rendered, also under reduced motion). */
  text: string;
}

interface Spec {
  wanted: readonly string[];
  ring: string;
  ringPulse: boolean;
  badge: Badge;
  bubble: Bubble;
  reasonTooltip: boolean;
  linksToInbox: boolean;
  text: string;
}

export const RING = { grey: "#9aa0a6", blue: "#4dabf7", green: "#51cf66", amber: "#fcc419", red: "#fa5252", done: "#20c997" } as const;

/** The design (M1.1): idle grey · thinking blue + "…" · working green + task bubble · waiting amber pulse + "!" · blocked red + reason · done check. */
export const STATUS_SPECS: Readonly<Record<EmployeeStatus, Spec>> = {
  idle: { wanted: ["idle"], ring: RING.grey, ringPulse: false, badge: null, bubble: null, reasonTooltip: false, linksToInbox: false, text: "idle" },
  thinking: { wanted: ["idle"], ring: RING.blue, ringPulse: false, badge: null, bubble: "dots", reasonTooltip: false, linksToInbox: false, text: "thinking" },
  // working at the lectern: the pack's closest real clip is the one-hand "interact"
  working: { wanted: ["interact-right", "interact-left"], ring: RING.green, ringPulse: false, badge: null, bubble: "task", reasonTooltip: false, linksToInbox: false, text: "working" },
  // the pack has no wave clip → idle fallback; amber pulse + "!" carry the status
  waiting_for_owner: { wanted: ["wave"], ring: RING.amber, ringPulse: true, badge: "alert", bubble: null, reasonTooltip: false, linksToInbox: true, text: "waiting for owner" },
  blocked: { wanted: ["sit"], ring: RING.red, ringPulse: false, badge: null, bubble: null, reasonTooltip: true, linksToInbox: false, text: "blocked" },
  done: { wanted: ["idle"], ring: RING.done, ringPulse: false, badge: "check", bubble: null, reasonTooltip: false, linksToInbox: false, text: "done" },
};

/** First wanted clip that exists, else `idle`, else null. */
export function resolveClip(wanted: readonly string[], available: readonly string[]): { clip: string | null; fallback: boolean } {
  const have = new Set(available);
  const hit = wanted.find((c) => have.has(c));
  if (hit) return { clip: hit, fallback: false };
  return { clip: have.has("idle") ? "idle" : null, fallback: true };
}

export function visualFor(status: EmployeeStatus, available: readonly string[] = MINI_CHARACTER_CLIPS): Visual {
  const spec = STATUS_SPECS[status] ?? STATUS_SPECS.idle;
  const s = (STATUS_SPECS[status] ? status : "idle") as EmployeeStatus;
  return { status: s, ...spec, ...resolveClip(spec.wanted, available) };
}

export interface Motion {
  /** Clip to show; null = no clip available (static bind pose). */
  clip: string | null;
  /** Hold the clip's first frame instead of playing it. */
  paused: boolean;
  ringPulse: boolean;
  /** Whether the scene needs a frame ticker (otherwise it renders on store updates only). */
  animated: boolean;
}

/** prefers-reduced-motion: clips hold their first frame, no pulse, no ticker. Status stays visible as text, ring and badge. */
export function motionFor(v: Visual, reducedMotion: boolean): Motion {
  if (reducedMotion) return { clip: v.clip, paused: true, ringPulse: false, animated: false };
  return { clip: v.clip, paused: false, ringPulse: v.ringPulse, animated: v.clip !== null || v.ringPulse };
}
