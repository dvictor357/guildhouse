// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor

import { BoxGeometry, Color, CylinderGeometry, Mesh, MeshStandardMaterial, OctahedronGeometry, SphereGeometry, TorusGeometry, type BufferGeometry, type Object3D } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const bronze = "#c29a5c";
const linen = "#ddd6ba";
const obsidian = "#282d34";
const pearl = "#f1e7ca";

/** Original unisex regalia, fitted to the CC0 Kenney skeleton so status animations still move the costume. */
export function dressCelestial(rig: Object3D, robeColor: string, variant: number) {
  rig.traverse((child) => {
    if (child.type === "SkinnedMesh") child.visible = false;
  });

  const robe = new Color(robeColor).lerp(new Color("#647376"), 0.28);
  const lining = robe.clone().multiplyScalar(0.52);
  const material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.74 });
  const parts = new Map<string, BufferGeometry[]>();

  function piece(bone: string, geometry: BufferGeometry, color: Color | string, x: number, y: number, z: number) {
    const rgb = new Color(color);
    geometry.translate(x, y, z);
    geometry.setAttribute("color", geometry.getAttribute("position").clone());
    const colors = geometry.getAttribute("color");
    for (let i = 0; i < colors.count; i++) colors.setXYZ(i, rgb.r, rgb.g, rgb.b);
    const batch = parts.get(bone) ?? [];
    const unindexed = geometry.index ? geometry.toNonIndexed() : geometry;
    if (unindexed !== geometry) geometry.dispose();
    batch.push(unindexed);
    parts.set(bone, batch);
  }

  const torso = "torso";
  const head = "head";
  piece(torso, new CylinderGeometry(0.117, 0.098, 0.146, 8).scale(1, 1, 0.66).rotateY(Math.PI / 8), robe, 0, 0.067, 0.017);
  piece(torso, new CylinderGeometry(0.083, 0.148, 0.16, 8).scale(1, 1, 0.69).rotateY(Math.PI / 8), lining, 0, -0.018, 0.018);
  piece(torso, new CylinderGeometry(0.085, 0.085, 0.021, 8).scale(1.18, 1, 0.83), bronze, 0, 0.018, 0.019);
  piece(torso, new BoxGeometry(0.07, 0.125, 0.014), linen, 0, 0.059, 0.083);
  piece(torso, new OctahedronGeometry(0.033).scale(1, 1.2, 0.34), bronze, 0, 0.092, 0.096);
  piece(torso, new CylinderGeometry(0.107, 0.065, 0.04, 8).scale(1, 1, 0.67), linen, 0, 0.124, 0.013);

  for (const side of ["left", "right"]) {
    const sign = side === "left" ? 1 : -1;
    const arm = `arm-${side}`;
    const leg = `leg-${side}`;
    piece(arm, new CylinderGeometry(0.032, 0.028, 0.123, 6), robe, sign * 0.021, -0.043, 0.018);
    piece(arm, new OctahedronGeometry(0.058).scale(1, 0.50, 1.06), bronze, sign * 0.024, 0.013, 0.017);
    piece(arm, new CylinderGeometry(0.032, 0.026, 0.024, 6), linen, sign * 0.021, -0.092, 0.018);
    piece(arm, new SphereGeometry(0.024, 8, 5), obsidian, sign * 0.021, -0.118, 0.018);
    piece(leg, new CylinderGeometry(0.033, 0.028, 0.104, 6), obsidian, 0, -0.104, 0.01);
    piece(leg, new BoxGeometry(0.062, 0.04, 0.095), lining, 0, -0.154, 0.034);
  }

  piece(head, new SphereGeometry(0.094, 12, 8).scale(1, 1.22, 0.89), robe, 0, 0.081, 0.003);
  piece(head, new SphereGeometry(0.073, 8, 6).scale(1, 1.22, 0.46), pearl, 0, 0.072, 0.072);
  piece(head, new BoxGeometry(0.052, 0.011, 0.012), obsidian, -0.023, 0.086, 0.102);
  piece(head, new BoxGeometry(0.052, 0.011, 0.012), obsidian, 0.023, 0.086, 0.102);
  piece(head, new TorusGeometry(0.117, 0.009, 5, variant % 2 === 0 ? 8 : 32), bronze, 0, 0.135, -0.045);
  for (const x of [-0.11, 0, 0.11]) {
    piece(head, new OctahedronGeometry(x === 0 ? 0.034 : 0.022).scale(0.67, 1, 0.7), pearl, x, x === 0 ? 0.261 : 0.177, -0.044);
  }

  const meshes = Array.from(parts, ([bone, geometries]) => {
    const mesh = new Mesh(mergeGeometries(geometries), material);
    geometries.forEach((geometry) => geometry.dispose());
    mesh.castShadow = true;
    rig.getObjectByName(bone)?.add(mesh);
    return mesh;
  });

  return () => {
    meshes.forEach((mesh) => {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    });
    material.dispose();
  };
}
