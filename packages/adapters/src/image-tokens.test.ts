// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// The per-image token estimate: MiniCPM-V's slice grid, checked against what llama.cpp build 12359 reported for the M4
// demo form with the 4x projector (llama-server log, prompt tokens per image).
import { describe, expect, it } from "vitest";
import { attachmentTokens, estimateImageTokens, IMAGE_TOKEN_CEILING, IMAGE_TOKENS_PER_SLICE, imageAttachment, imageSlices } from "./attachments.js";

/** Measured image tokens per call, 4x projector: the M4 demo form at 1x and 2x, whole and as one of 2 strips. */
const MEASURED = [
  { name: "1x whole (verify call)", size: { width: 900, height: 651 }, pieces: 5, tokens: 1270 },
  { name: "1x strip (extraction call)", size: { width: 900, height: 352 }, pieces: 4, tokens: 1023 },
  { name: "2x whole (verify call)", size: { width: 1800, height: 1302 }, pieces: 10, tokens: 2541 },
  { name: "2x strip (extraction call)", size: { width: 1800, height: 704 }, pieces: 9, tokens: 2294 },
];

describe("estimateImageTokens", () => {
  for (const m of MEASURED) {
    it(`${m.name}: ${m.size.width}x${m.size.height} is ${m.pieces} pieces, at or just above the ${m.tokens} measured`, () => {
      expect(imageSlices(m.size)).toBe(m.pieces);
      const est = estimateImageTokens(m.size);
      expect(est).toBe(m.pieces * IMAGE_TOKENS_PER_SLICE);
      expect(est).toBeGreaterThanOrEqual(m.tokens); // never under: the cap is checked against this
      expect(est / m.tokens).toBeLessThan(1.02);
    });
  }

  it("charges 2x about twice 1x, where the old fixed 1,024 charged both the same", () => {
    expect(estimateImageTokens({ width: 1800, height: 1302 })).toBe(2 * estimateImageTokens({ width: 900, height: 651 }));
  });

  it("the 16x projector's measured 760x608 form is 5 pieces too (329 tokens there, so 4x is the safe side)", () => {
    expect(imageSlices({ width: 760, height: 608 })).toBe(5);
  });

  it("an image that fits one 448x448 slice is one piece; the grid never passes 9 slices plus the overview", () => {
    expect(estimateImageTokens({ width: 448, height: 448 })).toBe(IMAGE_TOKENS_PER_SLICE);
    expect(estimateImageTokens({ width: 1, height: 1 })).toBe(IMAGE_TOKENS_PER_SLICE);
    expect(imageSlices({ width: 8000, height: 8000 })).toBe(10);
    expect(imageSlices({ width: 20000, height: 50 })).toBeLessThanOrEqual(10);
  });

  it("a thin strip of small area with a side over 448 is never charged below the 289 measured for 980x203", () => {
    // the scan form (980x719) in 4 strips; area under 448², so one piece (256) would be under the measurement
    expect(imageSlices({ width: 980, height: 203 })).toBe(3);
    expect(estimateImageTokens({ width: 980, height: 203 })).toBeGreaterThanOrEqual(289);
    expect(imageSlices({ width: 900, height: 183 })).toBe(3);
    expect(imageSlices({ width: 183, height: 900 })).toBe(3);
  });

  it("an image whose size is unknown gets the ceiling", () => {
    expect(estimateImageTokens(null)).toBe(IMAGE_TOKEN_CEILING);
    expect(IMAGE_TOKEN_CEILING).toBe(10 * IMAGE_TOKENS_PER_SLICE);
  });

  it("attachmentTokens reads each attachment's own header", () => {
    const ihdr = (w: number, h: number) => {
      const b = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
      b.writeUInt32BE(13, 8);
      b.write("IHDR", 12, "ascii");
      b.writeUInt32BE(w, 16);
      b.writeUInt32BE(h, 20);
      b[24] = 8;
      b[25] = 2;
      return b;
    };
    const a = (data: Buffer) => imageAttachment({ label: "f.png", mediaType: "image/png", sha256: "0".repeat(64), bytes: data.byteLength }, data);
    expect(attachmentTokens([a(ihdr(900, 651)), a(ihdr(1800, 1302))])).toBe(1280 + 2560);
    expect(attachmentTokens([a(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))])).toBe(IMAGE_TOKEN_CEILING);
    expect(attachmentTokens([])).toBe(0);
  });
});
