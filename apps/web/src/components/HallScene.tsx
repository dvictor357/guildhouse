// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { visualFor, type Insets } from "@covenant-hq/hall";
import { lazy, Suspense, useState, useSyncExternalStore } from "react";
import type { Employee, Task } from "../api.js";

// three.js + R3F live only in this lazily loaded chunk
const IsoHall = lazy(() => import("./hall3d/IsoHall.js"));

const REDUCED = "(prefers-reduced-motion: reduce)";
function useReducedMotion(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(REDUCED);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => window.matchMedia(REDUCED).matches,
    () => false,
  );
}

const PIXEL_KEY = "guildhouse.hall.pixel";
const LEGACY_PIXEL_KEY = "covenant-hq.office.pixel";
function usePixelSetting(): [boolean, (v: boolean) => void] {
  const [pixel, setPixel] = useState(() => (localStorage.getItem(PIXEL_KEY) ?? localStorage.getItem(LEGACY_PIXEL_KEY)) === "on");
  return [
    pixel,
    (v) => {
      localStorage.setItem(PIXEL_KEY, v ? "on" : "off");
      setPixel(v);
    },
  ];
}

export interface HallSceneProps {
  employees: Employee[];
  tasks: Task[];
  activeProgress: ReadonlyMap<string, string>;
  selectedId: string | null;
  hoveredId: string | null;
  /** pixels on the right covered by the employee drawer; the room is framed in the rest */
  insetRight: number;
  /** pixels on each edge covered by the shell's menus and drawers */
  shell: Insets;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
  onOpenInbox: (employeeId: string) => void;
}

/** The hall canvas. Fills the viewport; the camera re-frames the room in whatever the shell leaves free. */
export function HallScene(props: HallSceneProps) {
  const reducedMotion = useReducedMotion();
  const [pixel, setPixel] = usePixelSetting();

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#151417]" data-testid="hall" data-reduced-motion={reducedMotion}>
      <Suspense fallback={<div className="p-2 text-xs text-slate-400" style={{ marginLeft: props.shell.left, marginTop: props.shell.top }}>Loading guild hall…</div>}>
        <IsoHall
          employees={props.employees}
          tasks={props.tasks}
          activeProgress={props.activeProgress}
          selectedId={props.selectedId}
          hoveredId={props.hoveredId}
          reducedMotion={reducedMotion}
          pixel={pixel}
          insetRight={props.insetRight}
          shell={props.shell}
          onSelect={props.onSelect}
          onHover={props.onHover}
          onOpenInbox={props.onOpenInbox}
        />
      </Suspense>
      <label className="guild-chip absolute flex min-h-7 items-center gap-2 rounded-md px-2 text-[11px] text-slate-300" style={{ left: props.shell.left, bottom: props.shell.bottom }}>
        <input type="checkbox" checked={pixel} onChange={(e) => setPixel(e.target.checked)} data-testid="pixel-toggle" />
        Pixel mode
      </label>
    </div>
  );
}

/** A portrait of the in-world mask and regalia, using the Celestial's robe color. */
export function CelestialPortrait({ robe, faceted }: { robe: string; faceted: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 48" className="aspect-square w-full">
      <rect width="48" height="48" fill="#27231f" />
      {faceted
        ? <path d="M24 6l10 4 4 10-4 10-10 4-10-4-4-10 4-10z" fill="none" stroke="#c29a5c" strokeWidth="1.25" />
        : <circle cx="24" cy="20" r="14" fill="none" stroke="#c29a5c" strokeWidth="1.25" />}
      <path d="M24 2l2.5 4L24 10l-2.5-4z" fill="#ead8ab" />
      <path d="M5 48l6-12 6-4h14l6 4 6 12z" fill={robe} />
      <path d="M5 48l6-12 6-4 4 7-7 9z" fill="#000" opacity=".3" />
      <path d="M8 43l3-7 6-4 4 6-5 5zm32 0l-3-7-6-4-4 6 5 5z" fill="#b89158" />
      <path d="M24 11c-8 0-12 6-11 15l3 8 8 4 8-4 3-8c1-9-3-15-11-15z" fill={robe} />
      <path d="M13 25c0-8 5-14 11-14-3 4-4 9-4 13l-4 10z" fill="#000" opacity=".26" />
      <path d="M24 17l7 4-1 9-6 5-6-5-1-9z" fill="#efe4c7" />
      <path d="M18 24l5 1m2 0l5-1" fill="none" stroke="#282d34" strokeWidth="1.6" />
      <path d="M24 37l3 4-3 4-3-4z" fill="#e4c17c" />
    </svg>
  );
}

/** The portrait bar preserves keyboard selection and names every status. */
export function Roster(props: Pick<HallSceneProps, "employees" | "tasks" | "selectedId" | "onSelect" | "onHover"> & Pick<Insets, "left" | "right" | "top"> & { rail: boolean; bottom: number }) {
  return (
    <nav aria-label="Celestials" className={props.rail ? "roster-rail absolute z-[70]" : "pointer-events-none absolute z-[70] pt-1"} style={{ left: props.left, right: props.rail ? undefined : props.right, top: props.top, bottom: props.rail ? props.bottom : undefined }}>
      {props.rail && <h2>Celestials <small>{props.employees.length}</small></h2>}
      <ul className="pointer-events-auto flex w-max max-w-full gap-1 overflow-x-auto px-1 py-1" data-testid="employee-list">
        {props.employees.map((e, index) => {
          const v = visualFor(e.status);
          const blocked = e.status === "blocked" ? props.tasks.find((t) => t.assigneeId === e.id && t.state === "blocked") : undefined;
          const label = `${e.name}, ${e.role}: ${v.text}${blocked?.stateReason ? ` (${blocked.stateReason})` : ""}`;
          return (
            <li key={e.id} className="shrink-0">
              <button
                type="button"
                className="celestial-slot block w-12 rounded-md text-center"
                data-testid={`sprite-${e.name}`}
                aria-pressed={props.selectedId === e.id}
                aria-label={label}
                title={label}
                onClick={() => props.onSelect(e.id)}
                onFocus={() => props.onHover(e.id)}
                onBlur={() => props.onHover(null)}
                onMouseEnter={() => props.onHover(e.id)}
                onMouseLeave={() => props.onHover(null)}
              >
                <span className="celestial-frame relative block overflow-hidden rounded-md border">
                  <CelestialPortrait robe={e.sprite.shirt} faceted={index % 2 === 0} />
                  <span className="absolute right-1 bottom-1 h-2.5 w-2.5 rounded-full border border-slate-950" style={{ background: v.ring }} aria-hidden />
                </span>
                <span className="block truncate px-0.5 pt-0.5 text-[11px] leading-4">{e.name}</span>
                <span className={props.rail ? "hero-state" : "sr-only"} data-testid={`status-${e.name}`}>{v.text}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
