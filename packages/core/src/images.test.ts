// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { describe, expect, it } from "vitest";
import { imageSize } from "./images.js";

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function png(w: number, h: number): Uint8Array {
  const b = Buffer.alloc(33);
  Buffer.from(PNG_SIG).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

/** SOI, an APP0 segment, then a baseline frame header (SOF0) of the given size. */
function jpeg(w: number, h: number, marker = 0xc0): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [0xff, marker, 0x00, 0x11, 8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Uint8Array.from([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
}

function webp(chunk: "VP8 " | "VP8L" | "VP8X", w: number, h: number): Uint8Array {
  const b = Buffer.alloc(40);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(32, 4);
  b.write("WEBP", 8, "ascii");
  b.write(chunk, 12, "ascii");
  if (chunk === "VP8 ") {
    b.writeUInt16LE(w, 26);
    b.writeUInt16LE(h, 28);
  } else if (chunk === "VP8L") {
    b[20] = 0x2f;
    const bits = (w - 1) | ((h - 1) << 14);
    b.writeUInt32LE(bits >>> 0, 21);
  } else {
    b.writeUIntLE(w - 1, 24, 3);
    b.writeUIntLE(h - 1, 27, 3);
  }
  return b;
}

describe("imageSize", () => {
  it("reads PNG, JPEG and WebP sizes from their headers", () => {
    expect(imageSize(png(900, 651))).toEqual({ width: 900, height: 651 });
    expect(imageSize(jpeg(1800, 1302))).toEqual({ width: 1800, height: 1302 });
    expect(imageSize(jpeg(640, 480, 0xc2))).toEqual({ width: 640, height: 480 }); // progressive
    expect(imageSize(webp("VP8 ", 980, 719))).toEqual({ width: 980, height: 719 });
    expect(imageSize(webp("VP8L", 1800, 1302))).toEqual({ width: 1800, height: 1302 });
    expect(imageSize(webp("VP8X", 4000, 3000))).toEqual({ width: 4000, height: 3000 });
  });

  it("returns null when the bytes do not say", () => {
    expect(imageSize(Uint8Array.from(PNG_SIG))).toBeNull(); // no IHDR
    expect(imageSize(png(0, 10))).toBeNull();
    expect(imageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0xff, 0xd9, 0, 0]))).toBeNull(); // no frame header
    expect(imageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff]))).toBeNull(); // truncated
    expect(imageSize(Buffer.from("not an image at all"))).toBeNull();
    expect(imageSize(new Uint8Array(0))).toBeNull();
  });
});
