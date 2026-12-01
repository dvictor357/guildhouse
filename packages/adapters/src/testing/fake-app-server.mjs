#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Scripted stand-in for `codex app-server` (stdio, newline-delimited JSON-RPC without "jsonrpc").
// Handles several turns per process (pooled adapter), account/read, account/rateLimits/read and
// /updated, model/list, and cached tokens. Response shapes come from ./fixtures (codex-cli 0.166.0 schema).
//
// The behaviour of a turn is chosen by a `fake:<scenario>` marker in the turn text, else FAKE_CODEX_SCENARIO:
//   ok | limit | transient | unauthorized | hang | crash | tool | executed
// FAKE_CODEX_ACCOUNT=plus|signed_out, FAKE_CODEX_RATELIMITS=ok|unsupported, FAKE_CODEX_LOG=<file>.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const log = process.env.FAKE_CODEX_LOG;
const record = (entry) => log && appendFileSync(log, `${JSON.stringify(entry)}\n`);
record({ argv: process.argv.slice(2), pid: process.pid });

const out = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const notify = (method, params) => out({ method, params });
let threadSeq = 0;
let serverRequestId = 1000;
const pendingApprovals = new Map();
let usedPct = Number(process.env.FAKE_CODEX_START_PCT ?? 12);
// FAKE_CODEX_PCT_STEP: how much each completed turn adds to the 5h window (default 3).

function finishTurn(threadId, turnId, status, error = null) {
  notify("turn/completed", { threadId, turn: { id: turnId, items: [], status, error, startedAt: null, completedAt: null, durationMs: 1 } });
}
function message(threadId, turnId, text, phase = "final_answer") {
  notify("item/agentMessage/delta", { threadId, turnId, itemId: "msg1", delta: text.slice(0, 10) });
  notify("item/completed", { threadId, turnId, completedAtMs: 1, item: { type: "agentMessage", id: `msg_${phase}`, text, phase } });
}
// FAKE_CODEX_OVERHEAD=<tokens>: bill input as prompt/4 + this fixed per-turn overhead (the Codex harness's
// base instructions + tool schemas; ~18k in the M2b live run), with the developer-instructions prefix cached
// after its first use. Unset: the fixture's fixed numbers.
const threadPrefix = new Map();
const seenPrefixes = new Set();
let lastTurnText = "";
function usage(threadId, turnId) {
  const u = fixture("token-usage-updated.json");
  if (process.env.FAKE_CODEX_OVERHEAD) {
    const prefix = threadPrefix.get(threadId) ?? "";
    const prefixTokens = Math.ceil(prefix.length / 4);
    const input = prefixTokens + Math.ceil(lastTurnText.length / 4) + Number(process.env.FAKE_CODEX_OVERHEAD);
    // Like OpenAI's prompt cache: a repeated prefix (Codex instructions + ours) of ≥ 1024 tokens, 128-token steps.
    const stable = prefixTokens + Number(process.env.FAKE_CODEX_OVERHEAD);
    const cached = seenPrefixes.has(prefix) && stable >= 1024 ? Math.floor(stable / 128) * 128 : 0;
    seenPrefixes.add(prefix);
    for (const k of ["total", "last"]) Object.assign(u.tokenUsage[k], { inputTokens: input, cachedInputTokens: cached, totalTokens: input + 450 });
  }
  notify("thread/tokenUsage/updated", { threadId, turnId, ...u });
}
// Reset times are served relative to the fake's start (fixture values are fixed dates that would expire).
const START_S = Math.floor(Date.now() / 1000);
const RESET_5H = START_S + 3 * 3600;
const RESET_WEEKLY = START_S + 5 * 86400;
function freshResets(r) {
  r.primary.resetsAt = RESET_5H;
  r.secondary.resetsAt = RESET_WEEKLY;
  return r;
}
function rateLimitsUpdated(pct) {
  const u = fixture("rate-limits-updated.json");
  freshResets(u.rateLimits);
  u.rateLimits.primary.usedPercent = pct;
  notify("account/rateLimits/updated", u);
}

function runTurn(threadId, turnId, params) {
  const text = params.input?.[0]?.text ?? "";
  lastTurnText = text;
  const scenario = /fake:([a-z_]+)/.exec(text)?.[1] ?? process.env.FAKE_CODEX_SCENARIO ?? "ok";
  notify("turn/started", { threadId, turn: { id: turnId } });
  switch (scenario) {
    case "ok":
      message(threadId, turnId, "thinking out loud", "commentary");
      message(threadId, turnId, `[fake-codex] answer for ${params.model ?? "default-model"}. ${text.includes("## Task") ? "task received" : "no task"}`);
      usage(threadId, turnId);
      usedPct += Number(process.env.FAKE_CODEX_PCT_STEP ?? 3);
      rateLimitsUpdated(usedPct);
      finishTurn(threadId, turnId, "completed");
      break;
    case "limit":
      rateLimitsUpdated(100);
      notify("error", { threadId, turnId, willRetry: false, error: { message: "You've hit your usage limit", codexErrorInfo: "usageLimitExceeded" } });
      finishTurn(threadId, turnId, "failed", { message: "You've hit your usage limit", codexErrorInfo: "usageLimitExceeded" });
      break;
    case "transient":
      notify("error", { threadId, turnId, willRetry: true, error: { message: "reconnecting", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } } });
      finishTurn(threadId, turnId, "failed", { message: "stream disconnected", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } } });
      break;
    case "unauthorized":
      finishTurn(threadId, turnId, "failed", { message: "Not signed in", codexErrorInfo: "unauthorized" });
      break;
    case "tool": {
      notify("item/started", { threadId, turnId, item: { type: "commandExecution", id: "cmd1", command: "cat secrets", status: "inProgress" } });
      const id = serverRequestId++;
      pendingApprovals.set(id, { threadId, turnId });
      out({ id, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "cmd1", command: "cat secrets" } });
      break;
    }
    case "executed":
      notify("item/completed", { threadId, turnId, completedAtMs: 1, item: { type: "commandExecution", id: "cmd2", command: "ls", status: "completed" } });
      finishTurn(threadId, turnId, "completed");
      break;
    case "hang":
      break;
    case "crash":
      process.exit(3);
      break;
    default:
      finishTurn(threadId, turnId, "failed", { message: `unknown scenario ${scenario}`, codexErrorInfo: "other" });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record(msg);
  const reply = (result) => out({ id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex/0.166.0", codexHome: "/nonexistent/fake", platformFamily: "unix", platformOs: "macos" });
    case "initialized":
      return;
    case "account/read":
      return reply(fixture(process.env.FAKE_CODEX_ACCOUNT === "signed_out" ? "account-read.signed-out.json" : "account-read.chatgpt-plus.json"));
    case "account/rateLimits/read":
      if (process.env.FAKE_CODEX_RATELIMITS === "unsupported") return out({ id: msg.id, error: { code: -32601, message: "rate limits unavailable for this auth mode" } });
      {
        const r = fixture("rate-limits-read.json");
        freshResets(r.rateLimits);
        r.rateLimits.primary.usedPercent = usedPct;
        return reply(r);
      }
    case "model/list":
      return reply(fixture("model-list.json"));
    case "thread/start": {
      const id = `thr_fake_${++threadSeq}`;
      threadPrefix.set(id, msg.params.developerInstructions ?? "");
      return reply({ thread: { id }, model: msg.params.model ?? "fake-default", modelProvider: "openai", cwd: msg.params.cwd });
    }
    case "turn/start": {
      const turnId = `turn_${msg.params.threadId}`;
      reply({ turn: { id: turnId, status: "inProgress" } });
      return setImmediate(() => runTurn(msg.params.threadId, turnId, msg.params));
    }
    case "turn/interrupt":
      reply({});
      return finishTurn(msg.params.threadId, msg.params.turnId, "interrupted");
    default:
      if (msg.id !== undefined && !msg.method && pendingApprovals.has(msg.id)) {
        const { threadId, turnId } = pendingApprovals.get(msg.id);
        pendingApprovals.delete(msg.id);
        notify("item/completed", { threadId, turnId, completedAtMs: 1, item: { type: "commandExecution", id: "cmd1", status: msg.result?.decision === "decline" ? "declined" : "completed" } });
        message(threadId, turnId, "I could not run that command.");
        usage(threadId, turnId);
        return finishTurn(threadId, turnId, "completed");
      }
      if (msg.id !== undefined && msg.method) out({ id: msg.id, error: { code: -32601, message: `fake does not implement ${msg.method}` } });
  }
});
