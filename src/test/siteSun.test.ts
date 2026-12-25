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

  it("a building turned by 45°: the hull holds its turned corners and their shadow copies", () => {
    const o = house({ heightAboveGroundCm: 600, rotationDeg: 45 });
    const [poly] = objectShadow(o, ctx, SUN, 0);
    const corners = turned([[0, 0], [400, 0], [400, 300], [0, 300]], 45, [0, 0]);
    // Sun in the south at 45°: the shadow is the height long, to the north (−y).
    expectHolds(poly, corners, { dx: 0, dy: -600 });
  });

  it("a fence turned by 90°: each segment's hull holds its turned ends and their shadow copies", () => {
    const o = fence({ heightAboveGroundCm: 150, rotationDeg: 90 });
    const polys = objectShadow(o, ctx, SUN, 0);
    expect(polys).toHaveLength(2);
    // Points (0,0) → (1000,0) → (1000,800), turned by 90° clockwise about the origin (0, 0).
    const ends = turned([[0, 0], [1000, 0], [1000, 800]], 90, [0, 0]);
    expect(ends[1][0]).toBeCloseTo(0);
    expect(ends[1][1]).toBeCloseTo(1000);
    expectHolds(polys[0], [ends[0], ends[1]], { dx: 0, dy: -150 });
    expectHolds(polys[1], [ends[1], ends[2]], { dx: 0, dy: -150 });
  });
});

/** `pts` turned by `deg` clockwise (y down) about `origin`, then placed at it. */
function turned(pts: Array<[number, number]>, deg: number, origin: [number, number]): Array<[number, number]> {
  const a = (deg * Math.PI) / 180;
  return pts.map(([x, y]) => [origin[0] + x * Math.cos(a) - y * Math.sin(a), origin[1] + x * Math.sin(a) + y * Math.cos(a)]);
}

/** Point in (or on, within 0.2 cm: the polygons are rounded to 0.1) a convex polygon. */
function holds(poly: Array<[number, number]>, [px, py]: [number, number]): boolean {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    const len = Math.hypot(bx - ax, by - ay) || 1;
    const d = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / len;
    if (Math.abs(d) < 0.2) continue;
    if (sign === 0) sign = Math.sign(d);
    else if (Math.sign(d) !== sign) return false;
  }
  return true;
}

function expectHolds(poly: Array<[number, number]>, pts: Array<[number, number]>, off: { dx: number; dy: number }) {
  for (const p of pts) {
    expect(holds(poly, p), `${p}`).toBe(true);
    expect(holds(poly, [p[0] + off.dx, p[1] + off.dy]), `${p} + shadow`).toBe(true);
  }
}
