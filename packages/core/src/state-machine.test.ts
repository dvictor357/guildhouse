import { describe, expect, it } from "vitest";
import { assertTransition, canTransition, IllegalTransitionError, TASK_STATES, TASK_TRANSITIONS, TERMINAL_TASK_STATES } from "./index.js";

describe("task state machine", () => {
  it("allows the happy path queued → claimed → running → review → done", () => {
    const path = ["queued", "claimed", "running", "review", "done"] as const;
    for (let i = 0; i < path.length - 1; i++) expect(canTransition(path[i]!, path[i + 1]!)).toBe(true);
  });

  it("re-queues from running (transient retry / limit) but never from terminal states", () => {
    expect(canTransition("running", "queued")).toBe(true);
    for (const t of TERMINAL_TASK_STATES) {
      for (const to of TASK_STATES) expect(canTransition(t, to)).toBe(false);
    }
  });

  it("cannot skip claim or jump queued → done", () => {
    expect(canTransition("queued", "running")).toBe(false);
    expect(canTransition("queued", "done")).toBe(false);
    expect(() => assertTransition("queued", "done")).toThrow(IllegalTransitionError);
  });

  it("every target state is a known state", () => {
    for (const [from, tos] of Object.entries(TASK_TRANSITIONS)) {
      expect(TASK_STATES).toContain(from);
      for (const to of tos) expect(TASK_STATES).toContain(to);
    }
  });

  it("blocked tasks can only be unblocked to queued or cancelled", () => {
    expect([...TASK_TRANSITIONS.blocked].sort()).toEqual(["cancelled", "queued"]);
  });
});
