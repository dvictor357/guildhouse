// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useRef, useState } from "react";
import type { Employee, Task } from "../api.js";
import { CelestialPortrait } from "./HallScene.js";
import { TERMINAL_TASK_STATES } from "@covenant-hq/core";
import { useDialog } from "./useDialog.js";

interface Props {
  guild?: string;
  tasks: Task[];
  employees: Employee[];
  onClose: () => void;
  onNew?: () => void;
}

export function QuestBoard({ guild, tasks, employees, onClose, onNew }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useDialog(ref, onClose);
  const [filter, setFilter] = useState("All");
  const [id, setId] = useState<string>();
  const active = tasks.filter(t => !TERMINAL_TASK_STATES.includes(t.state));
  const list = filter === "Active" ? active : tasks;
  const quest = list.find(t => t.id === id) ?? list[0];
  const index = employees.findIndex(e => e.id === quest?.assigneeId);
  const hero = employees[index];
  return (
    <div className="board-shade" onClick={e => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label="Quest Board" tabIndex={-1} className="noticeboard">
        <header>
          <h2>⚔ Quest Board</h2>
          <span className="truncate">{guild}</span>
          <button onClick={onClose} aria-label="Close board">×</button>
        </header>
        <section aria-label="Posted quests">
          <div className="flex gap-2">
            {["All", "Active"].map(f => (
              <button key={f} className="flex-1" aria-pressed={f === filter} onClick={() => setFilter(f)}>
                {f} · {f === "All" ? tasks.length : active.length}
              </button>
            ))}
          </div>
          <div className="notices">
            {list.map(t => (
              <button key={t.id} aria-pressed={quest?.id === t.id} onClick={() => setId(t.id)}>
                <strong className="line-clamp-2">{t.title}</strong>
                <small>{t.state} · {t.priority} priority</small>
              </button>
            ))}
          </div>
          {onNew && <button onClick={onNew}>+ New quest</button>}
        </section>
        <article key={quest?.id} className="dispatch" tabIndex={0} aria-label="Quest details">
          {quest ? <>
            <span className="wax">{quest.priority}</span>
            <h3>{quest.title}</h3>
            <em>Issued by {guild}</em>
            <h4>✧ Objectives</h4>
            <p>{quest.spec || quest.title}</p>
            {quest.acceptanceCriteria && <><h4>Acceptance criteria</h4><p>{quest.acceptanceCriteria}</p></>}
            <h4>Assigned Celestial</h4>
            <div className="flex items-center gap-3">
              {hero && <span className="w-12 shrink-0 overflow-hidden rounded-full"><CelestialPortrait robe={hero.sprite.shirt} faceted={index % 2 === 0} /></span>}
              <strong>{hero?.name ?? "Unassigned"}</strong>
            </div>
            <h4 className="capitalize">{quest.state} · {quest.reviewMode} review</h4>
            <p>{quest.stateReason}</p>
          </> : <h3>{tasks.length ? "No active quests" : "No quests posted yet"}</h3>}
        </article>
      </div>
    </div>
  );
}
