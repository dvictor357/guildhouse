// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Executors run an action the owner approved. Only broker.ts may import this folder (a test enforces it), and the
// broker only calls one after a receipt was verified and consumed.
import type { BoundAction, BoundDestination } from "../policy.js";

export interface ExecutionRequest {
  approvalId: string;
  action: BoundAction;
  /** The exact approved JSON. */
  canonical: string;
}

export interface ExecutionResult {
  summary: string;
  detail: Record<string, unknown>;
  /** Set when the owner has something left to do: the broker puts it in the inbox. */
  ownerTodo?: { title: string; path: string };
}

export interface Executor {
  readonly name: string;
  /** Where this executor delivers now, for one that sends anywhere. Compared with the approved one before it runs. */
  readonly destination?: BoundDestination;
  /** Called at most once per approval. Throw a message safe to store and show: never a secret or a full URL. */
  execute(req: ExecutionRequest): Promise<ExecutionResult>;
}
