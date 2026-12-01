// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Isometric guild hall layout in world units. Pure data and camera math, no three.js.
// A room spans x ∈ [0, room.w], z ∈ [0, room.d]; walls stand on the back (z = 0) and left (x = 0)
// edges, which is the side the isometric camera looks at. The room is sized to its headcount:
// up to 4 employees get a 4-station room, up to 8 an 8-station room (see `hallPlan`).

export interface Placement {
  model: "mapTable" | "questboard" | "armillary" | "archive" | "lantern" | "lectern" | "archiveTable";
  x: number;
  z: number;
  /** rotation around Y in radians */
  rotY?: number;
}

export interface Room {
  w: number;
  d: number;
  /** Wall height used to frame the camera */
  h: number;
}

export interface Station {
  /** Where the employee stands (feet), facing +z toward the station and camera. */
  seat: { x: number; z: number };
  /** Origin of the Celestial’s work surface. */
  workSurface: { x: number; z: number };
  row: number;
  col: number;
}

export interface HallPlan {
  room: Room;
  stations: readonly Station[];
  /** Centre of the meeting table area. */
  meeting: { x: number; z: number };
  door: { x: number; z: number };
  placements: readonly Placement[];
}

/** True isometric: yaw 45°, pitch atan(1/√2) ≈ 35.264°. */
export const ISO_YAW = Math.PI / 4;
export const ISO_PITCH = Math.atan(1 / Math.SQRT2);
export const ISO_PITCH_DEG = (ISO_PITCH * 180) / Math.PI;

/** Camera position looking at `target` from the (+x, +y, +z) diagonal, i.e. rotation Y = 45°, X = −35.264°. */
export function isoCameraPosition(target: { x: number; y: number; z: number }, distance: number): [number, number, number] {
  const horiz = distance * Math.cos(ISO_PITCH);
  return [target.x + horiz * Math.sin(ISO_YAW), target.y + distance * Math.sin(ISO_PITCH), target.z + horiz * Math.cos(ISO_YAW)];
}

/** Absolute zoom bounds (pixels per world unit) used when no fit is known. */
export const ZOOM = { min: 20, max: 240, default: 74 } as const;
/** Wheel zoom may go from 0.6× to 3× the fitted zoom. */
export const ZOOM_RANGE = { out: 0.6, in: 3 } as const;

export interface ZoomBounds {
  min: number;
  max: number;
}
export function zoomBounds(fitZoom: number): ZoomBounds {
  if (!(fitZoom > 0) || !Number.isFinite(fitZoom)) return { min: ZOOM.min, max: ZOOM.max };
  return { min: fitZoom * ZOOM_RANGE.out, max: fitZoom * ZOOM_RANGE.in };
}

/** Zoom clamped to `bounds`; wheel delta > 0 zooms out. */
export function clampZoom(current: number, wheelDeltaY = 0, bounds: ZoomBounds = ZOOM): number {
  const base = Number.isFinite(current) ? current : ZOOM.default;
  const step = Math.max(-5, Math.min(5, -(Number.isFinite(wheelDeltaY) ? wheelDeltaY : 0) * 0.0015));
  return Math.min(bounds.max, Math.max(bounds.min, base * Math.exp(step)));
}

// ---- camera framing --------------------------------------------------------------------------

type Vec3 = { x: number; y: number; z: number };
const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
/** Screen-right and screen-up unit vectors of the iso camera. */
export const ISO_RIGHT: Vec3 = { x: Math.cos(ISO_YAW), y: 0, z: -Math.sin(ISO_YAW) };
export const ISO_UP: Vec3 = { x: -Math.sin(ISO_PITCH) * Math.sin(ISO_YAW), y: Math.cos(ISO_PITCH), z: -Math.sin(ISO_PITCH) * Math.cos(ISO_YAW) };

export interface Viewport {
  width: number;
  height: number;
  /** pixels on the right covered by the employee drawer, on top of `shell`; the room is framed in the rest */
  insetRight?: number;
  /** pixels on each edge covered by the menus and drawers that surround the full-viewport scene */
  shell?: Partial<Insets>;
}

export interface Insets {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function shrinkTo(limit: number, a: number, b: number): [number, number] {
  const total = a + b;
  return total > limit ? [(a * limit) / total, (b * limit) / total] : [a, b];
}

/** Keep real overlay bounds unless they leave no space; reserve one pixel to keep camera math finite. */
export function viewportInsets(vp: Viewport): Insets {
  const pos = (n: number | undefined) => Math.max(0, n ?? 0);
  const [left, right] = shrinkTo(Math.max(0, vp.width - 1), pos(vp.shell?.left), pos(vp.shell?.right) + pos(vp.insetRight));
  const [top, bottom] = shrinkTo(Math.max(0, vp.height - 1), pos(vp.shell?.top), pos(vp.shell?.bottom));
  return { left, right, top, bottom };
}

/** Pixels from the canvas centre to the centre of the free area. */
export function freeAreaOffset(vp: Viewport): { x: number; y: number } {
  const i = viewportInsets(vp);
  return { x: (i.left - i.right) / 2, y: (i.top - i.bottom) / 2 };
}

export interface CameraFit {
  zoom: number;
  target: Vec3;
  position: [number, number, number];
}

export const FIT_MARGIN = 0.03;
const CAMERA_DISTANCE = 40;

/** The eight corners of the room box (floor to wall top, wall thickness included). */
export function roomCorners(room: Room): Vec3[] {
  const out: Vec3[] = [];
  for (const x of [-0.05, room.w]) for (const y of [0, room.h]) for (const z of [-0.05, room.d]) out.push({ x, y, z });
  return out;
}

/** Pixel position of a world point for an iso ortho camera looking at `target` with `zoom`. */
export function projectIso(p: Vec3, target: Vec3, zoom: number, vp: { width: number; height: number }): { x: number; y: number } {
  const d = { x: p.x - target.x, y: p.y - target.y, z: p.z - target.z };
  return { x: vp.width / 2 + dot(d, ISO_RIGHT) * zoom, y: vp.height / 2 - dot(d, ISO_UP) * zoom };
}

/**
 * Frame the whole room with `margin` (fraction of the free area) on every side, centred in the part of
 * the canvas not covered by `shell` and `insetRight`. Pure: the same numbers drive the R3F camera and the tests.
 */
export function fitCamera(room: Room, vp: Viewport, margin = FIT_MARGIN): CameraFit {
  const i = viewportInsets(vp);
  const freeW = Math.max(1, vp.width - i.left - i.right);
  const freeH = Math.max(1, vp.height - i.top - i.bottom);
  const corners = roomCorners(room);
  const rs = corners.map((c) => dot(c, ISO_RIGHT));
  const us = corners.map((c) => dot(c, ISO_UP));
  const [r0, r1, u0, u1] = [Math.min(...rs), Math.max(...rs), Math.min(...us), Math.max(...us)];
  const zoom = Math.max(1e-3, Math.min((freeW * (1 - 2 * margin)) / (r1 - r0), (freeH * (1 - 2 * margin)) / (u1 - u0)));
  // world point that projects to the canvas centre: the box centre, moved so the box sits in the free area
  const off = freeAreaOffset(vp);
  const cr = (r0 + r1) / 2 - off.x / zoom;
  const cu = (u0 + u1) / 2 + off.y / zoom;
  const target = { x: ISO_RIGHT.x * cr + ISO_UP.x * cu, y: ISO_RIGHT.y * cr + ISO_UP.y * cu, z: ISO_RIGHT.z * cr + ISO_UP.z * cu };
  return { zoom, target, position: isoCameraPosition(target, CAMERA_DISTANCE) };
}

/**
 * Framing with the employee drawer open. The room keeps the scale it has with the drawer closed, as long as that
 * scale is not more than the room can use: on a narrow canvas fitting the whole room into what the drawer leaves
 * would shrink it to about half, so the view pans instead, putting `focus` (the selected employee) in the middle of
 * the free area without showing empty space past the room's edges. When the room fits, this equals `fitCamera`.
 */
export function focusCamera(room: Room, vp: Viewport, focus: { x: number; z: number } | null, margin = FIT_MARGIN): CameraFit {
  const whole = fitCamera(room, vp, margin);
  const closed = { ...vp, insetRight: 0 };
  const shellW = vp.width - viewportInsets(closed).left - viewportInsets(closed).right;
  const i = viewportInsets(vp);
  const freeW = vp.width - i.left - i.right;
  if (freeW >= shellW || !focus) return whole;
  const zoom = fitCamera(room, closed, margin).zoom;
  if (zoom <= whole.zoom * 1.001) return whole;
  const corners = roomCorners(room);
  const rs = corners.map((c) => dot(c, ISO_RIGHT));
  const us = corners.map((c) => dot(c, ISO_UP));
  const [r0, r1, u0, u1] = [Math.min(...rs), Math.max(...rs), Math.min(...us), Math.max(...us)];
  const halfFree = freeW / 2 / zoom;
  const seat = dot({ x: focus.x, y: 0, z: focus.z }, ISO_RIGHT);
  const lo = r0 + halfFree - (margin * shellW) / zoom;
  const hi = r1 - halfFree + (margin * shellW) / zoom;
  const middle = lo <= hi ? Math.min(hi, Math.max(lo, seat)) : (r0 + r1) / 2;
  const off = freeAreaOffset(vp);
  const cr = middle - off.x / zoom;
  const cu = (u0 + u1) / 2 + off.y / zoom;
  const target = { x: ISO_RIGHT.x * cr + ISO_UP.x * cu, y: ISO_RIGHT.y * cr + ISO_UP.y * cu, z: ISO_RIGHT.z * cr + ISO_UP.z * cu };
  return { zoom, target, position: isoCameraPosition(target, CAMERA_DISTANCE) };
}

// ---- room plans ------------------------------------------------------------------------------

/** Kenney Mini Characters face +z in their GLBs (checked in a render), i.e. toward their station and the camera. */
export const CHARACTER_ROT_Y = 0;

const WALL_H = 2.55;
const ROWS = 2;

/** Capacity follows the existing small and large guild sizes. */
export const stationCountFor = (employees: number): 4 | 8 => (employees <= 4 ? 4 : 8);

function buildPlan(stationCount: 4 | 8): HallPlan {
  const cols = stationCount / ROWS;
  const room: Room = { w: stationCount === 4 ? 6 : 9, d: 7, h: WALL_H };
  const door = { x: room.w / 2, z: 0 };
  const meeting = { x: room.w / 2, z: 5.78 };
  const stations: Station[] = [];
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < cols; col++) {
      const x = 1.25 + col * (room.w - 2.5) / (cols - 1);
      const z = row === 0 ? 1.44 + (col % 2) * 0.24 : 3.7 + (col % 2) * 0.32;
      stations.push({ seat: { x, z }, workSurface: { x, z: z + 0.68 }, row, col });
    }
  }

  const placements: Placement[] = [
    { model: "mapTable", ...meeting },
    { model: "questboard", x: room.w - 1.18, z: 0.45 },
    { model: "armillary", x: 1.2, z: 0.65 },
    { model: "archive", x: 0.36, z: 5.65, rotY: Math.PI / 2 },
    { model: "lantern", x: meeting.x - 1.82, z: 6.18 },
    { model: "lantern", x: meeting.x + 1.82, z: 6.18 },
    ...stations.map<Placement>(({ workSurface }, i) => ({ model: i % 2 === 0 ? "lectern" : "archiveTable", ...workSurface })),
  ];
  return { room, stations, meeting, door, placements };
}

const PLANS = { 4: buildPlan(4), 8: buildPlan(8) } as const;

export const hallPlan = (employees: number): HallPlan => PLANS[stationCountFor(employees)];

// ---- station assignment -------------------------------------------------------------------------

export interface Seatable {
  id: string;
  role: string;
  reportsTo?: string | null;
}

const LEAD_ROLE = /\b(lead|coordinator|chief|head|director)\b/i;

/** Index of the lead: a lead/coordinator role, else the one nobody else outranks, else the first. */
export function leadIndex(employees: readonly Seatable[]): number {
  if (employees.length === 0) return -1;
  const byRole = employees.findIndex((e) => LEAD_ROLE.test(e.role));
  if (byRole >= 0) return byRole;
  const root = employees.findIndex((e) => !e.reportsTo && employees.some((o) => o.reportsTo === e.id));
  return root >= 0 ? root : 0;
}

const dist = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);

/**
 * Station index per employee (same order as `employees`). Deterministic: the lead takes the station nearest the
 * meeting area; everyone else, in employee order, takes the free station farthest from the taken ones
 * (max of min distance, then max total distance, then lowest index), so a half-full room spreads out.
 * Past `stations.length` employees wrap around (headcount is capped at 8, so that never happens in practice).
 */
export function assignStations(employees: readonly Seatable[], plan: Pick<HallPlan, "stations" | "meeting">): number[] {
  const n = employees.length;
  const stations = plan.stations;
  if (n === 0 || stations.length === 0) return [];
  const lead = leadIndex(employees);
  let leadStation = 0;
  stations.forEach((d, i) => {
    if (dist(d.seat, plan.meeting) < dist(stations[leadStation]!.seat, plan.meeting)) leadStation = i;
  });
  const order = [leadStation];
  while (order.length < stations.length) {
    let best = -1;
    let bestMin = -1;
    let bestSum = -1;
    stations.forEach((d, i) => {
      if (order.includes(i)) return;
      const ds = order.map((j) => dist(d.seat, stations[j]!.seat));
      const mn = Math.min(...ds);
      const sum = ds.reduce((a, b) => a + b, 0);
      if (mn > bestMin + 1e-9 || (Math.abs(mn - bestMin) <= 1e-9 && sum > bestSum + 1e-9)) [best, bestMin, bestSum] = [i, mn, sum];
    });
    order.push(best);
  }
  const out = new Array<number>(n);
  out[lead] = leadStation;
  let k = 1;
  for (let i = 0; i < n; i++) if (i !== lead) out[i] = order[k++ % stations.length]!;
  return out;
}

/** Small vertical lift (px) for an employee's name label so neighbours' labels don't overlap. */
export const labelLift = (station: Station): number => ((station.row + station.col) % 2 === 0 ? 0 : 16);

// ---- back-compat (8-station room) ---------------------------------------------------------------

export const ROOM = PLANS[8].room;
export const ROOM_CENTER = { x: ROOM.w / 2, y: 0, z: ROOM.d / 2 };
export const STATIONS: readonly Station[] = PLANS[8].stations;
export const OWNER_DOOR = PLANS[8].door;
export const HALL_LAYOUT: readonly Placement[] = PLANS[8].placements;
/** Station for the n-th station of the 8-station room (cycles past 8). */
export const slotFor = (index: number): Station => STATIONS[((index % STATIONS.length) + STATIONS.length) % STATIONS.length]!;
