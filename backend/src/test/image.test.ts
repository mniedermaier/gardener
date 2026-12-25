import { test } from "node:test";
import assert from "node:assert/strict";
import { sniffImageBytes } from "../image.js";
import { heic, html, jpeg, png, svg, webp } from "./images.js";

/** Server-side header checks (backend/src/image.ts, the port of the app's sniffBytes). */

test("JPEG, PNG and WebP by magic bytes with their header size", () => {
  assert.deepEqual(sniffImageBytes(jpeg(1200, 800)), { mime: "image/jpeg", width: 1200, height: 800 });
  assert.deepEqual(sniffImageBytes(png(640, 480)), { mime: "image/png", width: 640, height: 480 });
  assert.deepEqual(sniffImageBytes(webp(3072, 1)), { mime: "image/webp", width: 3072, height: 1 });
});

test("SVG, HTML and unknown bytes are 'type'; HEIC is 'heic'", () => {
  assert.equal(sniffImageBytes(svg), "type");
  assert.equal(sniffImageBytes(html), "type");
  assert.equal(sniffImageBytes(Buffer.alloc(100)), "type");
  assert.equal(sniffImageBytes(Buffer.alloc(0)), "type");
  assert.equal(sniffImageBytes(heic), "heic");
});

test("a header that does not parse is 'header', never a size", () => {
  assert.equal(sniffImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), "header");
  assert.equal(sniffImageBytes(jpeg(10, 10).subarray(0, 30)), "header"); // cut before the SOF
  assert.equal(sniffImageBytes(png(10, 10).subarray(0, 20)), "header");
  assert.equal(sniffImageBytes(webp(10, 10).subarray(0, 20)), "header");
  assert.equal(sniffImageBytes(jpeg(0, 10)), "header");
});

test("over 20,000 px per side or 60 MP is 'pixels'", () => {
  assert.equal(sniffImageBytes(png(20_001, 10)), "pixels");
  assert.equal(sniffImageBytes(png(10_000, 10_000)), "pixels");
  assert.deepEqual(sniffImageBytes(png(7_000, 8_000)), { mime: "image/png", width: 7000, height: 8000 });
});
