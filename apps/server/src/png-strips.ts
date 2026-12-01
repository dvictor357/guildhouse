// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Horizontal strips of a PNG (M3e tiled extraction). Pure Node (node:zlib), no image library: the host decodes the rows
// it needs, keeps the full width, and re-encodes the strip with filter 0. Only 8-bit, non-interlaced PNGs of colour type
// 0, 2, 3, 4 or 6 are read; anything else is refused with the reason, never guessed at. PLTE and tRNS are kept, every
// other ancillary chunk is dropped (a strip carries pixels only).
import zlib from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** Overlap between neighbouring strips, as a share of the strip height (M3e: ~15%). */
export const STRIP_OVERLAP = 0.15;
/** Largest decoded image a strip is cut from (the image-input cap is 4 MiB compressed; this bounds the inflate). */
const MAX_DECODED_BYTES = 256 * 1024 * 1024;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, crc]);
}

export class PngError extends Error {}

export interface PngInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
}

export function pngInfo(png: Uint8Array): PngInfo {
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (b.length < 33 || !b.subarray(0, 8).equals(SIGNATURE) || b.toString("ascii", 12, 16) !== "IHDR") throw new PngError("not a PNG");
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bitDepth: b[24]!, colorType: b[25]!, interlace: b[28]! };
}

/** Why this PNG cannot be cut into strips, or null when it can. */
export function stripRefusal(png: Uint8Array): string | null {
  let i: PngInfo;
  try {
    i = pngInfo(png);
  } catch (err) {
    return err instanceof Error ? err.message : "not a PNG";
  }
  if (i.bitDepth !== 8) return `a ${i.bitDepth}-bit PNG (only 8-bit PNGs can be cut into strips)`;
  if (i.interlace !== 0) return "an interlaced PNG (only non-interlaced PNGs can be cut into strips)";
  if (!(i.colorType in CHANNELS)) return `a PNG of colour type ${i.colorType}`;
  if (i.width < 1 || i.height < 2 || i.width * CHANNELS[i.colorType]! * i.height > MAX_DECODED_BYTES) return `an image this host does not cut (${i.width}x${i.height})`;
  return null;
}

/**
 * Where `n` full-width strips go on an image `height` rows tall: each `h = round(height / (n - overlap·(n-1)))` rows,
 * strip i starting at `round(i·(1-overlap)·h)` and the last one ending at the bottom row.
 */
export function stripBounds(height: number, n: number, overlap = STRIP_OVERLAP): Array<{ top: number; height: number }> {
  if (!Number.isInteger(n) || n < 1) throw new PngError(`strip count ${n}`);
  if (n === 1) return [{ top: 0, height }];
  const h = Math.min(height, Math.round(height / (n - overlap * (n - 1))));
  return Array.from({ length: n }, (_, i) => ({ top: i === n - 1 ? height - h : Math.round(i * (1 - overlap) * h), height: h }));
}

/** Rows [top, top+height) of `png`, full width, as a new PNG. */
export function cropRows(png: Uint8Array, top: number, height: number): Buffer {
  const refused = stripRefusal(png);
  if (refused) throw new PngError(`cannot cut this image into strips: ${refused}`);
  const src = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  const { width, height: H, colorType } = pngInfo(src);
  if (!Number.isInteger(top) || !Number.isInteger(height) || top < 0 || height < 1 || top + height > H) throw new PngError(`rows ${top}..${top + height} are outside the image (0..${H})`);
  const bpp = CHANNELS[colorType]!;
  const stride = width * bpp;
  const idat: Buffer[] = [];
  const keep: Array<[string, Buffer]> = [];
  for (let off = 8; off + 12 <= src.length; ) {
    const len = src.readUInt32BE(off);
    const type = src.toString("ascii", off + 4, off + 8);
    if (off + 12 + len > src.length) throw new PngError("the PNG is cut short");
    const data = src.subarray(off + 8, off + 8 + len);
    if (type === "IDAT") idat.push(data);
    else if (type === "PLTE" || type === "tRNS") keep.push([type, data]);
    off += 12 + len;
    if (type === "IEND") break;
  }
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * H });
  } catch {
    throw new PngError("the PNG's image data could not be decoded");
  }
  if (raw.length < (stride + 1) * (top + height)) throw new PngError("the PNG's image data is short");
  const out = Buffer.alloc((stride + 1) * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < top + height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at]!;
    if (filter > 4) throw new PngError(`the PNG uses an unknown row filter (${filter})`);
    const line = Buffer.from(raw.subarray(at + 1, at + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp]! : 0;
      const b = prev[x]!;
      const c = x >= bpp ? prev[x - bpp]! : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = (line[x]! + add) & 0xff;
    }
    if (y >= top) line.copy(out, (y - top) * (stride + 1) + 1);
    prev = line;
  }
  const ihdr = Buffer.from(src.subarray(16, 29));
  ihdr.writeUInt32BE(height, 4);
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), ...keep.map(([t, d]) => chunk(t, d)), chunk("IDAT", zlib.deflateSync(out)), chunk("IEND", Buffer.alloc(0))]);
}
