// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { describe, expect, it } from "vitest";
import type { CovenantEvent } from "./api.js";
import { updateRunProgress } from "./runProgress.js";

const event = (id: number, type: CovenantEvent["type"], data: CovenantEvent["data"], entityId: string | null = null, companyId = "guild"): CovenantEvent => ({ id, type, data, companyId, entity: type.startsWith("employee.") ? "employee" : "run", entityId, ts: "2026-01-01T00:00:00Z" });
const reading = event(2, "run.progress", { employeeId: "ines", label: "Reading strip 1/2…" });

describe("active hero progress", () => {
  it("survives unrelated guild activity and does not regress on late backfill", () => {
    const noise = Array.from({ length: 450 }, (_, i) => event(i + 3, "run.progress", { employeeId: "other", label: "Sending prompt to model…" }, null, "other-guild"));
    const live = updateRunProgress(new Map(), [reading, ...noise]);
    const history = [event(1, "run.started", { employeeId: "ines" }), reading];
    const restored = updateRunProgress(live, history);
    expect(restored.get("ines")?.label).toBe("Reading strip 1/2…");
    expect(restored.get("other")?.label).toBe("Sending prompt to model…");
  });

  it.each(["idle", "waiting_for_owner", "blocked", "done"])("clears on %s and does not resurrect from history", (status) => {
    const cleared = updateRunProgress(new Map(), [reading, event(3, "employee.status", { status }, "ines")]);
    expect(updateRunProgress(cleared, [reading]).get("ines")?.label).toBeNull();
  });

  it("clears at a new run and keeps the new label through thinking and working", () => {
    const newRun = updateRunProgress(new Map(), [reading, event(3, "run.started", { employeeId: "ines" })]);
    expect(newRun.get("ines")?.label).toBeNull();
    const resumed = updateRunProgress(newRun, [
      event(4, "run.progress", { employeeId: "ines", label: "Sending prompt to model…" }),
      event(5, "employee.status", { status: "thinking" }, "ines"),
      event(6, "employee.status", { status: "working" }, "ines"),
    ]);
    expect(resumed.get("ines")?.label).toBe("Sending prompt to model…");
  });
});
