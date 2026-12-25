// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { IMAGE_LIMITS, sniffBytes } from "@/lib/image";
// The backend is built on its own and cannot import the app; its port is checked against the original here.
import { HEADER_LIMITS, sniffImageBytes } from "../../backend/src/image";
import { MEDIA_LIMITS } from "../../backend/src/limits";

/**
 * The server's header check (backend/src/image.ts) must agree with the app's
 * sniffBytes (src/lib/image.ts) on every file: the same type, the same pixel
 * size, the same rejection. Otherwise the app would upload images the server
 * refuses, or the server would keep what the app rejects.
 */

const FIX = path.join(__dirname, "fixtures", "images");
const fixtures = readdirSync(FIX).map((name) => ({ name, bytes: new Uint8Array(readFileSync(path.join(FIX, name))) }));

/** The app's verdict on a complete file, in the server's terms (a JPEG frame header past the end is "header"). */
function appVerdict(bytes: Uint8Array) {
  const r = sniffBytes(bytes);
  if (r === "more") return "header";
  return typeof r === "string" ? r : { mime: r.mime, width: r.width, height: r.height };
}

/** A deterministic PRNG, so a failure can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function withSof(jpeg: Uint8Array, width: number, height: number): Uint8Array {
  const out = jpeg.slice();
  for (let i = 2; i + 9 < out.length; ) {
    const m = out[i + 1];
    const len = (out[i + 2] << 8) | out[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      out[i + 5] = height >> 8; out[i + 6] = height & 0xff; out[i + 7] = width >> 8; out[i + 8] = width & 0xff;
      return out;
    }
    i += 2 + len;
  }
  throw new Error("no SOF");
}

describe("server and app agree on the caps", () => {
  it("stored size, thumbnail size, edges and header caps are the same numbers", () => {
    expect(MEDIA_LIMITS.bytes).toBe(IMAGE_LIMITS.storedBytes);
    expect(MEDIA_LIMITS.thumbBytes).toBe(IMAGE_LIMITS.thumbBytes);
    expect(MEDIA_LIMITS.edge).toBe(IMAGE_LIMITS.edge);
    expect(MEDIA_LIMITS.thumbEdge).toBe(IMAGE_LIMITS.thumbEdge);
    expect(HEADER_LIMITS).toEqual({ side: IMAGE_LIMITS.side, pixels: IMAGE_LIMITS.pixels });
  });
});

describe("server and app agree on image headers", () => {
  it("on every fixture (JPEG with EXIF, PNG, WebP lossy/lossless/alpha, SVG, HEIC, a huge SOF)", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    for (const { name, bytes } of fixtures) expect(sniffImageBytes(bytes), name).toEqual(appVerdict(bytes));
  });

  it("on every truncation of every fixture", () => {
    for (const { name, bytes } of fixtures) {
      for (let n = 0; n <= Math.min(bytes.length, 400); n++) {
        const cut = bytes.subarray(0, n);
        expect(sniffImageBytes(cut), `${name} cut at ${n}`).toEqual(appVerdict(cut));
      }
    }
  });

  it("on random single-byte corruptions of the headers", () => {
    const random = rng(42);
    for (const { name, bytes } of fixtures) {
      for (let k = 0; k < 300; k++) {
        const copy = bytes.slice();
        const at = Math.floor(random() * Math.min(copy.length, 200));
        copy[at] = Math.floor(random() * 256);
        expect(sniffImageBytes(copy), `${name} byte ${at}`).toEqual(appVerdict(copy));
      }
    }
  });

  it("on the size caps (20,000 px per side, 60 MP)", () => {
    const jpeg = fixtures.find((f) => f.name === "plain.jpg")!.bytes;
    for (const [w, h] of [[3072, 3072], [20_000, 1], [20_001, 1], [7746, 7746], [7747, 7747], [0, 10]]) {
      const b = withSof(jpeg, w, h);
      expect(sniffImageBytes(b), `${w}x${h}`).toEqual(appVerdict(b));
    }
  });
});
