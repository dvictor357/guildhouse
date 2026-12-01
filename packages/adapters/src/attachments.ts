// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Image attachments (M2). Images only ever go to a transport that keeps prompts on this machine; every other adapter
// refuses a turn that carries one, so a misrouted image fails loudly instead of leaving the machine.
import { createHash } from "node:crypto";
import { imageSize, type ImageSize } from "@covenant-hq/core";
import { AdapterError, type ImageAttachment, type RunRequest } from "./types.js";

/**
 * Prompt tokens charged per image slice before a run. MiniCPM-V (the model the local transport is used with) cuts an
 * image into up to IMAGE_MAX_SLICES slices of about 448x448 pixels plus one overview, and each costs the same. Measured
 * with the 4x projector on llama.cpp build 12359 (M4 logs): 1270 tokens for a 900x651 form (5 pieces), 1023 for its
 * 900x352 strip (4), 2541 at 1800x1302 (10) and 2294 for that strip (9), about 254 a piece. The 16x projector uses about
 * 66 a piece, so this overestimates there, which is the safe side for a token cap. Reported usage replaces it after.
 */
export const IMAGE_TOKENS_PER_SLICE = 256;
/** Largest grid MiniCPM-V cuts an image into (`max_slice_nums`). */
export const IMAGE_MAX_SLICES = 9;
/** The side of the square a slice is scaled to fit (`scale_resolution`). */
export const IMAGE_SLICE_SIDE = 448;
/** The charge when an image's size cannot be read: the largest grid plus the overview. */
export const IMAGE_TOKEN_CEILING = (IMAGE_MAX_SLICES + 1) * IMAGE_TOKENS_PER_SLICE;

/**
 * How many pieces MiniCPM-V encodes for an image this size on llama.cpp: 1 when neither side is over 448, else the
 * overview plus a grid of cols x rows slices. The grid follows llama.cpp's `get_best_grid` (llava-uhd): slice counts
 * of multiple-1, multiple and multiple+1 with multiple = ceil(area / 448²) capped at IMAGE_MAX_SLICES, never 1, and of
 * those the grid whose shape is closest to the image's in log aspect ratio. A thin strip of small area with a side over
 * 448 is charged as a 2x1 grid, 3 pieces (768). Measured at the code freeze: a 980x203 strip (the scan form in 4 strips)
 * cost 289 tokens, so the charge is high there; charging it as one piece (256) would have been under. Over is the safe
 * side for a cap.
 */
export function imageSlices(size: ImageSize): number {
  if (size.width <= IMAGE_SLICE_SIDE && size.height <= IMAGE_SLICE_SIDE) return 1;
  const ratio = (size.width * size.height) / (IMAGE_SLICE_SIDE * IMAGE_SLICE_SIDE);
  const multiple = Math.min(Math.ceil(ratio), IMAGE_MAX_SLICES);
  const logAspect = Math.log(size.width / size.height);
  let best = { slices: 1, error: Infinity };
  for (const n of [multiple - 1, multiple, multiple + 1]) {
    if (n < 2 || n > IMAGE_MAX_SLICES) continue;
    for (let cols = 1; cols <= n; cols++) {
      if (n % cols) continue;
      const error = Math.abs(logAspect - Math.log(cols / (n / cols)));
      if (error < best.error) best = { slices: n, error };
    }
  }
  return best.slices + 1;
}

/** Prompt tokens to charge for one image of this size before a run; IMAGE_TOKEN_CEILING when its size is unknown. */
export const estimateImageTokens = (size: ImageSize | null): number => (size ? imageSlices(size) * IMAGE_TOKENS_PER_SLICE : IMAGE_TOKEN_CEILING);

export function imageAttachment(meta: Omit<ImageAttachment, "kind" | "data">, data: Uint8Array): ImageAttachment {
  const a = { kind: "image" as const, label: meta.label, mediaType: meta.mediaType, sha256: meta.sha256, bytes: meta.bytes };
  return Object.defineProperty(a, "data", { value: data, enumerable: false, writable: false }) as ImageAttachment;
}

/** Label, hash prefix and size: all a log line, event or error may say about an image. */
export const describeAttachment = (a: Pick<ImageAttachment, "label" | "sha256" | "bytes">): string => `"${a.label}" (sha256 ${a.sha256.slice(0, 12)}…, ${a.bytes} bytes)`;

/** For adapters that send prompts off this machine: a turn with images is refused before anything is sent. */
export function refuseAttachments(req: RunRequest, adapterId: string): void {
  if (!req.attachments?.length) return;
  throw new AdapterError("logic", `the ${adapterId} transport sends prompts off this machine, so it refuses image inputs (${req.attachments.map(describeAttachment).join(", ")}). Images only go to the local transport.`);
}

/** The bytes still are what the host checked. Throws (naming only the hash) if not. */
export function assertAttachmentIntact(a: ImageAttachment): void {
  const sha = createHash("sha256").update(a.data).digest("hex");
  if (sha !== a.sha256 || a.data.byteLength !== a.bytes) throw new AdapterError("logic", `image input ${describeAttachment(a)} does not match its hash; nothing was sent`);
}

/** The estimate for the images a turn really carries, read from their own headers. */
export const attachmentTokens = (attachments: readonly ImageAttachment[]): number => attachments.reduce((n, a) => n + estimateImageTokens(imageSize(a.data)), 0);

export const imageDataUrl = (a: ImageAttachment): string => `data:${a.mediaType};base64,${Buffer.from(a.data.buffer, a.data.byteOffset, a.data.byteLength).toString("base64")}`;
