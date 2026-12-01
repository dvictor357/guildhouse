// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { Task } from "../api.js";

type Column = "queued" | "running" | "blocked" | "done";
const COLUMNS: readonly Column[] = ["queued", "running", "blocked", "done"];

/** Board column for a task state (claimed/review count as running, failed as blocked, cancelled as done). */
export function columnFor(state: Task["state"]): Column {
  switch (state) {
    case "queued":
      return "queued";
    case "claimed":
    case "running":
    case "review":
      return "running";
    case "blocked":
    case "failed":
      return "blocked";
    default:
      return "done";
  }
}

const CARD: Record<Column, string> = {
  queued: "border-l-slate-500",
  running: "border-l-sky-400",
  blocked: "border-l-red-500",
  done: "border-l-emerald-500",
};
const HEAD: Record<Column, string> = { queued: "text-slate-300", running: "text-sky-300", blocked: "text-red-400", done: "text-emerald-400" };

export function TaskBoard({ tasks, names, onNewQuest }: { tasks: Task[]; names: Map<string, string>; onNewQuest?: () => void }) {
  return (
    <section aria-label="Tasks" className="flex h-full min-w-0 flex-col" data-testid="task-list">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="guild-heading">Questboard</h2>
        {onNewQuest && (
          <button type="button" className="min-h-7 rounded-md border border-amber-500/45 px-2 text-[11px] text-amber-200" onClick={onNewQuest} data-testid="new-quest">
            + New quest
          </button>
        )}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-4 gap-1">
        {COLUMNS.map((col) => {
          const list = tasks.filter((t) => columnFor(t.state) === col);
          return (
            <div key={col} className="flex min-h-0 min-w-0 flex-col rounded bg-slate-900/60 p-1" data-testid={`task-col-${col}`}>
              <h3 className={`mb-1 text-[11px] font-medium capitalize ${HEAD[col]}`}>
                {col} <span className="font-normal text-slate-500">{list.length}</span>
              </h3>
              <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto">
                {list.map((t) => (
                  <li
                    key={t.id}
                    data-testid={`task-${t.title}`}
                    data-state={t.state}
                    className={`rounded border border-l-2 border-slate-800 bg-slate-900 px-1 py-0.5 text-[11px] leading-tight ${CARD[col]}`}
                    title={`${t.title} — ${t.state}${t.stateReason ? ` · ${t.stateReason}` : ""}`}
                  >
                    <div className="line-clamp-2 text-slate-100">{t.title}</div>
                    <div className="truncate text-slate-500">
                      {t.state !== col ? `${t.state} · ` : ""}
                      {t.assigneeId ? `${names.get(t.assigneeId) ?? "?"} · ` : ""}
                      {t.priority}
                      {t.stateReason ? ` · ${t.stateReason}` : ""}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}
