import { describe, it, expect } from "vitest";
import {
  calibrate, imageCentre, imageOriginFor, imageToWorld, rescaleCalibration, rotateImageAboutCentre, sameAspect, sanitizeSiteImage,
  siteImageBounds, worldToImage,
} from "@/lib/site";
import { checkCalibration, clampToImage, insideImage } from "@/components/site/CalibrateImage";
import { looksLikeSameImage, newSiteImage, replacementImage } from "@/components/site/siteImageImport";
import type { ProcessedSiteImage } from "@/lib/image";
import type { SiteImage, SiteLayer } from "@/types/site";

/** The aerial image's frame, calibration and replacement records (docs/design/property-map.md §5.2–5.6). */

const image = (over: Partial<SiteImage> = {}): SiteImage => ({
  ref: "photo:site-aaaaaaaa11", sourceHash: "s".repeat(21), processing: 1, mime: "image/jpeg", bytes: 1000,
  widthPx: 3000, heightPx: 2000, cmPerPx: 2, x: 0, y: 0, rotationDeg: 0, opacity: 0.85, ...over,
});

const processed = (w: number, h: number, ref = "photo:site-bbbbbbbb22"): ProcessedSiteImage => ({
  ref, sourceHash: "t".repeat(21),
  header: { mime: "image/jpeg", width: w, height: h, alpha: false, orientation: 1 },
  main: { blob: new Blob(["x"]), mime: "image/jpeg", width: w, height: h },
  thumb: { blob: new Blob(["t"]), mime: "image/jpeg", width: 768, height: 512 },
});

const ctx = { gridCellSizeCm: 30, beds: new Map() };
const emptySite: SiteLayer = { version: 1, objects: [], tombstones: {}, image: null, northDeg: 0, snap: true, gridCm: 50 } as unknown as SiteLayer;

describe("calibration (§5.2)", () => {
  it("two points 500 px apart and 10 m give 2 cm per px", () => {
    expect(checkCalibration([[300, 400], [800, 400]], 1000)).toEqual({ ok: true, cmPerPx: 2 });
    expect(calibrate([300, 400], [800, 400], 1000)).toBe(2);
  });

  it("says what is missing: a point, enough distance between them, a distance, a plausible scale", () => {
    expect(checkCalibration([[0, 0], null], 1000)).toEqual({ ok: false, reason: "incomplete" });
    expect(checkCalibration([[0, 0], [10, 10]], 1000)).toEqual({ ok: false, reason: "tooClose" });
    expect(checkCalibration([[0, 0], [100, 0]], null)).toEqual({ ok: false, reason: "distance" });
    expect(checkCalibration([[0, 0], [100, 0]], 0)).toEqual({ ok: false, reason: "distance" });
    const scale = checkCalibration([[0, 0], [1000, 0]], 50);
    expect(scale).toMatchObject({ ok: false, reason: "scale", cmPerPx: 0.05 });
  });

  it("points stay on the picture", () => {
    const img = image({ widthPx: 100, heightPx: 50 });
    expect(clampToImage(img, [-5, 70])).toEqual([0, 50]);
    expect(insideImage(img, [50, 25])).toBe(true);
    expect(insideImage(img, [101, 25])).toBe(false);
  });
});

describe("the image's frame (§5.3)", () => {
  it("image px ↔ world cm through scale, rotation about the top-left and offset", () => {
    const img = image({ x: 100, y: 50, rotationDeg: 90, cmPerPx: 2 });
    const w = imageToWorld(img, [10, 0]);
    expect(w[0]).toBeCloseTo(100);
    expect(w[1]).toBeCloseTo(70);
    const back = worldToImage(img, w);
    expect(back[0]).toBeCloseTo(10);
    expect(back[1]).toBeCloseTo(0);
    // Uncalibrated: drawn at 1 cm per px.
    expect(imageToWorld(image({ cmPerPx: null }), [10, 20])).toEqual([10, 20]);
  });

  it("turning about the centre keeps the centre", () => {
    const img = image({ x: 40, y: -20 });
    const c = imageCentre(img);
    const turned = { ...img, ...rotateImageAboutCentre(img, 30) };
    expect(turned.rotationDeg).toBe(30);
    const c2 = imageCentre(turned);
    expect(c2[0]).toBeCloseTo(c[0], 0);
    expect(c2[1]).toBeCloseTo(c[1], 0);
    const [x, y] = imageOriginFor(img, [0, 0]);
    expect([x, y]).toEqual([-3000, -2000]);
  });

  it("bounds are the scaled picture", () => {
    expect(siteImageBounds(image({ x: 10, y: 20 }))).toMatchObject({ x: 10, y: 20, width: 6000, height: 4000 });
  });

  it("a first image goes to (0, 0) on an empty map, uncalibrated and unlocked", () => {
    const rec = newSiteImage(processed(1200, 800), emptySite, ctx);
    expect(rec).toMatchObject({ x: 0, y: 0, rotationDeg: 0, cmPerPx: null, opacity: 0.85, widthPx: 1200, heightPx: 800, processing: 1 });
    expect(rec.locked).toBeUndefined();
    // No derived thumbnail field: the thumbnail is always ref + "-t".
    expect(Object.keys(rec)).not.toContain("thumbRef");
    expect(Object.keys(sanitizeSiteImage({ ...rec, thumbRef: "photo:site-zzzzzzzz99-t" })!)).not.toContain("thumbRef");
  });
});

describe("replacing the image (§5.6, iOS transcoding)", () => {
  const current = image({ widthPx: 3000, heightPx: 2000, cmPerPx: 2, x: 5, y: 6, rotationDeg: 12, opacity: 0.6, locked: true,
    calibration: { a: [100, 100], b: [1100, 100], distanceCm: 2000 } });

  it("the same picture at half the width (aspect within 1 %) is preselected as the same image; Keep halves the px, doubles the scale", () => {
    const half = processed(1500, 1000);
    expect(looksLikeSameImage(current, half)).toBe(true);
    const kept = replacementImage(current, half, true);
    expect(kept).toMatchObject({ x: 5, y: 6, rotationDeg: 12, opacity: 0.6, cmPerPx: 4, locked: true, widthPx: 1500, ref: half.ref });
    expect(kept.calibration).toEqual({ a: [50, 50], b: [550, 50], distanceCm: 2000 });
    // The rescaled points give the rescaled scale.
    expect(calibrate(kept.calibration!.a, kept.calibration!.b, 2000)).toBe(4);
    // The world size of the picture is unchanged.
    expect(siteImageBounds(kept).width).toBe(siteImageBounds(current).width);
    expect(rescaleCalibration(current, 1500).cmPerPx).toBe(4);
  });

  it("2 % off in aspect is a different picture (plain dialog); Recalibrate drops the scale but keeps the placement", () => {
    const other = processed(1530, 1000);
    expect(looksLikeSameImage(current, other)).toBe(false);
    expect(sameAspect(3000, 2000, 1515, 1000)).toBe(true);
    const fresh = replacementImage(current, other, false);
    expect(fresh).toMatchObject({ x: 5, y: 6, rotationDeg: 12, opacity: 0.6, cmPerPx: null });
    expect(fresh.calibration).toBeUndefined();
    expect(fresh.locked).toBeUndefined();
  });

  it("a scale that would leave 0.1–500 cm per px is dropped", () => {
    expect(rescaleCalibration(image({ cmPerPx: 400, widthPx: 3000 }), 1000).cmPerPx).toBeNull();
    expect(rescaleCalibration(image({ cmPerPx: null }), 1000).cmPerPx).toBeNull();
  });
});
