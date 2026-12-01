// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// The prompts `pnpm live:probe-effort` sends, with their checkable answers. Shared with the fake Responses API.

export const EFFORT_PROBE_TASKS = {
  /** Needs real work: a CRT system plus a digit condition that rules out the first solutions (808, 1809, ...). */
  reasoning: {
    prompt: "Find the smallest positive integer n such that n leaves remainder 3 when divided by 7, remainder 5 when divided by 11, remainder 2 when divided by 13, and the sum of the decimal digits of n is divisible by 5. Give a one-line justification, then end with a line of the form ANSWER: <n>.",
    expected: "4812",
  },
  /** Trivial on purpose: proves the effort is accepted, says nothing about its effect. */
  ack: { prompt: "Reply with exactly: OK", expected: "OK" },
} as const;
export type EffortProbeTask = keyof typeof EFFORT_PROBE_TASKS;

/** Did the model give the task's expected answer? Takes the last ANSWER line, so working shown earlier cannot match. */
export function probeAnswerCorrect(task: EffortProbeTask, output: string): boolean {
  if (task === "ack") return output.trim().replace(/[.!]$/, "") === EFFORT_PROBE_TASKS.ack.expected;
  const last = [...output.matchAll(/ANSWER:\s*\**\s*([\d,]+)/gi)].at(-1)?.[1];
  return last?.replace(/,/g, "") === EFFORT_PROBE_TASKS.reasoning.expected;
}
