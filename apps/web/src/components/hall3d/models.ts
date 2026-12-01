// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// GLTF loading for the hall, kept apart from the scene code. Uses three's own GLTFLoader through
// R3F's cached `useLoader` (drei's useGLTF would also pull three-stdlib's GLTFLoader, DRACO and Meshopt
// decoders; the Kenney models need none of them).
import { CELESTIAL_RIG_FILE } from "@covenant-hq/hall";
import { useLoader } from "@react-three/fiber";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";

const BASE = "/assets/kenney";
// One rig drives every original costume. Its skinned meshes are hidden.
export const celestialRigUrl = `${BASE}/mini-characters/${CELESTIAL_RIG_FILE}`;

/** Suspends until the model is loaded; results are cached per URL. */
export const useModel = (url: string): GLTF => useLoader(GLTFLoader, url);

useLoader.preload(GLTFLoader, celestialRigUrl);
