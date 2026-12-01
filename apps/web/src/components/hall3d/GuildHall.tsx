// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor

import type { HallPlan } from "@covenant-hq/hall";
import { useEffect, useMemo } from "react";
import { BoxGeometry, Color, CylinderGeometry, ExtrudeGeometry, OctahedronGeometry, Shape, TorusGeometry, type BufferGeometry } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const brass = "#aa824c";
const gilt = "#d9b477";
const wood = "#704a34";
const darkWood = "#3f2d26";
const stone = "#807c72";
const cutStone = "#999081";
const cloth = "#642f2e";
const vellum = "#dccc96";
const tileColors = ["#686460", "#75706a", "#746d62", "#615e5b", "#80766a"];
const glass = ["#356d78", "#558c8f", "#9ab0a0", "#c6ae75"];

function hallGeometry({ room: { w, d }, door, placements }: HallPlan) {
  const parts: BufferGeometry[] = [];
  let yaw = 0;
  let originX = 0;
  let originZ = 0;

  function add(geometry: BufferGeometry, color: string, x: number, y: number, z: number) {
    geometry.translate(x, y, z).rotateY(yaw).translate(originX, 0, originZ);
    const rgb = new Color(color);
    const colors = geometry.getAttribute("position").clone();
    for (let i = 0; i < colors.count; i++) colors.setXYZ(i, rgb.r, rgb.g, rgb.b);
    geometry.setAttribute("color", colors);
    const indexed = geometry.index ? geometry.toNonIndexed() : geometry;
    if (indexed !== geometry) geometry.dispose();
    parts.push(indexed);
  }

  function box(x: number, y: number, z: number, a: number, b: number, c: number, color: string, angle = 0) {
    add(new BoxGeometry(a, b, c).rotateY(angle), color, x, y, z);
  }

  function ring(x: number, y: number, z: number, radius: number, width: number, color: string, rx = 0, ry = 0) {
    add(new TorusGeometry(radius, width, 5, 32).rotateX(rx).rotateY(ry), color, x, y, z);
  }

  function band(ax: number, ay: number, bx: number, by: number, z: number, width: number, depth: number, color: string) {
    const length = Math.hypot(bx - ax, by - ay);
    add(new BoxGeometry(length, width, depth).rotateZ(Math.atan2(by - ay, bx - ax)), color, (ax + bx) / 2, (ay + by) / 2, z);
  }

  function panel(points: readonly (readonly [number, number])[], depth: number, color: string, x: number, y: number, z: number) {
    const shape = new Shape();
    points.forEach(([px, py], i) => i === 0 ? shape.moveTo(px, py) : shape.lineTo(px, py));
    shape.closePath();
    add(new ExtrudeGeometry(shape, { depth, bevelEnabled: false }), color, x, y, z);
  }

  function lantern(x: number, y: number, z: number) {
    box(x, y, z, 0.22, 0.07, 0.22, darkWood);
    box(x, y + 0.13, z, 0.12, 0.21, 0.12, "#ffcc79");
    for (const dx of [-0.08, 0.08]) {
      for (const dz of [-0.08, 0.08]) box(x + dx, y + 0.13, z + dz, 0.023, 0.22, 0.023, brass);
    }
    add(new CylinderGeometry(0.044, 0.155, 0.087, 4).rotateY(Math.PI / 4), darkWood, x, y + 0.28, z);
    ring(x, y + 0.345, z, 0.035, 0.008, brass);
  }

  // Build the cutaway foundation, inset flagstone and framed runner.
  add(new BoxGeometry(w, 0.26, d), "#4e4842", w / 2, -0.147, d / 2);
  box(w / 2, -0.24, d / 2, w, 0.038, d, "#675b4d");
  for (let x = 0; x < w * 2; x++) {
    for (let z = 0; z < d * 2; z++) {
      box((x + 0.5) / 2, -0.025, (z + 0.5) / 2, 0.483, 0.05, 0.483, tileColors[(x * 17 + z * 31 + x * z) % tileColors.length]!);
    }
  }
  const mid = w / 2;
  box(mid, 0.011, 3.46, 1.2, 0.013, 6.08, cloth);
  for (const x of [mid - 0.55, mid + 0.55]) box(x, 0.019, 3.46, 0.025, 0.005, 6.0, brass);
  box(mid, 0.013, 5.82, 3.25, 0.018, 1.91, cloth);
  for (const x of [mid - 1.55, mid + 1.55]) box(x, 0.024, 5.82, 0.03, 0.008, 1.78, gilt);
  for (const z of [4.93, 6.71]) box(mid, 0.024, z, 3.12, 0.008, 0.03, gilt);

  function bay(x: number, span: number, kind: "window" | "door" | "banner") {
    const isDoor = kind === "door";
    const sill = isDoor ? 0.035 : 0.62;
    const shoulder = isDoor ? 1.55 : 1.52;
    const tip = isDoor ? 2.34 : 2.26;
    const jamb = span * (isDoor ? 0.37 : 0.29);
    const arch = [
      [-jamb, sill], [-jamb, shoulder], [-jamb * 0.84, shoulder + (tip - shoulder) * 0.41],
      [-jamb * 0.49, shoulder + (tip - shoulder) * 0.74], [0, tip],
      [jamb * 0.49, shoulder + (tip - shoulder) * 0.74], [jamb * 0.84, shoulder + (tip - shoulder) * 0.41],
      [jamb, shoulder], [jamb, sill],
    ] as const;

    box(x, 1.19, 0.075, span - 0.014, 2.38, 0.15, stone);
    for (let row = 0; row < 7; row++) {
      const y = 0.19 + row * 0.336;
      box(x, y, 0.156, span - 0.025, 0.016, 0.017, "#6b655c");
      for (const dx of (row % 2 ? [-0.36, 0.29] : [-0.62, 0.55])) {
        box(x + dx * span / 2, y - 0.16, 0.157, 0.016, 0.31, 0.016, "#6b655c");
      }
    }

    if (kind === "banner") {
      panel([[-0.32, 0], [-0.32, 1.02], [0.32, 1.02], [0.32, 0], [0, -0.23]], 0.028, cloth, x, 0.82, 0.222);
      box(x, 1.88, 0.25, 0.83, 0.052, 0.057, brass);
      ring(x, 1.38, 0.261, 0.18, 0.016, gilt);
      add(new OctahedronGeometry(0.13).scale(0.53, 1.5, 0.25), gilt, x, 1.38, 0.264);
    } else {
      panel(arch, 0.05, isDoor ? darkWood : "#213f47", x, 0, 0.178);
      for (let i = 0; i < arch.length - 1; i++) {
        const [ax, ay] = arch[i]!;
        const [bx, by] = arch[i + 1]!;
        band(x + ax, ay, x + bx, by, 0.234, 0.108, 0.18, cutStone);
      }
      if (isDoor) {
        for (let slat = -4; slat <= 4; slat++) box(x + slat * jamb / 5, 0.79, 0.235, 0.018, 1.45, 0.014, "#553b2c");
        for (const y of [0.46, 1.11]) box(x, y, 0.26, jamb * 1.8, 0.045, 0.018, "#251f1d");
        ring(x - 0.11, 0.85, 0.277, 0.065, 0.012, brass);
        ring(x + 0.11, 0.85, 0.277, 0.065, 0.012, brass);
        add(new OctahedronGeometry(0.15).scale(0.65, 1.05, 0.25), gilt, x, 1.86, 0.26);
      } else {
        const center = 1.42;
        const edge = jamb - 0.065;
        for (let i = 0; i < 4; i++) {
          const left = -edge + i * edge / 2 + 0.018;
          const right = left + edge / 2 - 0.035;
          panel([[left, 0.76], [right, 0.76], [right, 1.53], [(left + right) / 2, 1.78], [left, 1.53]], 0.01, glass[i]!, x, 0, 0.235);
        }
        ring(x, center + 0.44, 0.253, Math.min(0.137, edge / 2), 0.016, gilt);
        band(x - edge, center, x + edge, center, 0.253, 0.035, 0.018, cutStone);
        box(x, sill - 0.015, 0.25, jamb * 2 + 0.23, 0.095, 0.26, cutStone);
      }
    }
    box(x + span / 2 - 0.055, 1.18, 0.18, 0.12, 2.36, 0.22, cutStone);
    box(x, 2.41, 0.1, span - 0.016, 0.11, 0.24, cutStone);
    box(x, 2.05, 0.069, span - 0.015, 0.048, 0.14, "#716355");
    box(x, 0.21, 0.166, span - 0.022, 0.087, 0.13, "#756858");
  }

  const backSpan = w / (w === 6 ? 3 : 5);
  for (let x = backSpan / 2; x < w; x += backSpan) bay(x, backSpan, Math.abs(x - door.x) < 0.01 ? "door" : "window");
  yaw = Math.PI / 2;
  originZ = d;
  for (let i = 0; i < 4; i++) bay((i + 0.5) * d / 4, d / 4, i % 2 === 0 ? "banner" : "window");
  yaw = 0;
  originZ = 0;

  function table(width: number, depth: number, height: number) {
    box(0, height, 0, width, 0.095, depth, wood);
    box(0, height - 0.07, 0, width - 0.08, 0.065, depth - 0.065, darkWood);
    for (const x of [-(width / 2 - 0.12), width / 2 - 0.12]) {
      for (const z of [-(depth / 2 - 0.1), depth / 2 - 0.1]) box(x, height / 2, z, 0.085, height, 0.085, darkWood);
    }
  }

  function book(x: number, y: number, z: number, cover: string, angle = 0) {
    box(x, y, z, 0.215, 0.045, 0.27, cover, angle);
    box(x, y + 0.023, z, 0.182, 0.012, 0.235, vellum, angle);
  }

  for (const { model, x, z, rotY } of placements) {
    yaw = rotY ?? 0;
    originX = x;
    originZ = z;
    switch (model) {
      case "mapTable":
        table(2.7, 1.02, 0.61);
        box(0, 0.662, 0, 1.99, 0.016, 0.83, "#274952");
        for (const px of [-0.98, 0.98]) box(px, 0.678, 0, 0.018, 0.008, 0.79, gilt);
        for (const pz of [-0.39, 0.39]) box(0, 0.678, pz, 1.95, 0.008, 0.018, gilt);
        for (const px of [-0.52, 0.52]) ring(px, 0.677, 0, 0.27, 0.009, brass, -Math.PI / 2);
        ring(0, 0.677, 0, 0.315, 0.012, gilt, -Math.PI / 2);
        ring(0, 0.677, 0, 0.22, 0.006, brass, -Math.PI / 2);
        for (let i = 0; i < 12; i++) {
          const angle = Math.PI * i / 6;
          const radius = i % 2 === 0 ? 0.29 : 0.16;
          add(new OctahedronGeometry(i % 3 === 0 ? 0.033 : 0.018).scale(1, 0.29, 1), vellum, Math.cos(angle) * radius, 0.686, Math.sin(angle) * radius);
        }
        book(-1.16, 0.69, -0.19, cloth, 0.21);
        lantern(1.15, 0.69, 0.22);
        break;
      case "questboard":
        box(0, 0.81, 0, 1.37, 0.98, 0.12, darkWood);
        box(0, 0.81, 0.07, 1.27, 0.86, 0.045, wood);
        for (const px of [-0.62, 0.62]) box(px, 0.62, 0, 0.1, 1.25, 0.13, darkWood);
        box(0, 1.34, 0.02, 1.51, 0.12, 0.21, brass);
        for (let i = 0; i < 6; i++) {
          const px = (i % 3 - 1) * 0.36;
          const py = 0.59 + Math.floor(i / 3) * 0.38;
          box(px, py, 0.102, 0.25, 0.31, 0.018, i % 2 ? vellum : "#bfab7f");
          for (let j = 0; j < 3; j++) box(px - 0.015, py + 0.064 - j * 0.058, 0.113, 0.145 - j * 0.021, 0.013, 0.008, "#78624d");
          add(new OctahedronGeometry(0.041).scale(1, 1, 0.3), cloth, px + 0.064, py - 0.088, 0.116);
        }
        break;
      case "armillary":
        add(new CylinderGeometry(0.25, 0.31, 0.1, 8), cutStone, 0, 0.05, 0);
        add(new CylinderGeometry(0.09, 0.19, 0.48, 8), stone, 0, 0.33, 0);
        add(new CylinderGeometry(0.23, 0.11, 0.1, 8), brass, 0, 0.59, 0);
        ring(0, 0.96, 0, 0.34, 0.023, gilt, 0.24, 0.35);
        ring(0, 0.96, 0, 0.31, 0.02, brass, 1.05, -0.3);
        ring(0, 0.96, 0, 0.27, 0.016, gilt, -0.72, 0.12);
        add(new OctahedronGeometry(0.115), "#9db6ad", 0, 0.96, 0);
        break;
      case "archive":
        box(0, 0.65, -0.1, 1.45, 1.2, 0.105, darkWood);
        for (const px of [-0.69, 0.69]) box(px, 0.65, 0, 0.1, 1.3, 0.36, wood);
        for (const y of [0.1, 0.47, 0.84, 1.23]) box(0, y, 0, 1.48, 0.068, 0.4, wood);
        for (let i = 0; i < 7; i++) {
          for (const y of [0.65, 1.01]) {
            const h = 0.16 + (i % 3) * 0.041;
            box(i * 0.16 - 0.51, y + h / 2 - 0.145, 0.026, 0.094, h, 0.21, i % 3 === 1 ? cloth : i % 3 === 2 ? "#345051" : "#89684b");
            box(i * 0.16 - 0.51, y + h - 0.19, 0.135, 0.08, 0.019, 0.01, brass);
          }
        }
        break;
      case "lantern":
        add(new CylinderGeometry(0.105, 0.19, 0.55, 8), stone, 0, 0.275, 0);
        lantern(0, 0.57, 0);
        break;
      case "lectern":
        add(new CylinderGeometry(0.08, 0.19, 0.45, 6), darkWood, 0, 0.23, 0);
        add(new BoxGeometry(0.58, 0.078, 0.38).rotateX(-0.37), wood, 0, 0.49, 0);
        add(new BoxGeometry(0.39, 0.026, 0.27).rotateX(-0.37), vellum, 0, 0.544, -0.02);
        add(new BoxGeometry(0.012, 0.009, 0.27).rotateX(-0.37), brass, 0, 0.559, -0.02);
        break;
      case "archiveTable":
        table(0.73, 0.43, 0.41);
        book(-0.18, 0.5, -0.016, cloth, 0.12);
        book(-0.19, 0.55, -0.016, "#3c5558", -0.08);
        add(new CylinderGeometry(0.047, 0.047, 0.29, 8).rotateZ(Math.PI / 2), vellum, 0.17, 0.5, 0.018);
        break;
    }
  }

  const geometry = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return geometry;
}

export function GuildHall({ plan }: { plan: HallPlan }) {
  const geometry = useMemo(() => hallGeometry(plan), [plan]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <mesh geometry={geometry} castShadow receiveShadow>
      <meshStandardMaterial vertexColors roughness={0.86} />
    </mesh>
  );
}
