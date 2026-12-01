// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { CovenantEvent } from "../api.js";

const fmtTok = (n: unknown) => (typeof n === "number" ? (n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`) : "");

export function describeEvent(e: CovenantEvent, names: Map<string, string>): string | null {
  const d = e.data as Record<string, unknown>;
  const who = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "") : "");
  switch (e.type) {
    case "run.progress": {
      if (typeof d.label !== "string" || !d.label) return null;
      const name = who(d.employeeId);
      return name ? `${name} · ${d.label}` : d.label;
    }
    case "run.finished":
      return `${who(d.employeeId)} run ${d.outcome === "success" ? "done" : d.outcome} ${fmtTok(d.tokens)}`;
    case "task.state":
      return ["done", "blocked", "failed", "queued"].includes(String(d.state)) ? `task "${d.title}" → ${d.state}${d.reason ? ` (${d.reason})` : ""}` : null;
    case "quest.reviewed":
      return `quest "${d.title}" ${d.verdict}${d.reason ? `: ${d.reason}` : ""}`;
    case "quest.reconciled":
      return `quest "${d.title}" interrupted by a restart, blocked`;
    case "employee.status":
      return `${who(e.entityId)} ${String(d.status).replace(/_/g, " ")}`;
    case "approval.requested":
      return `inbox: ${d.summary}`;
    case "approval.decided":
      return `${d.kind} ${d.resolution ?? d.status}`;
    case "org.approved":
      return `guild roster approved: ${d.employees} Celestials, ${d.tasks} quests`;
    case "limit.warning":
    case "limit.paused":
      return `limit guard: ${d.reason}`;
    case "external_action.simulated":
      return `${d.action}: ${d.resolution ?? "approved, not executed"}`;
    case "external_action.executed":
      return `${d.action}: ran ${d.executor}: ${d.summary}`;
    case "external_action.failed":
      return `${d.action}: ${d.executor} failed: ${d.error}`;
    case "external_action.refused":
      return `execution refused (${d.code}): ${d.reason}`;
    case "approval.expired":
      return `${d.action}: approval expired, not executed`;
    case "tool.called":
      return `tool ${d.tool}: ${d.outcome === "approval" ? "approval requested" : "ran"}`;
    case "tool.denied":
      return `tool ${d.tool} denied (${d.code})`;
    case "company.created":
      return `guild ${d.name} founded`;
    default:
      return null;
  }
}

export function Timeline({ events, names }: { events: CovenantEvent[]; names: Map<string, string> }) {
  // For these quests the milestones are more useful than an adapter phase repeated on every turn.
  const tasksWithProgress = new Set<string>();
  for (const e of events) {
    if (e.type === "run.progress" && typeof e.data.taskId === "string" && e.data.label) tasksWithProgress.add(e.data.taskId);
  }
  const rows = events
    .filter((e) => !(e.type === "employee.status" && (e.data.status === "thinking" || e.data.status === "working") &&
      typeof e.data.taskId === "string" && tasksWithProgress.has(e.data.taskId)))
    .map((e) => ({ e, text: describeEvent(e, names) }))
    .filter((r) => r.text)
    .slice(-60)
    .reverse();
  return (
    <section aria-label="Timeline" className="h-full overflow-y-auto" data-testid="timeline">
      <h2 className="guild-heading mb-2">Quest log</h2>
      <ol className="space-y-1 text-[11px]">
        {rows.map(({ e, text }) => (
          <li key={e.id} className="break-words">
            <span className="text-slate-500">{new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span> {text}
          </li>
        ))}
      </ol>
    </section>
  );
}
