import { describe, it, expect } from "vitest";
import type { Bed } from "@/types/garden";
import type { SiteObject } from "@/types/site";
import { siteCtx } from "@/lib/site";
import { objectHeightCm, objectShadow, objectsWithoutHeight, siteShadows } from "@/lib/siteSun";

/** Shadows on the property map (docs/design/property-map.md §9.1, §3.1 "no implicit defaults"). */

const STAMP = "2026-01-01T00:00:00.000Z";
const bed: Bed = { id: "b1", name: "Beet", x: 0, y: 0, width: 4, height: 2, cells: [], plantings: [] } as unknown as Bed;
const ctx = siteCtx({ beds: [bed] }, 30);
/** Sun in the south, 45° high: a shadow as long as the height, pointing up (north) on a north-up map. */
const SUN = { azimuthDeg: 180, altitudeDeg: 45 };

const base = { rotationDeg: 0, updatedAt: STAMP };
const house = (extra: Partial<SiteObject> = {}) => ({ id: "h", kind: "building", x: 0, y: 0, z: 250, widthCm: 400, heightCm: 300, ...base, ...extra }) as SiteObject;
const tree = (extra: Partial<SiteObject> = {}) => ({ id: "t", kind: "tree", x: 1000, y: 1000, z: 400, diameterCm: 300, ...base, ...extra }) as SiteObject;
const fence = (extra: Partial<SiteObject> = {}) => ({ id: "f", kind: "fence", x: 0, y: 0, z: 450, widthCm: 5, points: [[0, 0], [1000, 0], [1000, 800]], ...base, ...extra }) as SiteObject;

describe("shadows of site objects", () => {
  it("an object without heightAboveGroundCm casts no shadow (no default height per kind)", () => {
    for (const o of [house(), tree(), fence(), { id: "p", kind: "pot", x: 0, y: 0, z: 300, diameterCm: 40, ...base } as SiteObject]) {
      expect(objectHeightCm(o)).toBeUndefined();
      expect(objectShadow(o, ctx, SUN, 0)).toEqual([]);
    }
    expect(siteShadows({ objects: [house(), tree(), fence()], northDeg: 0 }, ctx, SUN)).toEqual([]);
  });

  it("kinds without a height field (beds, paths, water, labels) never cast one", () => {
    const placed = { id: "so-bed-b1", kind: "bed", bedId: "b1", x: 0, y: 0, z: 200, ...base, heightAboveGroundCm: 100 } as unknown as SiteObject;
    const path = { id: "pa", kind: "path", x: 0, y: 0, z: 100, widthCm: 60, points: [[0, 0], [100, 0]], ...base, heightAboveGroundCm: 100 } as unknown as SiteObject;
    expect(objectShadow(placed, ctx, SUN, 0)).toEqual([]);
    expect(objectShadow(path, ctx, SUN, 0)).toEqual([]);
  });

  it("a height the user entered gives a shadow away from the sun, as long as the height at 45°", () => {
    const [poly] = objectShadow(house({ heightAboveGroundCm: 600 }), ctx, SUN, 0);
    const ys = poly.map((p) => p[1]);
    // The footprint runs from y = 0 to 300; the roof's shadow 600 cm further north (up).
    expect(Math.min(...ys)).toBeCloseTo(-600, 0);
    expect(Math.max(...ys)).toBeCloseTo(300, 0);
    // The map's north turned: the shadow turns with it.
    const [turned] = objectShadow(house({ heightAboveGroundCm: 600 }), ctx, SUN, 90);
    expect(Math.max(...turned.map((p) => p[0]))).toBeCloseTo(1000, 0);
  });

  it("no shadow with the sun at or below 2°", () => {
    expect(objectShadow(tree({ heightAboveGroundCm: 400 }), ctx, { azimuthDeg: 180, altitudeDeg: 1.5 }, 0)).toEqual([]);
  });

  it("a fence casts one polygon per segment, so an L does not shade its inner corner", () => {
    const polys = objectShadow(fence({ heightAboveGroundCm: 150 }), ctx, SUN, 0);
    expect(polys).toHaveLength(2);
    const closed = objectShadow(fence({ heightAboveGroundCm: 150, closed: true }), ctx, SUN, 0);
    expect(closed).toHaveLength(3);
  });

  it("counts the objects that could cast a shadow but have no height", () => {
    expect(objectsWithoutHeight({ objects: [house(), tree({ heightAboveGroundCm: 400 }), fence(), { id: "w", kind: "water", x: 0, y: 0, z: 500, ...base } as SiteObject] })).toBe(2);
  });
});
