// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { CovenantEvent } from "./api.js";

export type RunProgressByHero = ReadonlyMap<string, { eventId: number; label: string | null }>;

/** Keep one event cursor per hero so capped history and late backfill cannot retire or resurrect a live label. */
export function updateRunProgress(current: RunProgressByHero, events: readonly CovenantEvent[]): RunProgressByHero {
  let next: Map<string, { eventId: number; label: string | null }> | undefined;
  for (const e of events) {
    let employeeId: unknown;
    let label: string | null = null;
    switch (e.type) {
      case "run.progress":
        if (typeof e.data.label !== "string" || !e.data.label) continue;
        employeeId = e.data.employeeId;
        label = e.data.label;
        break;
      case "run.started":
        employeeId = e.data.employeeId;
        break;
      case "employee.status":
        if (e.data.status === "thinking" || e.data.status === "working") continue;
        employeeId = e.entityId;
        break;
      default:
        continue;
    }
    if (typeof employeeId !== "string" || ((next ?? current).get(employeeId)?.eventId ?? 0) >= e.id) continue;
    (next ??= new Map(current)).set(employeeId, { eventId: e.id, label });
  }
  return next ?? current;
}
