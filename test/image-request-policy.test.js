"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { ImageRequestPolicy } = require("./_load-actions.js");

const forbidden = (url) => ImageRequestPolicy.isForbiddenUrl(url);

describe("ImageRequestPolicy.isForbiddenUrl", () => {
  describe("allowed", () => {
    for (const url of [
      "https://cdn.example.org/image.png",
      "https://cdn.example.org./image.png",
      "https://8.8.8.8/image.png",
      "https://172.32.0.1/image.png",
      "https://100.63.0.1/image.png",
      "https://198.20.0.1/image.png",
      "https://[2606:4700:4700::1111]/image.png",
      "https://[64:ff9b::808:808]/image.png",
      "https://[2002:808:808::]/image.png",
      "https://300.1.1.1.example.org/image.png",
    ]) {
      it(`${url}`, () => {
        assert.equal(forbidden(url), false);
      });
    }
  });

  describe("scheme and credentials", () => {
    for (const url of ["http://example.com/image.png", "not a url", "https://user:pass@example.com/image.png"]) {
      it(`${url}`, () => {
        assert.equal(forbidden(url), true);
      });
    }
  });

  describe("internal host names", () => {
    for (const url of [
      "https://localhost/image.png",
      "https://localhost./image.png",
      "https://app.localhost/image.png",
      "https://printer.local./image.png",
      "https://nas.corp./image.png",
      "https://intranet-host/image.png",
    ]) {
      it(`${url}`, () => {
        assert.equal(forbidden(url), true);
      });
    }
  });

  describe("private IPv4", () => {
    for (const url of [
      "https://0.0.0.1/image.png",
      "https://127.0.0.1./image.png",
      "https://2130706433/image.png",
      "https://10.1.2.3/image.png",
      "https://192.168.1.1/image.png",
      "https://172.16.0.1/image.png",
      "https://172.31.255.1/image.png",
      "https://169.254.169.254/image.png",
      "https://100.64.0.1/image.png",
      "https://100.127.0.1/image.png",
      "https://198.18.0.1/image.png",
      "https://198.19.0.1/image.png",
    ]) {
      it(`${url}`, () => {
        assert.equal(forbidden(url), true);
      });
    }
  });

  describe("private IPv6 and embedded IPv4", () => {
    for (const url of [
      "https://[::]/image.png",
      "https://[::1]/image.png",
      "https://[::127.0.0.1]/image.png",
      "https://[::ffff:10.0.0.1]/image.png",
      "https://[64:ff9b::7f00:1]/image.png",
      "https://[2002:7f00:1::]/image.png",
      "https://[64:ff9b:1::1]/image.png",
      "https://[fc00::1]/image.png",
      "https://[fe80::1]/image.png",
      "https://[fec0::1]/image.png",
    ]) {
      it(`${url}`, () => {
        assert.equal(forbidden(url), true);
      });
    }
  });

  describe("rebinding helper domains", () => {
    for (const url of [
      "https://127.0.0.1.nip.io/image.png",
      "https://10-0-0-1.sslip.io/image.png",
      "https://cdn.192.168.1.5.attacker.example.org/image.png",
      "https://localtest.me/image.png",
      "https://a.lvh.me/image.png",
    ]) {
      it(`${url}`, () => {
        assert.equal(forbidden(url), true);
      });
    }
  });
});

const pngHeader = (width, height) => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes[11] = 0x0d;
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const writeU32 = (offset, value) => {
    bytes[offset] = (value >>> 24) & 0xff;
    bytes[offset + 1] = (value >>> 16) & 0xff;
    bytes[offset + 2] = (value >>> 8) & 0xff;
    bytes[offset + 3] = value & 0xff;
  };
  writeU32(16, width);
  writeU32(20, height);
  return bytes;
};

const gifHeader = (width, height) => Uint8Array.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  width & 0xff, (width >>> 8) & 0xff, height & 0xff, (height >>> 8) & 0xff,
]);

const webpVp8xHeader = (width, height) => {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x58], 12);
  const w = width - 1, h = height - 1;
  bytes.set([w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff], 24);
  bytes.set([h & 0xff, (h >>> 8) & 0xff, (h >>> 16) & 0xff], 27);
  return bytes;
};

const jpegHeader = (width, height) => {
  const bytes = new Uint8Array(21);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]);
  bytes.set([(height >>> 8) & 0xff, height & 0xff, (width >>> 8) & 0xff, width & 0xff], 7);
  return bytes;
};

describe("ImageRequestPolicy.inspectBytes", () => {
  const inspect = (bytes, mime) => ImageRequestPolicy.inspectBytes(bytes, mime);

  it("a PNG", () => {
    assert.deepStrictEqual(inspect(pngHeader(640, 480), "image/png"), { ok: true, mime: "image/png", width: 640, height: 480 });
  });

  it("a JPEG", () => {
    assert.deepStrictEqual(inspect(jpegHeader(1024, 768), "image/jpeg"), { ok: true, mime: "image/jpeg", width: 1024, height: 768 });
  });

  it("a GIF", () => {
    assert.deepStrictEqual(inspect(gifHeader(320, 240), "image/gif"), { ok: true, mime: "image/gif", width: 320, height: 240 });
  });

  it("a WebP", () => {
    assert.deepStrictEqual(inspect(webpVp8xHeader(800, 600), "image/webp"), { ok: true, mime: "image/webp", width: 800, height: 600 });
  });

  it("magic bytes win over a mismatched content type", () => {
    assert.deepStrictEqual(inspect(pngHeader(40, 30), "image/svg+xml"), { ok: true, mime: "image/png", width: 40, height: 30 });
  });

  it("an SVG", () => {
    assert.deepStrictEqual(inspect(Uint8Array.from([0x3c, 0x73, 0x76, 0x67, 0x3e]), "image/svg+xml"),
      { ok: false, error: "not_image", mime: "image/svg+xml" });
  });

  it("a BMP", () => {
    assert.deepStrictEqual(inspect(Uint8Array.from([0x42, 0x4d, 0, 0]), "image/bmp"),
      { ok: false, error: "not_image", mime: "image/bmp" });
  });

  it("an AVIF", () => {
    const avif = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
    assert.deepStrictEqual(inspect(avif, "image/avif"), { ok: false, error: "not_image", mime: "image/avif" });
  });

  it("a PNG signature without a readable header", () => {
    const truncated = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.deepStrictEqual(inspect(truncated, "image/png"), { ok: false, error: "not_image", mime: "image/png" });
  });

  it("a zero width", () => {
    assert.equal(inspect(pngHeader(0, 100), "image/png").error, "not_image");
  });

  it("exactly the pixel cap", () => {
    assert.equal(inspect(pngHeader(5000, 5000), "image/png").ok, true);
  });

  it("one pixel past the cap", () => {
    assert.deepStrictEqual(inspect(pngHeader(5001, 5000), "image/png"),
      { ok: false, error: "image_too_large", mime: "image/png", width: 5001, height: 5000 });
  });
});
