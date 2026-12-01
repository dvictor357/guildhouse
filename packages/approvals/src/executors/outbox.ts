// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// "Execution" that never leaves the machine: the approved message becomes a draft file the owner sends themselves.
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExecutionRequest, ExecutionResult, Executor } from "./types.js";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function messageOf(args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  for (const key of ["message", "text", "body"]) if (typeof a[key] === "string" && a[key]) return a[key];
  return "(no message text in the approved action; see its args below)";
}

export function outboxExecutor(dataDir: string): Executor {
  return {
    name: "outbox",
    async execute({ approvalId, action, canonical }: ExecutionRequest): Promise<ExecutionResult> {
      // The file name comes from host ids only: nothing the model wrote (target, args) reaches the path.
      if (!SAFE_ID.test(action.companyId) || !SAFE_ID.test(approvalId)) throw new Error("outbox: unsafe id in the approved action");
      const base = resolve(dataDir, "outbox");
      const dir = join(base, action.companyId);
      mkdirSync(dir, { recursive: true });
      for (const d of [base, dir]) if (lstatSync(d).isSymbolicLink()) throw new Error("outbox: the folder is a symlink; refused");
      const file = join(dir, `${approvalId}.md`);
      const text = [`# Draft: ${action.action}`, "", `Target: ${action.target || "(none)"}`, "", "Approved in Guildhouse. Nothing was sent: send it yourself.", "", "---", "", messageOf(action.args), "", "---", "", "Approved action:", "", "```json", canonical, "```", ""].join("\n");
      writeFileSync(file, text, { encoding: "utf8", flag: "wx", mode: 0o600 }); // wx: never overwrite, never follow a link
      return { summary: "draft written to the outbox", detail: { path: file }, ownerTodo: { title: `Ready to send: ${action.action}`, path: file } };
    },
  };
}
