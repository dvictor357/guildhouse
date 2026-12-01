// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { openDb } from "./client.js";
import { Store, type Clock } from "./store.js";

/** Manually advanced clock for deterministic tests. */
export class FakeClock implements Clock {
  constructor(public t = Date.parse("2026-11-03T02:00:00.000Z")) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export function memoryStore(clock: Clock = new FakeClock()): Store {
  return new Store(openDb(":memory:"), clock);
}
