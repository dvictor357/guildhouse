import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EMPLOYEE_STATUSES } from "@covenant-hq/core";
import { CELESTIAL_RIG_FILE, MINI_CHARACTER_CLIPS } from "./clips.js";
import { assignStations, clampZoom, stationCountFor, STATIONS, FIT_MARGIN, fitCamera, focusCamera, ISO_PITCH_DEG, isoCameraPosition, labelLift, leadIndex, hallPlan, projectIso, ROOM, roomCorners, ZOOM, zoomBounds } from "./layout.js";
import { motionFor, resolveClip, RING, visualFor } from "./state.js";

const KENNEY = resolve(__dirname, "../../../apps/web/public/assets/kenney");

/** Animation names straight from a GLB's JSON chunk. */
function glbClips(file: string): string[] {
  const b = readFileSync(file);
  expect(b.readUInt32LE(0)).toBe(0x46546c67); // "glTF"
  const json = JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString("utf8")) as { animations?: Array<{ name: string }>; images?: Array<{ uri?: string }> };
  return (json.animations ?? []).map((a) => a.name);
}

describe("vendored Kenney assets", () => {
  it("clip list is exactly what the Celestial rig contains", () => {
    expect(glbClips(join(KENNEY, "mini-characters", CELESTIAL_RIG_FILE))).toEqual([...MINI_CHARACTER_CLIPS]);
  });
  it("character GLBs sit next to their Textures folder", () => {
    expect(existsSync(join(KENNEY, "mini-characters", "Textures", "colormap.png"))).toBe(true);
  });
  it("credits name both packs and CC0", () => {
    const credits = readFileSync(join(KENNEY, "CREDITS.md"), "utf8");
    for (const s of ["https://kenney.nl/assets/mini-characters-1", "CC0", "1.0", CELESTIAL_RIG_FILE]) expect(credits).toContain(s);
  });
});

describe("status → visual mapping", () => {
  it("maps every employee status to real clips with the M1.1 cues", () => {
    expect(visualFor("idle")).toMatchObject({ clip: "idle", ring: RING.grey, badge: null, bubble: null, fallback: false });
    expect(visualFor("thinking")).toMatchObject({ clip: "idle", ring: RING.blue, bubble: "dots" });
    expect(visualFor("working")).toMatchObject({ clip: "interact-right", ring: RING.green, bubble: "task", fallback: false });
    expect(visualFor("waiting_for_owner")).toMatchObject({ clip: "idle", fallback: true, ring: RING.amber, ringPulse: true, badge: "alert", linksToInbox: true });
    expect(visualFor("blocked")).toMatchObject({ clip: "sit", ring: RING.red, reasonTooltip: true });
    expect(visualFor("done")).toMatchObject({ clip: "idle", badge: "check" });
    for (const s of EMPLOYEE_STATUSES) {
      const v = visualFor(s);
      expect(v.text.length).toBeGreaterThan(0);
      if (v.clip !== null) expect(MINI_CHARACTER_CLIPS as readonly string[]).toContain(v.clip); // never a guessed clip
    }
  });

  it("missing clip → idle fallback; no idle → static pose", () => {
    expect(resolveClip(["wave"], ["idle", "walk"])).toEqual({ clip: "idle", fallback: true });
    expect(resolveClip(["interact-right", "interact-left"], ["idle", "interact-left"])).toEqual({ clip: "interact-left", fallback: false });
    expect(resolveClip(["sit"], [])).toEqual({ clip: null, fallback: true });
    expect(visualFor("working", ["idle"])).toMatchObject({ clip: "idle", fallback: true, ring: RING.green, bubble: "task" });
  });

  it("unknown status falls back to idle", () => {
    expect(visualFor("nope" as never).status).toBe("idle");
  });

  it("reduced motion freezes clips (first frame) and pulses but keeps the visual (text, ring, badge)", () => {
    const v = visualFor("waiting_for_owner");
    expect(motionFor(v, false)).toEqual({ clip: "idle", paused: false, ringPulse: true, animated: true });
    expect(motionFor(v, true)).toEqual({ clip: "idle", paused: true, ringPulse: false, animated: false });
    expect(motionFor(visualFor("blocked"), true)).toMatchObject({ clip: "sit", paused: true });
    expect(v.text).toBe("waiting for owner");
  });
});

describe("isometric camera + layout", () => {
  it("true isometric angles", () => {
    expect(ISO_PITCH_DEG).toBeCloseTo(35.264, 3);
    const [x, y, z] = isoCameraPosition({ x: 0, y: 0, z: 0 }, 10);
    expect(x).toBeCloseTo(z, 9); // yaw 45°
    expect(Math.hypot(x, y, z)).toBeCloseTo(10, 9);
    expect(x).toBeCloseTo(y, 9); // the (1,1,1) diagonal
  });
  it("zoom is clamped (absolute default bounds and bounds relative to the fitted zoom)", () => {
    expect(clampZoom(ZOOM.default, -1e6)).toBe(ZOOM.max);
    expect(clampZoom(ZOOM.default, 1e6)).toBe(ZOOM.min);
    expect(clampZoom(50, 0)).toBe(50);
    expect(clampZoom(50, -100)).toBeGreaterThan(50);
    const b = zoomBounds(80);
    expect(b).toEqual({ min: 48, max: 240 });
    expect(clampZoom(80, -1e6, b)).toBe(240);
    expect(clampZoom(80, 1e6, b)).toBe(48);
    expect(zoomBounds(Number.NaN)).toEqual({ min: ZOOM.min, max: ZOOM.max });
  });
  it("8 stations inside the guild hall", () => {
    expect(STATIONS).toHaveLength(8);
    for (const s of STATIONS) for (const p of [s.seat, s.workSurface]) {
      expect(p.x).toBeGreaterThan(0.5);
      expect(p.x).toBeLessThan(ROOM.w);
      expect(p.z).toBeGreaterThan(0.5);
      expect(p.z).toBeLessThan(ROOM.d);
    }
  });
});

describe("room plan by headcount", () => {
  it("station count: ≤4 employees → 4 stations, ≤8 → 8", () => {
    for (const [n, want] of [[0, 4], [1, 4], [4, 4], [5, 8], [6, 8], [8, 8]] as const) {
      expect(stationCountFor(n)).toBe(want);
      expect(hallPlan(n).stations).toHaveLength(want);
    }
    expect(hallPlan(4).room.w).toBeLessThan(hallPlan(8).room.w); // smaller room for a small team
  });
  it("every station, seat and piece of furniture is inside its room; one owner door", () => {
    for (const n of [4, 8]) {
      const { room, stations, placements } = hallPlan(n);
      for (const s of stations)
        for (const p of [s.seat, s.workSurface]) {
          expect(p.x).toBeGreaterThan(0.5);
          expect(p.x).toBeLessThan(room.w);
          expect(p.z).toBeGreaterThan(0.5);
          expect(p.z).toBeLessThan(room.d);
        }
      for (const p of placements) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(room.w);
        expect(p.z).toBeGreaterThanOrEqual(0);
        expect(p.z).toBeLessThanOrEqual(room.d);
      }
      expect(hallPlan(n).door).toEqual({ x: room.w / 2, z: 0 });
      for (const model of ["mapTable", "questboard", "armillary", "archive"]) {
        expect(placements.filter((p) => p.model === model)).toHaveLength(1);
      }
    }
  });
});

describe("station assignment", () => {
  const lumen = [
    { id: "atlas", role: "Strategist / Coordinator", reportsTo: null },
    { id: "nia", role: "Copywriter", reportsTo: "atlas" },
    { id: "bayu", role: "Creative brief writer", reportsTo: "atlas" },
    { id: "sari", role: "Media buyer / Analyst", reportsTo: "atlas" },
    { id: "rio", role: "Community / Social manager", reportsTo: "atlas" },
    { id: "dewi", role: "Reporting analyst", reportsTo: "atlas" },
  ];
  const nearestToMeeting = (n: number) => {
    const p = hallPlan(n);
    const d = p.stations.map((s) => Math.hypot(s.seat.x - p.meeting.x, s.seat.z - p.meeting.z));
    return d.indexOf(Math.min(...d));
  };
  it("lead: coordinator role, else the reporting root, else the first", () => {
    expect(leadIndex(lumen)).toBe(0);
    expect(leadIndex([lumen[1]!, lumen[0]!])).toBe(1);
    expect(leadIndex([{ id: "a", role: "x", reportsTo: "b" }, { id: "b", role: "y", reportsTo: null }])).toBe(1);
    expect(leadIndex([{ id: "a", role: "x" }, { id: "b", role: "y" }])).toBe(0);
    expect(leadIndex([])).toBe(-1);
  });
  it("distinct stations, deterministic, lead nearest the meeting area, nobody within 1 tile of another", () => {
    for (let n = 1; n <= 8; n++) {
      const team = Array.from({ length: n }, (_, i) => lumen[i] ?? { id: `x${i}`, role: "Analyst", reportsTo: "atlas" });
      const plan = hallPlan(n);
      const seats = assignStations(team, plan);
      expect(seats).toHaveLength(n);
      expect(new Set(seats).size).toBe(n);
      expect(assignStations(team, plan)).toEqual(seats);
      expect(seats[0]).toBe(nearestToMeeting(n)); // Atlas (coordinator) is first
      for (let i = 0; i < n; i++)
        for (let j = i + 1; j < n; j++) {
          const [a, b] = [plan.stations[seats[i]!]!.seat, plan.stations[seats[j]!]!.seat];
          expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThan(1);
        }
    }
  });
  it("lead not first in the list still gets the meeting station; a partly full hall uses both rows", () => {
    const team = [lumen[1]!, lumen[2]!, lumen[0]!, lumen[3]!, lumen[4]!, lumen[5]!];
    const plan = hallPlan(6);
    const seats = assignStations(team, plan);
    expect(seats[2]).toBe(nearestToMeeting(6));
    const rows = seats.map((s) => plan.stations[s]!.row);
    expect(new Set(rows)).toEqual(new Set([0, 1]));
  });
  it("label lift alternates between neighbouring stations", () => {
    const [a, b] = [hallPlan(8).stations[0]!, hallPlan(8).stations[1]!];
    expect(labelLift(a)).not.toBe(labelLift(b));
  });
});

describe("camera fit", () => {
  const inside = (n: number, vp: { width: number; height: number; insetRight?: number }) => {
    const { room } = hallPlan(n);
    const fit = fitCamera(room, vp);
    const pts = roomCorners(room).map((c) => projectIso(c, fit.target, fit.zoom, vp));
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return { fit, minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  };
  it("whole room visible, centred, ~8% margin on the tight axis, at any canvas size", () => {
    for (const n of [4, 8])
      for (const [width, height] of [[1100, 560], [700, 500], [420, 900], [1920, 300], [320, 240]] as const) {
        const r = inside(n, { width, height });
        const [mx, my] = [width * FIT_MARGIN, height * FIT_MARGIN];
        expect(r.minX).toBeGreaterThanOrEqual(mx - 1e-6);
        expect(r.maxX).toBeLessThanOrEqual(width - mx + 1e-6);
        expect(r.minY).toBeGreaterThanOrEqual(my - 1e-6);
        expect(r.maxY).toBeLessThanOrEqual(height - my + 1e-6);
        expect((r.minX + r.maxX) / 2).toBeCloseTo(width / 2, 6);
        expect((r.minY + r.maxY) / 2).toBeCloseTo(height / 2, 6);
        // one axis is tight (touches its margin)
        const tightX = Math.abs(r.minX - mx) < 1e-6;
        const tightY = Math.abs(r.minY - my) < 1e-6;
        expect(tightX || tightY).toBe(true);
      }
  });
  it("an open drawer on the right shifts the room into the free area", () => {
    const vp = { width: 1000, height: 600, insetRight: 300 };
    const r = inside(8, vp);
    expect((r.minX + r.maxX) / 2).toBeCloseTo(350, 6);
    expect(r.maxX).toBeLessThanOrEqual(700 - 700 * FIT_MARGIN + 1e-6);
  });
  it("bigger canvas → bigger zoom; camera sits on the iso diagonal of its target", () => {
    const room = hallPlan(8).room;
    expect(fitCamera(room, { width: 1400, height: 800 }).zoom).toBeGreaterThan(fitCamera(room, { width: 700, height: 400 }).zoom);
    const f = fitCamera(room, { width: 800, height: 600 });
    const [x, y, z] = f.position;
    expect(x - f.target.x).toBeCloseTo(z - f.target.z, 9);
    expect(x - f.target.x).toBeCloseTo(y - f.target.y, 9);
    expect(Number.isFinite(fitCamera(room, { width: 0, height: 0 }).zoom)).toBe(true);
  });
});

describe("framing with the drawer open (M3a)", () => {
  const vp = { width: 718, height: 400, insetRight: 300 };
  const room = hallPlan(8).room;
  const seat = hallPlan(8).stations[0]!.seat;
  it("keeps the closed-drawer zoom on a narrow canvas and puts the employee in the free area", () => {
    const closed = fitCamera(room, { width: vp.width, height: vp.height });
    const f = focusCamera(room, vp, seat);
    expect(f.zoom).toBeCloseTo(closed.zoom);
    expect(f.zoom).toBeGreaterThan(fitCamera(room, vp).zoom);
    for (const d of hallPlan(8).stations) {
      const g = focusCamera(room, vp, d.seat);
      const x = projectIso({ x: d.seat.x, y: 0, z: d.seat.z }, g.target, g.zoom, vp).x;
      expect(x, JSON.stringify(d.seat)).toBeGreaterThan(0);
      expect(x).toBeLessThan(vp.width - vp.insetRight);
    }
  });
  it.each([900, 360])("frames the whole room inside the shell's free area at height %i", (height) => {
    const room = hallPlan(8).room;
    const vp = { width: 1440, height, shell: { left: 240, right: 320, top: 44, bottom: 232 } };
    const fit = fitCamera(room, vp);
    for (const c of roomCorners(room)) {
      const { x, y } = projectIso(c, fit.target, fit.zoom, vp);
      expect(x).toBeGreaterThanOrEqual(240);
      expect(x).toBeLessThanOrEqual(1440 - 320);
      expect(y).toBeGreaterThanOrEqual(44);
      expect(y).toBeLessThanOrEqual(height - 232);
    }
    expect(Number.isFinite(fitCamera(room, { width: 400, height: 300, shell: { left: 400, bottom: 900 } }).zoom)).toBe(true);
  });

  it("keeps the selected seat in the free area between the shell's menus", () => {
    const shelled = { width: 1024, height: 768, insetRight: 300, shell: { left: 208, right: 288, top: 44, bottom: 232 } };
    for (const d of hallPlan(8).stations) {
      const g = focusCamera(hallPlan(8).room, shelled, d.seat);
      const { x, y } = projectIso({ x: d.seat.x, y: 0, z: d.seat.z }, g.target, g.zoom, shelled);
      expect(x).toBeGreaterThan(208);
      expect(x).toBeLessThan(1024 - 288 - 300);
      expect(y).toBeGreaterThan(44);
      expect(y).toBeLessThan(768 - 232);
    }
  });

  it("equals fitCamera when the room fits, with no drawer, or with nobody selected", () => {
    const wide = { width: 1600, height: 500, insetRight: 300 };
    expect(focusCamera(room, wide, seat)).toEqual(fitCamera(room, wide));
    expect(focusCamera(room, { width: 700, height: 400 }, seat)).toEqual(fitCamera(room, { width: 700, height: 400 }));
    expect(focusCamera(room, vp, null)).toEqual(fitCamera(room, vp));
  });
});
