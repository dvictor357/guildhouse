// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Optional: POST the approved action to the URL the owner set in COVENANT_HQ_WEBHOOK_URL. One attempt, never retried,
// so it cannot double-send; the receiver can also dedupe on the Idempotency-Key header (the approval id).
// The URL may carry a secret (many webhook URLs do), so only its host and SHA-256 fingerprint are ever stored.
import { sha256Hex } from "../policy.js";
import type { ExecutionRequest, ExecutionResult, Executor } from "./types.js";

const TIMEOUT_MS = 10_000;

export function webhookExecutor(url: URL, doFetch: () => typeof fetch): Executor {
  const host = url.host;
  return {
    name: "webhook",
    destination: { host, fingerprint: sha256Hex(url.href) },
    async execute({ approvalId, canonical }: ExecutionRequest): Promise<ExecutionResult> {
      let status: number;
      try {
        const res = await doFetch()(url.href, {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": approvalId },
          body: canonical,
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = res.status;
      } catch (err) {
        const why = err instanceof Error && err.name === "TimeoutError" ? "timed out, so it may or may not have arrived" : "could not be delivered";
        throw new Error(`webhook to ${host} ${why}; not retried`, { cause: err });
      }
      if (status < 200 || status >= 300) throw new Error(`webhook to ${host} answered HTTP ${status}; not retried`);
      return { summary: `delivered to ${host} (HTTP ${status})`, detail: { host, status } };
    },
  };
}
