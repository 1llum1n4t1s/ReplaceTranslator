"use strict";

// ImageRequestPolicy.inspectBytes 経由で、内部の形式判定と寸法読み取り (PNG/GIF/WebP/JPEG) の分岐を確かめる。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { ImageRequestPolicy } = require("./_load-actions.js");

const inspect = (bytes) => ImageRequestPolicy.inspectBytes(Uint8Array.from(bytes), "");
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const u32be = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u16le = (n) => [n & 0xff, (n >>> 8) & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

const png = (w, h, { ihdrLen = 13, chunk = "IHDR" } = {}) =>
  [...PNG_SIG, 0, 0, 0, ihdrLen, ...ascii(chunk), ...u32be(w), ...u32be(h)];

const riff = (chunkType, payload) => [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii(chunkType), 0, 0, 0, 0, ...payload];

describe("image bytes: format sniffing", () => {
  it("fewer than 4 bytes", () => {
    assert.equal(inspect([0xff, 0xd8, 0xff]).error, "not_image");
  });

  it("empty and null input", () => {
    assert.equal(ImageRequestPolicy.inspectBytes(null, "").error, "not_image");
  });

  it("a PNG signature differing in the last byte", () => {
    const bytes = png(10, 10);
    bytes[7] = 0x0b;
    assert.equal(inspect(bytes).error, "not_image");
  });

  it("GIF87a is accepted", () => {
    assert.deepStrictEqual(inspect([...ascii("GIF87a"), ...u16le(7), ...u16le(9)]),
      { ok: true, mime: "image/gif", width: 7, height: 9 });
  });

  it("GIF88a is rejected", () => {
    assert.equal(inspect([...ascii("GIF88a"), ...u16le(7), ...u16le(9)]).error, "not_image");
  });

  it("a RIFF container that is not WebP", () => {
    const bytes = riff("VP8X", new Array(20).fill(0));
    bytes.splice(8, 4, ...ascii("WAVE"));
    assert.equal(inspect(bytes).error, "not_image");
  });

  it("a RIFF header shorter than 12 bytes", () => {
    assert.equal(inspect([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEB")]).error, "not_image");
  });
});

describe("image bytes: PNG", () => {
  it("a 32-bit width above 2^31 is read unsigned and rejected as too large", () => {
    const r = inspect(png(0xffffffff, 1));
    assert.deepStrictEqual(r, { ok: false, error: "image_too_large", mime: "image/png", width: 0xffffffff, height: 1 });
  });

  it("an IHDR chunk with a wrong length", () => {
    assert.equal(inspect(png(10, 10, { ihdrLen: 12 })).error, "not_image");
  });

  it("a first chunk that is not IHDR", () => {
    assert.equal(inspect(png(10, 10, { chunk: "IDAT" })).error, "not_image");
  });

  it("23 bytes (one short of the IHDR dimensions)", () => {
    assert.equal(inspect(png(10, 10).slice(0, 23)).error, "not_image");
  });
});

describe("image bytes: GIF", () => {
  it("a 10-byte header is enough", () => {
    assert.deepStrictEqual(inspect([...ascii("GIF89a"), ...u16le(65535), ...u16le(2)]),
      { ok: true, mime: "image/gif", width: 65535, height: 2 });
  });

  it("a header cut before the dimensions", () => {
    assert.equal(inspect([...ascii("GIF89a"), 1, 0]).error, "not_image");
  });

  it("a zero height", () => {
    assert.equal(inspect([...ascii("GIF89a"), ...u16le(5), ...u16le(0)]).error, "not_image");
  });
});

describe("image bytes: WebP", () => {
  const vp8x = (w, h) => {
    const p = new Array(10).fill(0);
    p.splice(4, 3, (w - 1) & 0xff, ((w - 1) >>> 8) & 0xff, ((w - 1) >>> 16) & 0xff);
    p.splice(7, 3, (h - 1) & 0xff, ((h - 1) >>> 8) & 0xff, ((h - 1) >>> 16) & 0xff);
    return riff("VP8X", p);
  };

  const vp8 = (w, h, { startCode = [0x9d, 0x01, 0x2a] } = {}) => {
    // chunk payload は offset 20 から: 3 バイトのフレームタグ + 開始コード (23..25) + 寸法 (26..29)
    const p = [0, 0, 0, ...startCode, ...u16le(w), ...u16le(h)];
    return riff("VP8 ", p);
  };

  const vp8l = (w, h, { signature = 0x2f } = {}) => {
    const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
    return riff("VP8L", [signature, bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff]);
  };

  it("VP8X with a 24-bit canvas size", () => {
    assert.deepStrictEqual(inspect(vp8x(16384, 100)), { ok: true, mime: "image/webp", width: 16384, height: 100 });
  });

  it("VP8X cut before the canvas size", () => {
    assert.equal(inspect(vp8x(10, 10).slice(0, 29)).error, "not_image");
  });

  it("VP8 lossy", () => {
    assert.deepStrictEqual(inspect(vp8(320, 200)), { ok: true, mime: "image/webp", width: 320, height: 200 });
  });

  it("VP8 masks the 2-bit scale flags out of the dimensions", () => {
    assert.deepStrictEqual(inspect(vp8(320 | 0xc000, 200 | 0x4000)), { ok: true, mime: "image/webp", width: 320, height: 200 });
  });

  it("VP8 with a wrong start code", () => {
    assert.equal(inspect(vp8(320, 200, { startCode: [0x9d, 0x01, 0x2b] })).error, "not_image");
  });

  it("VP8 cut before the dimensions", () => {
    assert.equal(inspect(vp8(320, 200).slice(0, 29)).error, "not_image");
  });

  it("VP8L lossless", () => {
    assert.deepStrictEqual(inspect(vp8l(1000, 500)), { ok: true, mime: "image/webp", width: 1000, height: 500 });
  });

  it("VP8L at the 14-bit maximum", () => {
    assert.deepStrictEqual(inspect(vp8l(16384, 16384)), { ok: false, error: "image_too_large", mime: "image/webp", width: 16384, height: 16384 });
  });

  it("VP8L with a wrong signature byte", () => {
    assert.equal(inspect(vp8l(10, 10, { signature: 0x2e })).error, "not_image");
  });

  it("VP8L cut before the bit-packed size", () => {
    assert.equal(inspect(vp8l(10, 10).slice(0, 24)).error, "not_image");
  });

  it("an unknown first chunk type", () => {
    assert.equal(inspect(riff("ANMF", new Array(20).fill(1))).error, "not_image");
  });

  it("a header too short to name the first chunk", () => {
    assert.equal(inspect([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii("VP8")]).error, "not_image");
  });
});

describe("image bytes: JPEG", () => {
  const SOI = [0xff, 0xd8];
  const sof = (marker, w, h) => [0xff, marker, 0x00, 0x11, 0x08, (h >>> 8) & 0xff, h & 0xff, (w >>> 8) & 0xff, w & 0xff, ...new Array(10).fill(0)];
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0)];

  for (const marker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
    it(`SOF marker 0x${marker.toString(16)}`, () => {
      assert.deepStrictEqual(inspect([...SOI, 0xff, ...sof(marker, 300, 200)]),
        { ok: true, mime: "image/jpeg", width: 300, height: 200 });
    });
  }

  for (const marker of [0xc4, 0xc8, 0xcc]) {
    it(`marker 0x${marker.toString(16)} is not a frame header`, () => {
      assert.equal(inspect([...SOI, 0xff, ...sof(marker, 300, 200)]).error, "not_image");
    });
  }

  it("segments before the frame header are skipped", () => {
    assert.deepStrictEqual(inspect([...SOI, ...app0, ...app0, ...sof(0xc0, 640, 480)]),
      { ok: true, mime: "image/jpeg", width: 640, height: 480 });
  });

  it("fill bytes before a marker are skipped", () => {
    assert.deepStrictEqual(inspect([...SOI, 0xff, 0xff, 0xff, ...sof(0xc0, 12, 34)]),
      { ok: true, mime: "image/jpeg", width: 12, height: 34 });
  });

  it("stray non-marker bytes are skipped", () => {
    assert.deepStrictEqual(inspect([...SOI, 0xff, 0xd9, 0x00, 0x12, ...sof(0xc0, 12, 34)]),
      { ok: true, mime: "image/jpeg", width: 12, height: 34 });
  });

  it("standalone markers (RST, TEM, escaped 0xff00) carry no length", () => {
    assert.deepStrictEqual(inspect([...SOI, 0xff, 0xd0, 0xff, 0xd7, 0xff, 0x01, 0xff, 0x00, ...sof(0xc0, 50, 60)]),
      { ok: true, mime: "image/jpeg", width: 50, height: 60 });
  });

  it("a second SOI/EOI marker is skipped", () => {
    assert.deepStrictEqual(inspect([...SOI, 0xff, 0xd8, 0xff, 0xd9, ...sof(0xc0, 50, 60)]),
      { ok: true, mime: "image/jpeg", width: 50, height: 60 });
  });

  it("a frame header shorter than 7 bytes is stepped over", () => {
    const tiny = [0xff, 0xc0, 0x00, 0x04, 0x00, 0x00];
    assert.deepStrictEqual(inspect([...SOI, ...tiny, ...sof(0xc2, 70, 80)]),
      { ok: true, mime: "image/jpeg", width: 70, height: 80 });
  });

  it("stops at the start of scan without a frame header", () => {
    assert.equal(inspect([...SOI, ...app0, 0xff, 0xda, 0x00, 0x04, 0, 0, ...sof(0xc0, 9, 9)]).error, "not_image");
  });

  it("a segment length below 2", () => {
    assert.equal(inspect([...SOI, 0xff, 0xe0, 0x00, 0x01, ...sof(0xc0, 9, 9)]).error, "not_image");
  });

  it("a segment running past the end", () => {
    assert.equal(inspect([...SOI, 0xff, 0xe0, 0x01, 0x00, 1, 2, 3, 4, 5, 6]).error, "not_image");
  });

  it("a frame header cut short", () => {
    assert.equal(inspect([...SOI, ...sof(0xc0, 9, 9).slice(0, 8)]).error, "not_image");
  });

  it("a marker with no length bytes", () => {
    assert.equal(inspect([...SOI, 0xff, 0xe0]).error, "not_image");
  });

  it("only fill bytes to the end", () => {
    assert.equal(inspect([...SOI, 0xff, 0xff, 0xff, 0xff]).error, "not_image");
  });

  it("a zero-size frame is rejected", () => {
    assert.equal(inspect([...SOI, 0xff, ...sof(0xc0, 0, 0)]).error, "not_image");
  });
});
