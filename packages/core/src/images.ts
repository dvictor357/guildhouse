// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Image inputs (M2): a scanned form a quest carries to a local vision model. The type is read from the file's first
// bytes, never taken from a name or a declared header alone. Only three raster types are accepted; SVG, being a document
// that can carry script, is not an image here. Pure functions: the browser uses them too.

export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** Largest image a quest can carry, in bytes (raw, before base64). */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Images per quest. Four at the cap is 16 MiB raw, about 21.4 MiB as base64 in one request. */
export const MAX_IMAGE_INPUTS = 4;

const startsWith = (b: Uint8Array, sig: readonly number[], at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);

/** The type the bytes really are, or null when they are not a PNG, JPEG or WebP. */
export function detectImageType(bytes: Uint8Array): ImageMediaType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // RIFF <size> WEBP
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

export const isImageMediaType = (v: string): v is ImageMediaType => (IMAGE_MEDIA_TYPES as readonly string[]).includes(v);

export interface ImageSize {
  width: number;
  height: number;
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);

/**
 * Width and height from the image's own header (PNG IHDR, the JPEG frame header, WebP VP8/VP8L/VP8X), or null when the
 * bytes do not say. Only headers are read; nothing is decoded.
 */
export function imageSize(bytes: Uint8Array): ImageSize | null {
  const type = detectImageType(bytes);
  const ok = (width: number, height: number): ImageSize | null => (width > 0 && height > 0 ? { width, height } : null);
  if (type === "image/png") {
    if (bytes.length < 24 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return ok(v.getUint32(16), v.getUint32(20));
  }
  if (type === "image/jpeg") {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1]!;
      if (marker === 0xff) {
        i++; // fill byte
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2; // no length field
        continue;
      }
      // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok(u16be(bytes, i + 7), u16be(bytes, i + 5));
      if (marker === 0xd9 || marker === 0xda) return null; // end of image or start of scan before any frame header
      i += 2 + u16be(bytes, i + 2);
    }
    return null;
  }
  if (type === "image/webp") {
    if (bytes.length < 30) return null;
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8 ") return ok((bytes[26]! | (bytes[27]! << 8)) & 0x3fff, (bytes[28]! | (bytes[29]! << 8)) & 0x3fff);
    if (chunk === "VP8L") {
      const [b0, b1, b2, b3] = [bytes[21]!, bytes[22]!, bytes[23]!, bytes[24]!];
      return ok(1 + (b0 | ((b1 & 0x3f) << 8)), 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)));
    }
    if (chunk === "VP8X") return ok(1 + u24le(bytes, 24), 1 + u24le(bytes, 27));
  }
  return null;
}
