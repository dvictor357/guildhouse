// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// M3e: strips of a PNG, cut by the host with node:zlib only. The source PNGs here are encoded by the test with every row
// filter (0-4), so the crop's unfiltering is checked against known pixels, not against itself.
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { cropRows, pngInfo, stripBounds, stripRefusal } from "./png-strips.js";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
/** Encode `pixels` (rows of raw bytes) as an 8-bit PNG, row y using filter y % 5. */
function encode(width: number, colorType: number, bpp: number, pixels: Buffer[], extra: Array<[string, Buffer]> = [], ihdrPatch: Partial<{ bitDepth: number; interlace: number }> = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(pixels.length, 4);
  ihdr[8] = ihdrPatch.bitDepth ?? 8;
  ihdr[9] = colorType;
  ihdr[12] = ihdrPatch.interlace ?? 0;
  const stride = width * bpp;
  const raw: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(stride);
  pixels.forEach((row, y) => {
    const f = y % 5;
    const line = Buffer.alloc(stride + 1);
    line[0] = f;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp]! : 0, b = prev[x]!, c = x >= bpp ? prev[x - bpp]! : 0;
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
      line[x + 1] = (row[x]! - pred) & 0xff;
    }
    raw.push(line);
    prev = row;
  });
  return Buffer.concat([SIG, chunk("IHDR", ihdr), ...extra.map(([t, d]) => chunk(t, d)), chunk("IDAT", zlib.deflateSync(Buffer.concat(raw))), chunk("tEXt", Buffer.from("Comment\0dropped")), chunk("IEND", Buffer.alloc(0))]);
}
/** Rows of a PNG this module wrote (filter 0 on every row). */
function rowsOf(png: Buffer, bpp: number): Buffer[] {
  const { width, height } = pngInfo(png);
  let off = 8;
  const idat: Buffer[] = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    if (png.toString("ascii", off + 4, off + 8) === "IDAT") idat.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  return Array.from({ length: height }, (_, y) => {
    expect(raw[y * (width * bpp + 1)]).toBe(0);
    return raw.subarray(y * (width * bpp + 1) + 1, (y + 1) * (width * bpp + 1));
  });
}
const chunkTypes = (png: Buffer): string[] => {
  const out: string[] = [];
  for (let off = 8; off < png.length; off += 12 + png.readUInt32BE(off)) out.push(png.toString("ascii", off + 4, off + 8));
  return out;
};
const pixels = (width: number, height: number, bpp: number) => Array.from({ length: height }, (_, y) => Buffer.from(Array.from({ length: width * bpp }, (_, x) => (x * 37 + y * 101 + ((x * y) % 7) * 13) & 0xff)));

describe("strip bounds", () => {
  it("cuts full-width strips with 15% overlap, the last one ending at the bottom row", () => {
    expect(stripBounds(608, 2)).toEqual([{ top: 0, height: 329 }, { top: 279, height: 329 }]);
    expect(stripBounds(525, 2)).toEqual([{ top: 0, height: 284 }, { top: 241, height: 284 }]);
    expect(stripBounds(608, 3)).toEqual([{ top: 0, height: 225 }, { top: 191, height: 225 }, { top: 383, height: 225 }]);
    expect(stripBounds(100, 1)).toEqual([{ top: 0, height: 100 }]);
    for (const n of [2, 3, 4]) {
      const b = stripBounds(509, n);
      expect(b.at(-1)!.top + b.at(-1)!.height).toBe(509);
      // neighbours overlap: no row is left out
      for (let i = 1; i < b.length; i++) expect(b[i]!.top).toBeLessThan(b[i - 1]!.top + b[i - 1]!.height);
    }
  });
});

describe("cropping rows", () => {
  it("returns exactly the source rows for RGB, RGBA, grey+alpha and palette PNGs, whatever filter each row used", () => {
    for (const [colorType, bpp] of [[2, 3], [6, 4], [4, 2], [0, 1]] as const) {
      const src = pixels(9, 23, bpp);
      const png = encode(9, colorType, bpp, src);
      for (const [top, height] of [[0, 23], [0, 7], [5, 11], [16, 7]] as const) {
        const strip = cropRows(png, top, height);
        expect(pngInfo(strip)).toEqual({ width: 9, height, bitDepth: 8, colorType, interlace: 0 });
        expect(rowsOf(strip, bpp)).toEqual(src.slice(top, top + height));
      }
    }
    const palette = Buffer.from([0, 0, 0, 255, 0, 0, 0, 255, 0]);
    const indexed = Array.from({ length: 6 }, (_, y) => Buffer.from(Array.from({ length: 5 }, (_, x) => (x + y) % 3)));
    const strip = cropRows(encode(5, 3, 1, indexed, [["PLTE", palette], ["tRNS", Buffer.from([0, 255, 128])]]), 2, 3);
    expect(chunkTypes(strip)).toEqual(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
    expect(rowsOf(strip, 1)).toEqual(indexed.slice(2, 5));
  });

  it("refuses what it cannot read, with the reason, and rows outside the image", () => {
    const ok = encode(4, 2, 3, pixels(4, 4, 3));
    expect(stripRefusal(ok)).toBeNull();
    expect(stripRefusal(Buffer.from("not an image at all, just text bytes"))).toBe("not a PNG");
    expect(stripRefusal(encode(4, 2, 3, pixels(4, 4, 3), [], { bitDepth: 16 }))).toMatch(/16-bit PNG/);
    expect(stripRefusal(encode(4, 2, 3, pixels(4, 4, 3), [], { interlace: 1 }))).toMatch(/interlaced/);
    expect(() => cropRows(ok, 2, 3)).toThrow(/outside the image/);
    expect(() => cropRows(ok, -1, 2)).toThrow(/outside the image/);
    expect(() => cropRows(Buffer.from("nope"), 0, 1)).toThrow(/cannot cut this image into strips: not a PNG/);
  });
});
