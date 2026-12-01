// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Animation clip names in Kenney Mini Characters 1 (v1.0, CC0). Printed from the GLB JSON chunk of
// every `Models/GLB format/character-*.glb` in the pack (all 12 have this exact list, in this order).
// Do not add names here that are not in the files: the status mapping falls back to `idle` when a
// wanted clip is missing, and that fallback must stay honest.
export const MINI_CHARACTER_CLIPS = [
  "static",
  "idle",
  "walk",
  "sprint",
  "jump",
  "fall",
  "crouch",
  "sit",
  "drive",
  "die",
  "pick-up",
  "emote-yes",
  "emote-no",
  "holding-right",
  "holding-left",
  "holding-both",
  "holding-right-shoot",
  "holding-left-shoot",
  "holding-both-shoot",
  "attack-melee-right",
  "attack-melee-left",
  "attack-kick-right",
  "attack-kick-left",
  "interact-right",
  "interact-left",
  "wheelchair-sit",
  "wheelchair-look-left",
  "wheelchair-look-right",
  "wheelchair-move-forward",
  "wheelchair-move-back",
  "wheelchair-move-left",
  "wheelchair-move-right",
] as const;

/** CC0 rig reused for the original Celestial models. */
export const CELESTIAL_RIG_FILE = "celestial-rig.glb";
