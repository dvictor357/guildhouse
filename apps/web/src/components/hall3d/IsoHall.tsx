// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Isometric hall (React Three Fiber). Lazy-loaded: three.js only ships in this chunk.
// frameloop="demand": a frame renders on store updates (invalidate) and, while something animates,
// from a low-rate ticker. Under prefers-reduced-motion there is no ticker and clips hold still.
import { assignStations, CHARACTER_ROT_Y, clampZoom, focusCamera, freeAreaOffset, isoCameraPosition, ISO_RIGHT, ISO_UP, labelLift, motionFor, hallPlan, visualFor, zoomBounds, type Station, type Insets, type Room, type Visual } from "@covenant-hq/hall";
import { Html } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AnimationMixer, type Group, type Object3D } from "three";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import type { Employee, Task } from "../../api.js";
import { dressCelestial } from "./Celestial.js";
import { GuildHall } from "./GuildHall.js";
import { celestialRigUrl, useModel } from "./models.js";

export interface IsoHallProps {
  employees: Employee[];
  tasks: Task[];
  activeProgress: ReadonlyMap<string, string>;
  selectedId: string | null;
  hoveredId: string | null;
  reducedMotion: boolean;
  pixel: boolean;
  /** pixels on the right of the canvas covered by the employee drawer */
  insetRight: number;
  /** pixels on each edge covered by the shell's menus and drawers */
  shell: Insets;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
  onOpenInbox: (employeeId: string) => void;
}

interface CharacterProps {
  index: number;
  slot: Station;
  /** stable DOM parent for every drei <Html> (see the note in IsoHall) */
  portal: RefObject<HTMLElement>;
  employee: Employee;
  visual: Visual;
  task: Task | undefined;
  progressLabel: string | undefined;
  selected: boolean;
  hovered: boolean;
  reducedMotion: boolean;
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
  onOpenInbox: (employeeId: string) => void;
}

function Character({ index, slot, portal, employee, visual, task, progressLabel, selected, hovered, reducedMotion, onSelect, onHover, onOpenInbox }: CharacterProps) {
  const { scene, animations } = useModel(celestialRigUrl);
  const obj = useMemo<Object3D>(() => cloneSkinned(scene), [scene]);
  const mixer = useMemo(() => new AnimationMixer(obj), [obj]);
  const ringRef = useRef<Group>(null);
  const invalidate = useThree((s) => s.invalidate);
  const motion = motionFor(visual, reducedMotion);

  useLayoutEffect(() => {
    const undress = dressCelestial(obj, employee.sprite.shirt, index);
    invalidate();
    return undress;
  }, [obj, employee.sprite.shirt, index, invalidate]);

  useEffect(() => {
    mixer.stopAllAction();
    const clip = motion.clip ? animations.find((a) => a.name === motion.clip) : undefined;
    if (clip) {
      const action = mixer.clipAction(clip);
      action.reset().play();
      action.paused = motion.paused;
      mixer.update(0);
    }
    invalidate();
    return () => {
      mixer.stopAllAction();
    };
  }, [mixer, animations, motion.clip, motion.paused, invalidate]);

  useFrame((state, delta) => {
    mixer.update(Math.min(delta, 0.1));
    const ring = ringRef.current;
    if (ring) {
      const pulse = motion.ringPulse ? 0.55 + 0.45 * Math.abs(Math.sin(state.clock.elapsedTime * 3)) : 1;
      ring.scale.setScalar(motion.ringPulse ? 1 + 0.12 * (1 - pulse) : 1);
    }
  });

  const name = employee.name;
  // Name + status on hover/selection, during live progress, or when the hero needs the owner.
  const showLabel = hovered || selected || !!progressLabel || employee.status === "waiting_for_owner" || employee.status === "blocked";
  const reason = visual.reasonTooltip ? (task?.stateReason ?? "blocked") : null;
  return (
    <group position={[slot.seat.x, 0, slot.seat.z]}>
      <primitive object={obj} rotation={[0, CHARACTER_ROT_Y, 0]} scale={1.42} />
      <group ref={ringRef} position={[0, 0.035, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <mesh>
          <ringGeometry args={[0.29, 0.309, 32]} />
          <meshBasicMaterial color={visual.ring} />
        </mesh>
        {(selected || hovered) && (
          <>
            <mesh>
              <ringGeometry args={[0.365, 0.384, 8]} />
              <meshBasicMaterial color="#dbb779" />
            </mesh>
            {[0, 1, 2, 3].map((i) => (
              <mesh key={i} position={[0.375 * Math.cos(i * Math.PI / 2), 0.375 * Math.sin(i * Math.PI / 2), 0.003]}>
                <circleGeometry args={[0.039, 4]} />
                <meshBasicMaterial color="#f4ddb1" />
              </mesh>
            ))}
          </>
        )}
      </group>
      {/* click/hover target: an invisible cylinder is easier to hit than the skinned mesh */}
      <mesh
        position={[0, 0.36, 0]}
        onClick={(e) => (e.stopPropagation(), onSelect(employee.id))}
        onPointerOver={(e) => (e.stopPropagation(), onHover(employee.id), (document.body.style.cursor = "pointer"))}
        onPointerOut={() => (onHover(null), (document.body.style.cursor = ""))}
      >
        <cylinderGeometry args={[0.29, 0.29, 0.94, 12]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </mesh>
      <Html portal={portal} position={[0, 1.02, 0]} center zIndexRange={[40, 20]} style={{ pointerEvents: "none" }}>
        <div className="flex flex-col items-center gap-0.5 whitespace-nowrap text-[11px]">
          {visual.bubble === "dots" && (
            <div className="rounded-full border border-sky-300 bg-slate-950 px-2 font-medium text-sky-200" data-testid={`bubble-${name}`} aria-hidden>
              …
            </div>
          )}
          {visual.bubble === "task" && task && (
            <div className="max-w-[150px] truncate rounded border border-emerald-500 bg-slate-950 px-2 py-1 text-slate-100" data-testid={`bubble-${name}`}>
              {task.title}
            </div>
          )}
          {visual.badge === "alert" && (
            <button
              type="button"
              className="pointer-events-auto flex h-5 w-5 items-center justify-center rounded-full border border-amber-200 bg-amber-300 font-semibold text-slate-950"
              style={{ pointerEvents: "auto" }}
              data-testid={`badge-${name}`}
              aria-label={`${name} is waiting for you: open the Owner Inbox`}
              title="Waiting for you: open the Owner Inbox"
              onClick={() => onOpenInbox(employee.id)}
            >
              !
            </button>
          )}
          {visual.badge === "check" && (
            <div className="flex h-4 w-4 items-center justify-center rounded-full border border-emerald-300/60 bg-[#284538] font-semibold text-emerald-100" data-testid={`badge-${name}`} aria-hidden>
              ✓
            </div>
          )}
          {reason && (
            <div className="group relative" style={{ pointerEvents: "auto" }}>
              <div className="rounded border border-red-400/60 bg-slate-950 px-2 font-medium text-red-200" data-testid={`blocked-${name}`} title={reason} role="note" aria-label={`${name} is blocked: ${reason}`}>
                Blocked
              </div>
              <div role="tooltip" className="absolute left-1/2 top-full z-10 mt-0.5 hidden w-max max-w-[220px] -translate-x-1/2 whitespace-normal rounded bg-slate-900 px-1.5 py-0.5 text-slate-100 shadow group-hover:block">
                {reason}
              </div>
            </div>
          )}
        </div>
      </Html>
      {/* zero-size marker at the body centre (tests click the canvas here) */}
      <Html portal={portal} position={[0, 0.36, 0]} center zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
        <span data-testid={`anchor-${name}`} className="block h-px w-px" />
      </Html>
      {showLabel && (
        <Html portal={portal} position={[0, -0.12, 0.3]} center zIndexRange={[50, 40]} style={{ pointerEvents: "none" }}>
          <div style={{ marginTop: labelLift(slot) }} className="whitespace-nowrap rounded bg-slate-900/90 px-1.5 text-[11px] font-bold text-white" data-testid={`label-${name}`}>
            {name} <span style={{ color: visual.ring }}>· {visual.text}</span>
            {progressLabel && <div className="w-max max-w-[200px] whitespace-normal font-normal text-slate-200" data-testid={`progress-${name}`}>{progressLabel}</div>}
          </div>
        </Html>
      )}
    </group>
  );
}

/** Re-render on store updates; while anything animates, tick at a low, pixel-art-ish rate. */
function Invalidator({ deps, animated, fps }: { deps: unknown[]; animated: boolean; fps: number }) {
  const invalidate = useThree((s) => s.invalidate);
  useEffect(() => {
    invalidate();
  }, [invalidate, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!animated) return;
    const id = setInterval(() => {
      if (!document.hidden) invalidate();
    }, 1000 / fps);
    return () => clearInterval(id);
  }, [animated, fps, invalidate]);
  return null;
}

function currentTask(e: Employee, tasks: Task[]): Task | undefined {
  const mine = tasks.filter((t) => t.assigneeId === e.id);
  if (e.status === "blocked") return mine.find((t) => t.state === "blocked");
  return mine.find((t) => t.state === "running" || t.state === "claimed") ?? (e.status === "done" ? [...mine].reverse().find((t) => t.state === "done") : undefined);
}

/**
 * Frames the room (pure `focusCamera`) for the current canvas size and drawer inset, and applies the
 * owner's wheel zoom on top. Re-fits whenever the canvas, the inset or the selected employee changes.
 */
function CameraRig({ room, insetRight, shell, focus, userZoom, onFit }: { room: Room; insetRight: number; shell: Insets; focus: { x: number; z: number } | null; userZoom: number | null; onFit: (zoom: number) => void }) {
  const getState = useThree((s) => s.get);
  const width = useThree((s) => s.size.width);
  const height = useThree((s) => s.size.height);
  const invalidate = useThree((s) => s.invalidate);
  const vp = useMemo(() => ({ width, height, insetRight, shell }), [width, height, insetRight, shell]);
  const fit = useMemo(() => focusCamera(room, vp, focus), [room, vp, focus]);
  useLayoutEffect(() => onFit(fit.zoom), [fit.zoom, vp, onFit]);
  useLayoutEffect(() => {
    const zoom = userZoom ?? fit.zoom;
    // keep the room centred in the free area at any zoom: the shift is a fixed number of pixels
    const off = freeAreaOffset(vp);
    const scale = 1 / zoom - 1 / fit.zoom;
    const [kr, ku] = [-off.x * scale, off.y * scale];
    const t = { x: fit.target.x + ISO_RIGHT.x * kr + ISO_UP.x * ku, y: fit.target.y + ISO_RIGHT.y * kr + ISO_UP.y * ku, z: fit.target.z + ISO_RIGHT.z * kr + ISO_UP.z * ku };
    const camera = getState().camera; // the default orthographic camera (Canvas `orthographic`)
    camera.position.set(...isoCameraPosition(t, 40));
    camera.lookAt(t.x, t.y, t.z);
    camera.zoom = zoom;
    camera.near = 0.1;
    camera.far = 200;
    camera.updateProjectionMatrix();
    invalidate();
  }, [getState, fit, userZoom, vp, invalidate]);
  return null;
}

export default function IsoHall(props: IsoHallProps) {
  const [fitZoom, setFitZoom] = useState<number | null>(null);
  const [userZoom, setUserZoom] = useState<number | null>(null);
  const fitRef = useRef<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  // drei <Html> appends its element to `portal.current` if given, else to `events.connected`, else to the
  // canvas' parent. R3F only sets `events.connected` after the first scene commit, so an Html mounted in
  // that commit sees its target change once; drei then unmounts its ReactDOM root *during* a render
  // ("Attempted to synchronously unmount a root while React was already rendering") and creates a new
  // root on the same element. The old root's deferred commit clears the element, so one label stays empty.
  // A stable overlay element as the portal target keeps the target constant from the first mount.
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null);
  const portal = useMemo(() => ({ current: overlay as HTMLElement }), [overlay]);
  const plan = useMemo(() => hallPlan(props.employees.length), [props.employees.length]);
  const seats = useMemo(() => assignStations(props.employees, plan), [props.employees, plan]);
  const visuals = props.employees.map((e) => visualFor(e.status));
  const selectedIndex = props.employees.findIndex((e) => e.id === props.selectedId);
  const focus = selectedIndex >= 0 ? (plan.stations[seats[selectedIndex]!]?.seat ?? null) : null;
  const animated = !props.reducedMotion && visuals.some((v) => motionFor(v, false).animated);
  const zoom = userZoom ?? fitZoom;
  const bounds = zoomBounds(fitZoom ?? Number.NaN);

  const onFit = useCallback((z: number) => {
    fitRef.current = z;
    setFitZoom(z);
    setUserZoom(null); // canvas resized or drawer toggled: show the whole room again
  }, []);

  // wheel zoom, clamped relative to the fitted zoom; no orbit controls
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const fit = fitRef.current;
      if (fit === null) return;
      setUserZoom((z) => clampZoom(z ?? fit, ev.deltaY, zoomBounds(fit)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div
      ref={wrapRef}
      className={`relative h-full w-full ${props.pixel ? "pixel" : ""}`}
      data-testid="hall-canvas"
      data-pixel={props.pixel}
      data-zoom={zoom?.toFixed(1) ?? ""}
      data-zoom-min={bounds.min.toFixed(1)}
      data-zoom-max={bounds.max.toFixed(1)}
      data-stations={plan.stations.length}
    >
      <Canvas
        key={props.pixel ? "pixel" : "smooth"}
        orthographic
        shadows
        flat
        frameloop="demand"
        dpr={props.pixel ? 1 / 3 : [1, 2]}
        gl={{ antialias: !props.pixel, preserveDrawingBuffer: true }}
        onPointerMissed={() => props.onHover(null)}
        aria-label="Isometric celestial guild hall"
        role="img"
      >
        <color attach="background" args={["#151417"]} />
        <CameraRig room={plan.room} insetRight={props.insetRight} shell={props.shell} focus={focus} userZoom={userZoom} onFit={onFit} />
        <ambientLight intensity={0.43} />
        <hemisphereLight args={["#fff1d8", "#58515e", 1.65]} />
        <directionalLight
          castShadow
          position={[plan.room.w + 3, 10, plan.room.d - 2]}
          color="#ffebcd"
          intensity={2.35}
          shadow-mapSize={[1024, 1024]}
          shadow-camera-left={-12}
          shadow-camera-right={12}
          shadow-camera-top={12}
          shadow-camera-bottom={-12}
          shadow-camera-far={30}
          shadow-normalBias={0.025}
        />
        <directionalLight position={[-4, 6, plan.room.d + 4]} color="#d7e4ff" intensity={0.65} />
        <GuildHall plan={plan} />
        <Suspense fallback={null}>
          {overlay &&
            props.employees.map((e, i) => (
              <Character
                key={e.id}
                index={i}
                slot={plan.stations[seats[i]!]!}
                portal={portal}
                employee={e}
                visual={visuals[i]!}
                task={currentTask(e, props.tasks)}
                progressLabel={props.activeProgress.get(e.id)}
                selected={props.selectedId === e.id}
                hovered={props.hoveredId === e.id}
                reducedMotion={props.reducedMotion}
                onSelect={props.onSelect}
                onHover={props.onHover}
                onOpenInbox={props.onOpenInbox}
              />
            ))}
        </Suspense>
        <Invalidator deps={[props.employees, props.tasks, props.selectedId, props.hoveredId, zoom, props.reducedMotion, overlay]} animated={animated} fps={props.pixel ? 12 : 30} />
      </Canvas>
      {/* stable parent for every drei <Html> label (same origin and size as the canvas) */}
      <div ref={setOverlay} className="pointer-events-none absolute inset-0 overflow-hidden" data-testid="hall-labels" />
    </div>
  );
}
