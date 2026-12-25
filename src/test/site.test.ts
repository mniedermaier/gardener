import { describe, it, expect, vi, afterEach } from "vitest";
import type { Bed, Garden } from "@/types/garden";
import type { SiteBedObject, SiteLayer, SiteLineObject, SiteObject, SiteRectObject } from "@/types/site";
import {
  autoLayoutBeds, bedFootprintCm, calibrate, centreOf, exceedsLimits, initialSite, mergeSite, nearestInDirection, objectBounds,
  objectContentHash, objectShape, resizeRect, rotateAboutCentre, sanitizeSite, SITE_EPOCH, siteBounds, siteByteSize, siteCtx,
  siteImageRefs, siteLimits, snapAngle, snapToEdges, snapValue, type SiteCtx,
  angleFromCentre, insertLinePoint, lineFromWorld, lineLength, lineWorldPoints, LINE_POINTS_MAX, moveLinePoint, removeLinePoint,
  resizeRound, SITE_LIMITS, isLineKind, isLineObject, isRectObject, isRoundObject, objectAt, objectContains,
} from "@/lib/site";
import { rotateOffset } from "@/components/site/SiteHandles";
import { normalizeGardens } from "@/lib/plantings";
import { createStarterGarden } from "@/components/dashboard/starterGarden";
import { useStore } from "@/store";
import { rng } from "./plantingsFixtures";

/**
 * The property map's pure functions (docs/design/property-map.md §3.3, §13,
 * §15.2): geometry, snapping, the initial layout, the hostile-input
 * sanitiser and the per-object merge. Every sanitize/merge call passes a
 * fixed `now`, so no fake timers are needed.
 */

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const T1 = "2026-05-01T10:00:00.000Z";
const T2 = "2026-05-02T10:00:00.000Z";
const T3 = "2026-05-03T10:00:00.000Z";

function bed(id: string, x: number, y: number, width: number, height: number): Bed {
  return { id, name: id, x, y, width, height, cells: [], plantings: [], environmentType: "outdoor_bed" };
}

function garden(beds: Bed[], site?: SiteLayer): Garden {
  const g: Garden = { id: "g", name: "G", beds, season: "2026", createdAt: T1, updatedAt: T1 };
  if (site) g.site = site;
  return g;
}

function site(objects: SiteObject[], extra: Partial<SiteLayer> = {}): SiteLayer {
  return { version: 1, objects, northDeg: 0, snapStepCm: 50, snap: true, updatedAt: T1, ...extra };
}

const pot = (id: string, x: number, y: number, updatedAt = T1, extra: Record<string, unknown> = {}): SiteObject =>
  ({ id, kind: "pot", x, y, rotationDeg: 0, z: 300, diameterCm: 40, updatedAt, ...extra }) as SiteObject;
const building = (id: string, x: number, y: number, w: number, h: number, rotationDeg = 0): SiteRectObject =>
  ({ id, kind: "building", x, y, rotationDeg, z: 250, widthCm: w, heightCm: h, updatedAt: T1 });
const path = (id: string, x: number, y: number, points: [number, number][], rotationDeg = 0): SiteLineObject =>
  ({ id, kind: "path", x, y, rotationDeg, z: 100, points, widthCm: 60, updatedAt: T1 });
const placement = (bedId: string, x: number, y: number, updatedAt = T1): SiteBedObject =>
  ({ id: `so-bed-${bedId}`, kind: "bed", bedId, x, y, rotationDeg: 0, z: 200, updatedAt });

const ctxOf = (beds: Bed[] = [], cell = 30): SiteCtx => siteCtx({ beds }, cell);
const close = (a: number, b: number, eps = 1e-6) => expect(Math.abs(a - b)).toBeLessThanOrEqual(eps);

describe("geometry", () => {
  it("bedFootprintCm is cells × gridCellSizeCm and tolerates broken sizes", () => {
    expect(bedFootprintCm(bed("b", 0, 0, 4, 6), 30)).toEqual({ widthCm: 120, heightCm: 180 });
    expect(bedFootprintCm(bed("b", 0, 0, 3, 2), 15.24)).toEqual({ widthCm: 45.7, heightCm: 30.5 });
    expect(bedFootprintCm({ width: Number.NaN, height: -2 }, 30)).toEqual({ widthCm: 0, heightCm: 0 });
  });

  it("objectBounds: rotated rects, circles, lines (buffered by their width), and orphan beds", () => {
    const b = objectBounds(building("h", 0, 0, 200, 100, 90), ctxOf());
    close(b.x, -100); close(b.y, 0); close(b.width, 100); close(b.height, 200);
    const d = objectBounds(building("h", 0, 0, 100, 100, 45), ctxOf());
    close(d.width, Math.SQRT2 * 100); close(d.x, -Math.SQRT2 * 50);
    expect(objectBounds(pot("t", 500, 500, T1, { kind: "tree", diameterCm: 400 }), ctxOf())).toEqual({ x: 300, y: 300, width: 400, height: 400 });
    const l = objectBounds(path("p", 100, 100, [[0, 0], [1000, 0]]), ctxOf());
    close(l.x, 100); close(l.y, 70); close(l.width, 1000); close(l.height, 60);
    const r = objectBounds(path("p", 100, 100, [[0, 0], [1000, 0]], 90), ctxOf());
    close(r.x, 70); close(r.y, 100); close(r.width, 60); close(r.height, 1000);
    // A bed's footprint is derived from the planner size; a missing bed has no shape.
    const beds = [bed("b1", 0, 0, 4, 2)];
    expect(objectBounds(placement("b1", 10, 20), ctxOf(beds))).toEqual({ x: 10, y: 20, width: 120, height: 60 });
    expect(objectShape(placement("gone", 10, 20), ctxOf(beds))).toBeNull();
    expect(objectBounds(placement("gone", 10, 20), ctxOf(beds))).toEqual({ x: 10, y: 20, width: 0, height: 0 });
  });

  it("siteBounds covers objects, image and boundsCm, at least 10 × 10 m", () => {
    expect(siteBounds(site([]), ctxOf())).toEqual({ x: 0, y: 0, width: 1000, height: 1000 });
    expect(siteBounds(site([pot("a", 100, 100)]), ctxOf())).toEqual({ x: -400, y: -400, width: 1000, height: 1000 });
    const big = siteBounds(site([building("h", 0, 0, 2000, 300)], { boundsCm: { width: 500, height: 1500 } }), ctxOf());
    expect(big).toEqual({ x: 0, y: 0, width: 2000, height: 1500 });
    const withImage = siteBounds(site([], {
      image: { ref: "photo:site-abcdefgh12", sourceHash: "abcdefgh12", processing: 1, mime: "image/jpeg", bytes: 1, widthPx: 3000, heightPx: 2000, cmPerPx: 2, x: 0, y: 0, rotationDeg: 0, opacity: 0.85 },
    }), ctxOf());
    expect(withImage).toEqual({ x: 0, y: 0, width: 6000, height: 4000 });
  });

  it("rotateAboutCentre keeps the visual centre (property test over random poses and kinds)", () => {
    const r = rng(7);
    const beds = [bed("b1", 0, 0, 5, 3)];
    const ctx = ctxOf(beds);
    for (let i = 0; i < 300; i++) {
      const x = r.int(20000) - 10000;
      const y = r.int(20000) - 10000;
      const rot = r.int(3600) / 10;
      const kind = r.int(4);
      const o: SiteObject = kind === 0 ? building("h", x, y, 10 + r.int(3000), 10 + r.int(3000), rot)
        : kind === 1 ? { ...placement("b1", x, y), rotationDeg: rot }
          : kind === 2 ? path("p", x, y, [[0, 0], [r.int(2000), r.int(2000)], [-r.int(500), 300]], rot)
            : pot("t", x, y, T1, { rotationDeg: rot });
      const before = centreOf(o, ctx);
      const to = r.int(7200) / 10 - 360;
      const pose = rotateAboutCentre(o, to, ctx);
      expect(pose.rotationDeg).toBeGreaterThanOrEqual(0);
      expect(pose.rotationDeg).toBeLessThan(360);
      const after = centreOf({ ...o, ...pose }, ctx);
      // Positions are stored at 0.1 cm, so the centre may move by the rounding only.
      expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeLessThanOrEqual(0.08);
    }
  });

  it("resizeRect keeps the opposite corner fixed, also rotated, with a 10 cm minimum and keepRatio", () => {
    const o = building("h", 100, 100, 400, 200, 30);
    const corner = (s: SiteRectObject, which: "nw" | "ne" | "sw" | "se") => {
      const poly = [[0, 0], [s.widthCm, 0], [s.widthCm, s.heightCm], [0, s.heightCm]] as const;
      return worldCorner(s, poly[{ nw: 0, ne: 1, se: 2, sw: 3 }[which]]);
    };
    const opposite = { nw: "se", ne: "sw", sw: "ne", se: "nw" } as const;
    for (const handle of ["nw", "ne", "sw", "se"] as const) {
      const fixed = corner(o, opposite[handle]);
      const target = corner(o, handle);
      const moved = resizeRect(o, handle, [target[0] + 37, target[1] - 21], { keepRatio: false });
      const after = corner(moved, opposite[handle]);
      expect(Math.hypot(after[0] - fixed[0], after[1] - fixed[1])).toBeLessThanOrEqual(0.15);
      expect(moved.rotationDeg).toBe(30);
    }
    const tiny = resizeRect(building("h", 0, 0, 400, 200), "se", [-500, -500], { keepRatio: false });
    expect([tiny.widthCm, tiny.heightCm, tiny.x, tiny.y]).toEqual([10, 10, 0, 0]);
    const ratio = resizeRect(building("h", 0, 0, 400, 200), "se", [800, 250], { keepRatio: true });
    expect([ratio.widthCm, ratio.heightCm]).toEqual([800, 400]);
  });

  it("snapValue: no imperial drift over 1,000 steps", () => {
    let v = 0;
    for (let i = 1; i <= 1000; i++) {
      v = snapValue(v + 15.24 + 0.4, 15.24);
      expect(v).toBe(Math.round(i * 15.24 * 10) / 10);
    }
    expect(v).toBe(15240);
    expect(snapValue(1234.56, 50)).toBe(1250);
    expect(snapValue(-24, 50)).toBe(0);
    expect(Object.is(snapValue(-24, 50), -0)).toBe(false);
    expect(snapValue(12.34, 0)).toBe(12.3);
  });

  it("snapAngle snaps to 15° and normalises", () => {
    expect(snapAngle(22)).toBe(15);
    expect(snapAngle(23)).toBe(30);
    expect(snapAngle(-8)).toBe(345);
    expect(snapAngle(358)).toBe(0);
    expect(snapAngle(44.4, 1)).toBe(44);
  });

  it("snapToEdges snaps within the tolerance per axis and returns guides", () => {
    const other = { x: 100, y: 100, width: 200, height: 100 };
    const r = snapToEdges({ x: 297, y: 400, width: 50, height: 50 }, [other], 5);
    expect(r.dx).toBe(3);
    expect(r.dy).toBe(0);
    expect(r.guides).toEqual([{ axis: "x", at: 300, from: 100, to: 450 }]);
    // Centre lines align too: moving centre y 152 → other's middle 150.
    const c = snapToEdges({ x: 1000, y: 127, width: 50, height: 50 }, [other], 5);
    expect(c.dy).toBe(-2);
    expect(c.guides).toEqual([{ axis: "y", at: 150, from: 100, to: 1050 }]);
    // Beyond the tolerance nothing snaps.
    expect(snapToEdges({ x: 306, y: 400, width: 50, height: 50 }, [other], 5)).toEqual({ dx: 0, dy: 0, guides: [] });
    // The nearest of several candidates wins.
    expect(snapToEdges({ x: 104, y: 0, width: 10, height: 10 }, [other, { x: 105, y: 500, width: 1, height: 1 }], 5).dx).toBe(1);
  });

  it("nearestInDirection picks the nearest object in that direction, preferring the axis", () => {
    const s = site([pot("c", 500, 500), pot("r1", 800, 500), pot("r2", 700, 900), pot("l", 100, 500), pot("u", 520, 100), pot("d", 500, 1500)]);
    const ctx = ctxOf();
    expect(nearestInDirection("c", "right", s, ctx)).toBe("r1");
    expect(nearestInDirection("c", "left", s, ctx)).toBe("l");
    expect(nearestInDirection("c", "up", s, ctx)).toBe("u");
    expect(nearestInDirection("c", "down", s, ctx)).toBe("r2");
    expect(nearestInDirection("l", "left", s, ctx)).toBeNull();
    expect(nearestInDirection("missing", "left", s, ctx)).toBeNull();
    // Orphan bed placements are skipped.
    const withOrphan = site([pot("c", 500, 500), placement("gone", 600, 500), pot("far", 2000, 500)]);
    expect(nearestInDirection("c", "right", withOrphan, ctx)).toBe("far");
  });

  it("calibrate: cm per px, null below 20 px, for distances ≤ 0 and outside 0.1–500", () => {
    expect(calibrate([0, 0], [100, 0], 1000)).toBe(10);
    expect(calibrate([0, 0], [19, 0], 1000)).toBeNull();
    expect(calibrate([0, 0], [100, 0], 0)).toBeNull();
    expect(calibrate([0, 0], [100, 0], -5)).toBeNull();
    expect(calibrate([0, 0], [1000, 0], 50)).toBeNull(); // 0.05 cm/px
    expect(calibrate([0, 0], [20, 0], 20000)).toBeNull(); // 1000 cm/px
    expect(calibrate([0, 0], [20, 0], 10000)).toBe(500);
  });
});

/** World position of a local corner of a rect object. */
function worldCorner(o: SiteRectObject, local: readonly [number, number]): [number, number] {
  const a = (o.rotationDeg * Math.PI) / 180;
  return [o.x + local[0] * Math.cos(a) - local[1] * Math.sin(a), o.y + local[0] * Math.sin(a) + local[1] * Math.cos(a)];
}

describe("handles and line operations (PR 3)", () => {
  const near = (a: [number, number][], b: [number, number][], eps = 0.15) => {
    expect(a).toHaveLength(b.length);
    a.forEach((p, i) => expect(Math.hypot(p[0] - b[i][0], p[1] - b[i][1])).toBeLessThanOrEqual(eps));
  };

  it("resizeRect with a grid step: sides on the grid, the opposite corner still fixed (every corner, rotated)", () => {
    const o = building("h", 100, 100, 400, 200, 30);
    const opposite = { nw: [400, 200], ne: [0, 200], sw: [400, 0], se: [0, 0] } as const;
    const own = { nw: [0, 0], ne: [400, 0], sw: [0, 200], se: [400, 200] } as const;
    for (const handle of ["nw", "ne", "sw", "se"] as const) {
      const fixed = worldCorner(o, opposite[handle]);
      const target = worldCorner(o, own[handle]);
      const moved = resizeRect(o, handle, [target[0] + 61, target[1] + 13], { keepRatio: false, stepCm: 50 });
      expect(moved.widthCm % 50).toBe(0);
      expect(moved.heightCm % 50).toBe(0);
      const local = { nw: [moved.widthCm, moved.heightCm], ne: [0, moved.heightCm], sw: [moved.widthCm, 0], se: [0, 0] }[handle] as [number, number];
      const after = worldCorner(moved, local);
      expect(Math.hypot(after[0] - fixed[0], after[1] - fixed[1])).toBeLessThanOrEqual(0.15);
    }
  });

  it("angleFromCentre: clockwise from up, 15° snap or free at 0.1°", () => {
    expect(angleFromCentre([0, 0], [0, -10])).toBe(0);
    expect(angleFromCentre([0, 0], [10, 0])).toBe(90);
    expect(angleFromCentre([0, 0], [0, 10])).toBe(180);
    expect(angleFromCentre([0, 0], [-10, 0])).toBe(270);
    const a = (31 * Math.PI) / 180;
    expect(angleFromCentre([5, 5], [5 + Math.sin(a) * 100, 5 - Math.cos(a) * 100])).toBe(30);
    expect(angleFromCentre([5, 5], [5 + Math.sin(a) * 100, 5 - Math.cos(a) * 100], 0)).toBe(31);
    expect(angleFromCentre([0, 0], [0, 0])).toBe(0);
  });

  it("resizeRound: twice the distance from the centre, at least 10 cm, optionally on the grid", () => {
    const tree = { id: "t", kind: "tree", x: 100, y: 100, rotationDeg: 0, z: 400, diameterCm: 300, updatedAt: T1 } as const;
    expect(resizeRound(tree, [100 + 230, 100])).toBe(460);
    expect(resizeRound(tree, [100 + 230, 100], 50)).toBe(450);
    expect(resizeRound(tree, [101, 100])).toBe(10);
  });

  it("insertLinePoint puts a vertex in the middle of a segment (also the closing one), up to 500 points", () => {
    const l = path("l", 0, 0, [[0, 0], [100, 0], [100, 100]]);
    expect(insertLinePoint(l, 0)!.points).toEqual([[0, 0], [50, 0], [100, 0], [100, 100]]);
    expect(insertLinePoint(l, 1)!.points).toEqual([[0, 0], [100, 0], [100, 50], [100, 100]]);
    // An open line has no segment after its last point; a closed one has.
    expect(insertLinePoint(l, 2)).toBeNull();
    expect(insertLinePoint({ ...l, closed: true }, 2)!.points).toEqual([[0, 0], [100, 0], [100, 100], [50, 50]]);
    const full = path("f", 0, 0, Array.from({ length: LINE_POINTS_MAX }, (_, i) => [i * 10, 0] as [number, number]));
    expect(insertLinePoint(full, 3)).toBeNull();
    expect(insertLinePoint(l, -1)).toBeNull();
  });

  it("removeLinePoint keeps at least 2 points, opens a closed line below 3, and keeps the others in place", () => {
    const l = path("l", 50, 20, [[0, 0], [100, 0], [100, 100]], 30);
    const world = lineWorldPoints(l);
    const removed = removeLinePoint(l, 1)!;
    expect(removed.points).toHaveLength(2);
    near(lineWorldPoints(removed), [world[0], world[2]]);
    // The first point carries the origin: the new first point becomes it, nothing moves.
    const first = removeLinePoint(l, 0)!;
    expect(first.points[0]).toEqual([0, 0]);
    near(lineWorldPoints(first), [world[1], world[2]]);
    expect(removeLinePoint(removed, 0)).toBeNull();
    expect(removeLinePoint(removed, 1)).toBeNull();
    const closed = removeLinePoint({ ...l, closed: true }, 2)!;
    expect(closed.closed).toBeUndefined();
    expect(removeLinePoint(l, 7)).toBeNull();
  });

  it("moveLinePoint moves one vertex to a world point, also on a rotated line; the rest stays", () => {
    const l = path("l", 50, 20, [[0, 0], [100, 0], [100, 100]], 30);
    const world = lineWorldPoints(l);
    const moved = moveLinePoint(l, 2, [400, 300]);
    near(lineWorldPoints(moved), [world[0], world[1], [400, 300]]);
    const origin = moveLinePoint(l, 0, [0, 0]);
    near(lineWorldPoints(origin), [[0, 0], world[1], world[2]]);
    expect(origin.points[0]).toEqual([0, 0]);
    expect(moveLinePoint(l, 9, [0, 0])).toBe(l);
  });

  it("the kind guards: one set, each kind in at most one group", () => {
    const kinds = ["bed", "pot", "tree", "shrub", "greenhouse", "building", "path", "water", "irrigation", "fence", "label"] as const;
    const groups = (k: (typeof kinds)[number]) => {
      const o = { kind: k } as SiteObject;
      return [isLineObject(o) && "line", isRectObject(o) && "rect", isRoundObject(o) && "round"].filter(Boolean);
    };
    expect(Object.fromEntries(kinds.map((k) => [k, groups(k).join()]))).toEqual({
      bed: "", pot: "round", tree: "round", shrub: "round", greenhouse: "rect", building: "rect",
      path: "line", water: "", irrigation: "line", fence: "line", label: "",
    });
    expect(kinds.filter((k) => isLineKind(k))).toEqual(["path", "irrigation", "fence"]);
    expect(isLineKind(null)).toBe(false);
    expect(isLineKind("constructor")).toBe(false);
  });

  it("objectAt: the topmost object under a point; lines by their width (or a slop), a closed fence by its outline only", () => {
    const ctx = ctxOf();
    const low = building("low", 0, 0, 400, 400);
    const high = { ...building("high", 100, 100, 100, 100), z: 300 };
    const fence = { ...path("f", 0, 600, [[0, 0], [400, 0], [400, 400], [0, 400]]), kind: "fence", widthCm: 10, closed: true, z: 100 } as SiteObject;
    const objects = [low, high, fence];
    expect(objectAt(objects, [150, 150], ctx)?.id).toBe("high");
    expect(objectAt(objects, [50, 50], ctx)?.id).toBe("low");
    expect(objectAt(objects, [150, 150], ctx, { except: "high" })?.id).toBe("low");
    expect(objectAt(objects, [500, 500], ctx)).toBeNull();
    expect(objectAt(objects, [200, 603], ctx)?.id).toBe("f");
    expect(objectAt(objects, [200, 612], ctx)).toBeNull();
    expect(objectAt(objects, [200, 612], ctx, { slopCm: 15 })?.id).toBe("f");
    expect(objectAt(objects, [200, 800], ctx)).toBeNull();
    expect(objectContains(building("r", 0, 0, 200, 100, 90), [-50, 100], ctx)).toBe(true);
  });

  it("rotateOffset: the knob's 44 px target never overlaps the corners' targets, at any rect width", () => {
    for (let w = 0; w <= 200; w += 2) {
      const k = rotateOffset(w);
      expect(k).toBeGreaterThanOrEqual(36);
      // Corner targets at (−14, −14) and (w + 14, −14) px; the knob at (w / 2, −k).
      expect(Math.hypot(w / 2 + 14, k - 14)).toBeGreaterThanOrEqual(44 - 1e-9);
    }
    expect(rotateOffset(200)).toBe(36);
  });

  it("lineFromWorld: origin on the first point, no rotation, the same world points; lineLength counts the closing segment", () => {
    const pose = lineFromWorld([[100, 200], [400, 200], [400, 600]]);
    expect(pose).toEqual({ x: 100, y: 200, rotationDeg: 0, points: [[0, 0], [300, 0], [300, 400]] });
    expect(lineLength({ points: pose.points })).toBe(700);
    expect(lineLength({ points: pose.points, closed: true })).toBe(1200);
  });

  it("a vertex move passes on a site over its point cap; an insert is refused there, a delete passes", () => {
    useStore.setState({ gardens: [] });
    const gid = useStore.getState().addGarden("G");
    useStore.getState().initSite(gid);
    // 5,100 points: over the cap (an older or imported layer), so nothing may grow.
    const n = SITE_LIMITS.points / 20 + 5;
    const many = Array.from({ length: 20 }, (_, k) => path(`l${k}`, 0, k * 100, Array.from({ length: n }, (_, i) => [i * 10, 0] as [number, number])));
    // …and over the byte cap: a move that lengthens the numbers still passes.
    const heavy = pot("heavy", 0, -500, T1, { notes: "x".repeat(SITE_LIMITS.bytes + 1000) });
    useStore.setState({ gardens: useStore.getState().gardens.map((g) => ({ ...g, site: { ...g.site!, objects: [...many, heavy] } })) });
    const l0 = () => useStore.getState().gardens[0].site!.objects.find((o) => o.id === "l0") as SiteLineObject;
    expect(siteLimits(useStore.getState().gardens[0].site!, useStore.getState().gardens).cause).toBe("points");
    const moved = moveLinePoint(l0(), 3, [31.5, 77.5]);
    expect(useStore.getState().updateSiteObject(gid, "l0", { points: moved.points })).toBe(true);
    expect(l0().points[3]).toEqual([31.5, 77.5]);
    expect(useStore.getState().updateSiteObject(gid, "l0", { points: insertLinePoint(l0(), 0)!.points })).toBe(false);
    expect(l0().points).toHaveLength(n);
    expect(useStore.getState().updateSiteObject(gid, "l0", { points: removeLinePoint(l0(), 1)!.points })).toBe(true);
    expect(l0().points).toHaveLength(n - 1);
  });
});

describe("initialSite and autoLayoutBeds", () => {
  it("uses the starter garden's cell coordinates for all three beds", () => {
    useStore.setState({ gardens: [] });
    const gid = createStarterGarden("Start", ((k: string) => k) as never);
    const g = useStore.getState().gardens.find((x) => x.id === gid)!;
    expect(g.beds).toHaveLength(3);
    const s = initialSite(g, 30, T1);
    expect(s.objects.map((o) => [o.kind === "bed" && o.bedId, o.x, o.y])).toEqual(g.beds.map((b) => [b.id, b.x * 30, b.y * 30]));
    expect(s.objects.map((o) => [o.x, o.y])).toEqual([[0, 0], [150, 0], [0, 210]]);
    expect(s).toMatchObject({ version: 1, northDeg: 0, snapStepCm: 50, snap: true, updatedAt: T1 });
    expect(s.objects.every((o) => o.updatedAt === T1 && o.id === `so-bed-${(o as SiteBedObject).bedId}`)).toBe(true);
  });

  it("packs the ordinal pattern (also one-cell-high beds) and touching rectangles", () => {
    const ordinal = [bed("a", 0, 0, 4, 1), bed("b", 0, 1, 4, 1), bed("c", 0, 2, 4, 1)];
    const s = initialSite(garden(ordinal), 30, T1);
    expect(s.objects.map((o) => [o.x, o.y])).toEqual([[0, 0], [170, 0], [340, 0]]);
    expect(s.objects).toEqual(autoLayoutBeds(ordinal, 30, [0, 0], T1));
    const touching = [bed("a", 0, 0, 2, 2), bed("b", 2, 0, 2, 2)];
    expect(initialSite(garden(touching), 30, T1).objects.map((o) => [o.x, o.y])).toEqual([[0, 0], [110, 0]]);
    // One free cell between them: coordinates.
    const apart = [bed("a", 0, 0, 2, 2), bed("b", 3, 0, 2, 2)];
    expect(initialSite(garden(apart), 30, T1).objects.map((o) => [o.x, o.y])).toEqual([[0, 0], [90, 0]]);
    expect(initialSite(garden([]), 30, T1).objects).toEqual([]);
    expect(initialSite(garden([]), 30, T1, { snapStepCm: 30.48 }).snapStepCm).toBe(30.48);
  });

  it("autoLayoutBeds wraps rows at 12 m with 50 cm aisles", () => {
    const beds = [bed("a", 0, 0, 20, 2), bed("b", 0, 1, 20, 4), bed("c", 0, 2, 50, 1), bed("d", 0, 3, 2, 2)];
    const out = autoLayoutBeds(beds, 30, [100, 200], T1);
    // a 600 + aisle + b 600 = 1250 > 1200: b starts a new row; c (1500) gets a row of its own, and so does d after it.
    expect(out.map((o) => [o.x, o.y])).toEqual([[100, 200], [100, 310], [100, 480], [100, 560]]);
  });
});

// --- sanitizeSite --------------------------------------------------------------------

const live = garden([bed("b1", 0, 0, 2, 2), bed("b2", 0, 1, 2, 2)]);
const clean = (input: unknown) => sanitizeSite(input, live, NOW);

describe("sanitizeSite", () => {
  it("drops non-sites and bad versions without throwing", () => {
    for (const bad of [null, undefined, 5, "site", [], [site([])], { objects: [] }, { version: 0 }, { version: -1 }, { version: 1.5 }, { version: "1" }]) {
      expect(clean(bad)).toBeUndefined();
    }
    expect(clean({ version: 1 })).toEqual({ version: 1, objects: [], northDeg: 0, snapStepCm: 50, snap: true, updatedAt: SITE_EPOCH });
  });

  it("rebuilds objects from known fields: unknown kinds and fields dropped, numbers clamped and rounded, strings cut", () => {
    const input = JSON.parse(JSON.stringify(site([
      { ...pot("a", 12.345, Number.MAX_VALUE), junk: "x", nested: { deep: 1 }, name: "n".repeat(300), notes: "ü".repeat(3000) } as never,
      { id: "k", kind: "spaceship", x: 0, y: 0 } as never,
      { ...building("h", 0, 0, 5, 1e9, -30.04), z: 3.7 } as never,
      { ...path("p", 0, 0, [[0, 0], [1, 1]]), points: [[0, 0], "x", [1, 1], [2]], widthCm: 2 } as never,
      { id: "lab", kind: "label", x: 0, y: 0, rotationDeg: 720, z: 900, updatedAt: T1, text: "t".repeat(500), fontSizeCm: 0 } as never,
    ])));
    input.objects[0].x = "NaN";
    const s = clean(input)!;
    expect(s.objects.map((o) => o.id)).toEqual(["a", "h", "p", "lab"]);
    const [a, h, p, lab] = s.objects as [SiteObject & Record<string, unknown>, SiteRectObject, SiteLineObject, SiteObject & { text: string; fontSizeCm?: number }];
    expect(Object.keys(a).sort()).toEqual(["diameterCm", "id", "kind", "name", "notes", "rotationDeg", "updatedAt", "x", "y", "z"]);
    expect(a.x).toBe(0);
    expect(a.y).toBe(200000);
    expect((a.name as string).length).toBe(100);
    expect((a.notes as string).length).toBe(2000);
    expect([h.widthCm, h.heightCm, h.rotationDeg, h.z]).toEqual([10, 100000, 330, 4]);
    expect(p.points).toEqual([[0, 0], [1, 1]]);
    expect(p.widthCm).toBe(2);
    expect(lab.text.length).toBe(200);
    expect(lab.rotationDeg).toBe(0);
    expect(lab.fontSizeCm).toBeUndefined();
  });

  it("survives __proto__ keys, NaN and Infinity", () => {
    const raw = JSON.parse(`{"version":1,"__proto__":{"polluted":1},"northDeg":1e999,"objects":[{"id":"a","kind":"pot","__proto__":{"polluted":2},"x":1,"y":2,"diameterCm":40,"updatedAt":"${T1}"}],"removed":{"__proto__":"${T1}","constructor":"${T1}","b":"${T1}"}}`);
    raw.objects.push({ id: "n", kind: "tree", x: Number.NaN, y: Infinity, rotationDeg: -Infinity, z: Number.NaN, diameterCm: Infinity, updatedAt: T1 });
    const s = clean(raw)!;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(s.objects[0])).toBe(Object.prototype);
    expect(Object.keys(s.removed!)).toEqual(["b"]);
    expect(s.northDeg).toBe(0);
    expect(s.objects[1]).toMatchObject({ x: 0, y: 0, rotationDeg: 0, z: 400, diameterCm: 400 });
  });

  it("caps hostile sizes: 10k objects, 100k points, and a 5 MB site with unknown fields", () => {
    const many = clean(site(Array.from({ length: 10000 }, (_, i) => pot(`o${i}`, i, 0))))!;
    expect(many.objects).toHaveLength(5000);
    // Under the byte cap, the object count alone caps.
    const counted = site(Array.from({ length: 6000 }, (_, i) => pot(`o${i}`, 0, 0)));
    expect(siteByteSize(counted)).toBeLessThan(1024 * 1024);
    expect(clean(counted)!.objects).toHaveLength(5000);
    const longLine = clean(site([path("p", 0, 0, Array.from({ length: 100000 }, (_, i) => [i, i] as [number, number]))]))!;
    expect((longLine.objects[0] as SiteLineObject).points).toHaveLength(500);
    const lines = clean(site(Array.from({ length: 200 }, (_, i) => path(`l${i}`, 0, 0, Array.from({ length: 500 }, (_, j) => [j, i] as [number, number])))))!;
    expect(lines.objects.reduce((n, o) => n + (o as SiteLineObject).points.length, 0)).toBe(50000);
    const huge = site(Array.from({ length: 5000 }, (_, i) => ({
      ...pot(`o${String(i).padStart(4, "0")}`, i, 0, i % 2 ? T1 : T2), notes: "x".repeat(2000), junk: "y".repeat(500),
    }) as unknown as SiteObject));
    expect(siteByteSize(huge)).toBeGreaterThan(5 * 1024 * 1024);
    const capped = clean(huge)!;
    expect(siteByteSize(capped)).toBeLessThanOrEqual(1024 * 1024);
    expect(capped.objects.length).toBeGreaterThan(400);
    expect(JSON.stringify(capped)).not.toContain("junk");
    // Kept by (updatedAt desc, id): only the newer half survives, the smallest ids first.
    expect(capped.objects.every((o) => o.updatedAt === T2)).toBe(true);
    expect(capped.objects[0].id).toBe("o0000");
    expect(clean(capped)).toEqual(capped);
  });

  it("drops orphan bed placements, forces bed ids and keeps one placement per bed (newer wins, then smaller id)", () => {
    const s = clean(site([
      { ...placement("b1", 0, 0, T1), id: "zzz" },
      { ...placement("b1", 50, 0, T2), id: "yyy" },
      placement("gone", 0, 0),
      { ...placement("b2", 1, 0, T1), id: "b" },
      { ...placement("b2", 2, 0, T1), id: "a" },
      { ...pot("so-bed-b1", 5, 5) },
      pot("dup", 1, 1), pot("dup", 2, 2),
      { ...pot("x", 3, 3), id: 42 } as never,
    ]))!;
    const beds = s.objects.filter((o): o is SiteBedObject => o.kind === "bed");
    expect(beds.map((o) => [o.id, o.x])).toEqual([["so-bed-b1", 50], ["so-bed-b2", 2]]);
    const pots = s.objects.filter((o) => o.kind === "pot");
    // A non-bed object cannot squat a bed id; ids are regenerated deterministically; duplicates keep the first.
    expect(pots.map((o) => o.id).filter((id) => id.startsWith("so-bed-"))).toEqual([]);
    expect(pots.filter((o) => o.id === "dup").map((o) => o.x)).toEqual([1]);
    expect(pots).toHaveLength(3);
    expect(pots[2].id).toMatch(/^so-[0-9a-z]+$/);
    expect(clean(s)).toEqual(s);
  });

  it("checks image refs and fields; a bad image becomes null", () => {
    const image = { ref: "photo:site-abcdefgh12", sourceHash: "abcdefgh12", processing: 1, mime: "image/jpeg", bytes: 1000, widthPx: 3000, heightPx: 2000, cmPerPx: 2, x: 0, y: 0, rotationDeg: 0, opacity: 5, thumbRef: "photo:x" };
    const ok = clean(site([], { image: image as never }))!;
    expect(ok.image).toMatchObject({ ref: image.ref, opacity: 1 });
    expect(ok.image).not.toHaveProperty("thumbRef");
    for (const bad of [
      { ref: "photo:1234-1" }, { ref: "photo:site-ABC" }, { ref: "javascript:alert(1)" }, { sourceHash: "x" }, { processing: 0 },
      { mime: "image/svg+xml" }, { cmPerPx: 0.01 }, { cmPerPx: 900 }, { widthPx: 0 }, { heightPx: 1.5 },
    ]) {
      expect(clean(site([], { image: { ...image, ...bad } as never }))!.image).toBeNull();
    }
    expect(clean(site([], { image: null }))!.image).toBeNull();
    expect(clean(site([]))!).not.toHaveProperty("image");
    expect(siteImageRefs([garden([], ok)])).toEqual(new Set(["photo:site-abcdefgh12", "photo:site-abcdefgh12-t"]));
  });

  it("clamps future stamps to now + 1 day", () => {
    const FUTURE = "9999-12-31T00:00:00.000Z";
    const s = clean(site([pot("a", 0, 0, FUTURE)], { updatedAt: FUTURE, imageUpdatedAt: FUTURE, removed: { z: FUTURE } }))!;
    const max = new Date(NOW + 86_400_000).toISOString();
    expect([s.updatedAt, s.imageUpdatedAt, s.removed!.z, s.objects[0].updatedAt]).toEqual([max, max, max, max]);
    // A clamped stamp no longer beats a real edit made two days later.
    const later = new Date(NOW + 2 * 86_400_000).toISOString();
    const merged = mergeSite({ site: s }, { site: site([pot("a", 99, 0, later)], { updatedAt: later }) }, new Set(), NOW + 2 * 86_400_000);
    expect(merged.site!.objects[0].x).toBe(99);
    // A future siteRemovedAt no longer deletes a map created tomorrow + 2 days.
    const g = normalizeGardens([{ ...garden([]), siteRemovedAt: FUTURE }], [], { now: NOW }).gardens[0];
    expect(g.siteRemovedAt).toBe(max);
    const fresh = site([pot("n", 0, 0, later)], { updatedAt: later });
    expect(mergeSite({ siteRemovedAt: g.siteRemovedAt }, { site: fresh }, new Set(), NOW + 2 * 86_400_000).site!.objects).toHaveLength(1);
    // Invalid siteRemovedAt is dropped.
    expect(normalizeGardens([{ ...garden([]), siteRemovedAt: "yesterday" }], [], { now: NOW }).gardens[0]).not.toHaveProperty("siteRemovedAt");
  });

  it("keeps a newer version verbatim within 1 MB, drops it otherwise", () => {
    const v2 = { version: 2, layers: [{ kind: "future", x: 1 }], extra: "kept" };
    expect(clean(v2)).toEqual(v2);
    expect(clean({ version: 2, blob: "x".repeat(1024 * 1024) })).toBeUndefined();
    expect(clean([v2])).toBeUndefined();
    expect(clean({ ...v2, version: "2" })).toBeUndefined();
  });

  it("caps tombstones at 256: equal times keep the smallest ids, in both merge orders", () => {
    const removed = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`t${String(i).padStart(3, "0")}`, T1]));
    const s = clean(site([], { removed }))!;
    const expected = Array.from({ length: 256 }, (_, i) => `t${String(i).padStart(3, "0")}`);
    expect(Object.keys(s.removed!)).toEqual(expected);
    const half = (from: number, to: number) => Object.fromEntries(Object.entries(removed).slice(from, to));
    const a = site([], { removed: half(150, 300) });
    const b = site([], { removed: half(0, 150) });
    expect(Object.keys(mergeSite({ site: a }, { site: b }, new Set(), NOW).site!.removed!)).toEqual(expected);
    expect(Object.keys(mergeSite({ site: b }, { site: a }, new Set(), NOW).site!.removed!)).toEqual(expected);
    // Newer tombstones win over older ones.
    const newer = clean(site([], { removed: { ...removed, zzz: T2 } }))!;
    expect(newer.removed!.zzz).toBe(T2);
    expect(Object.keys(newer.removed!)).toHaveLength(256);
  });

  it("is idempotent for a given now", () => {
    const r = rng(11);
    for (let i = 0; i < 30; i++) {
      const objects = Array.from({ length: 20 }, (_, j) => {
        const k = r.int(5);
        const x = r.next() * 1e6 - 5e5;
        return k === 0 ? pot(`p${j}`, x, r.next() * 99.99, r.pick([T1, T2, "bad", "9999-01-01T00:00:00Z"]), { rotationDeg: r.next() * 1000 - 500 })
          : k === 1 ? building(`b${j}`, x, 1, r.next() * 1e6, r.next() * 5)
            : k === 2 ? path(`l${j}`, x, 2, [[r.next(), r.next()], [r.next() * 1e7, 0], [0, Number.NaN]])
              : k === 3 ? placement(r.pick(["b1", "b2", "gone"]), x, 3, r.pick([T1, T2]))
                : ({ id: `w${j}`, kind: "water", x, y: 4, rotationDeg: 0, z: 500, updatedAt: T1, waterKind: r.pick(["tap", "lake"]), capacityL: r.next() * 500 }) as SiteObject;
      });
      const once = clean(site(objects, { northDeg: r.next() * 900, snapStepCm: 15.2399, removed: { a: T1, b: "nope" } }))!;
      expect(clean(once)).toEqual(once);
      expect(clean(JSON.parse(JSON.stringify(once)))).toEqual(once);
    }
  });
});

// --- mergeSite ---------------------------------------------------------------------

describe("mergeSite", () => {
  const BEDS = new Set(["b1", "b2"]);
  const merge = (a: SiteLayer | undefined, b: SiteLayer | undefined, extra: { ra?: string; rb?: string } = {}) =>
    mergeSite({ site: a, siteRemovedAt: extra.ra }, { site: b, siteRemovedAt: extra.rb }, BEDS, NOW);

  afterEach(() => vi.restoreAllMocks());

  it("per object, the newer updatedAt wins; objects on one side are kept", () => {
    const a = site([pot("x", 1, 0, T2), pot("onlyA", 0, 0, T1)]);
    const b = site([pot("x", 2, 0, T1), pot("onlyB", 0, 0, T3)]);
    const m = merge(a, b).site!;
    expect(m.objects.map((o) => [o.id, o.x])).toEqual([["onlyA", 0], ["onlyB", 0], ["x", 1]]);
    expect(merge(b, a)).toEqual(merge(a, b));
  });

  it("equal stamps (all-EPOCH, as after sanitising old data) are resolved by content hash, symmetrically", () => {
    const a = site([pot("x", 1, 0, SITE_EPOCH), pot("y", 5, 5, SITE_EPOCH)], { updatedAt: SITE_EPOCH, northDeg: 10 });
    const b = site([pot("x", 2, 0, SITE_EPOCH), pot("y", 5, 5, SITE_EPOCH, { notes: "n" })], { updatedAt: SITE_EPOCH, northDeg: 20 });
    const ab = merge(a, b);
    expect(ab).toEqual(merge(b, a));
    const x = ab.site!.objects.find((o) => o.id === "x")!;
    const winner = objectContentHash(pot("x", 1, 0, SITE_EPOCH)) < objectContentHash(pot("x", 2, 0, SITE_EPOCH)) ? 1 : 2;
    expect(x.x).toBe(winner);
    expect([10, 20]).toContain(ab.site!.northDeg);
  });

  it("a tombstone beats an older edit and loses to a newer one", () => {
    const deleted = site([], { removed: { x: T2, y: T2 } });
    const other = site([pot("x", 1, 0, T1), pot("y", 1, 0, T3)]);
    const m = merge(deleted, other).site!;
    expect(m.objects.map((o) => o.id)).toEqual(["y"]);
    expect(m.removed).toEqual({ x: T2, y: T2 });
    expect(merge(other, deleted)).toEqual(merge(deleted, other));
  });

  it("the same bed placed on two devices is one object; placements of missing beds are pruned", () => {
    const a = site([placement("b1", 0, 0, T1)]);
    const b = site([placement("b1", 300, 0, T2), placement("gone", 0, 0, T3)]);
    const m = merge(a, b).site!;
    expect(m.objects).toEqual([placement("b1", 300, 0, T2)]);
  });

  it("orphan placements are pruned after the bed union (mergeGarden)", async () => {
    const { mergeGarden } = await import("@/lib/plantings");
    const local = garden([bed("b1", 0, 0, 2, 2)], site([placement("b1", 0, 0)]));
    const remote = garden([bed("b2", 0, 1, 2, 2)], site([placement("b2", 100, 0, T2), placement("b3", 0, 0, T2)]));
    const merged = mergeGarden(local, remote, NOW);
    expect(merged.beds.map((b) => b.id)).toEqual(["b1", "b2"]);
    expect(merged.site!.objects.map((o) => o.id)).toEqual(["so-bed-b1", "so-bed-b2"]);
  });

  it("two simulated devices end up deep-equal", () => {
    const base = site([pot("p", 0, 0, T1), placement("b1", 0, 0, T1)]);
    const devA = site([pot("p", 10, 0, T2), placement("b1", 0, 0, T1), pot("a", 0, 0, T2)], { updatedAt: T2, northDeg: 15 });
    const devB = site([placement("b1", 40, 0, T3), pot("b", 0, 0, T3)], { removed: { p: T3 } });
    const onA = merge(merge(devA, base).site, devB);
    const onB = merge(merge(devB, base).site, devA);
    expect(onA).toEqual(onB);
    expect(onA.site!.objects.map((o) => o.id).sort()).toEqual(["a", "b", "so-bed-b1"]);
    expect(onA.site!.northDeg).toBe(15);
  });

  it("a merge over the product cap loses nothing", () => {
    const a = site(Array.from({ length: 400 }, (_, i) => pot(`a${i}`, i, 0)));
    const b = site(Array.from({ length: 400 }, (_, i) => pot(`b${i}`, i, 0)));
    const m = merge(a, b).site!;
    expect(m.objects).toHaveLength(800);
    expect(siteLimits(m, [garden([], m)]).cause).toBe("objects");
  });

  it("delete map: no resurrection, later additions survive, and an undone delete wins", () => {
    // A had the map, deleted it at T2 and pushed. B still has the unchanged map.
    const map = site([pot("p", 0, 0, T1), placement("b1", 0, 0, T1)], { image: null, imageUpdatedAt: T1 });
    expect(merge(undefined, map, { ra: T2 })).toEqual({ siteRemovedAt: T2 });
    expect(merge(map, undefined, { rb: T2 })).toEqual({ siteRemovedAt: T2 });
    // B added an object after the delete: only that object survives.
    const mapPlus = site([...map.objects, pot("late", 5, 5, T3)]);
    const m = merge(undefined, mapPlus, { ra: T2 });
    expect(m.site!.objects.map((o) => o.id)).toEqual(["late"]);
    expect(m.site).toMatchObject({ northDeg: 0, snapStepCm: 50, snap: true });
    expect(m.site).not.toHaveProperty("image");
    // A undid the delete after its push: everything re-stamped T3 > T2, so it beats B's stale map.
    const undone = { ...map, updatedAt: T3, imageUpdatedAt: T3, objects: map.objects.map((o) => ({ ...o, updatedAt: T3 })) };
    const r = merge(undone, map, { ra: T2 });
    expect(r.site!.objects.map((o) => o.id).sort()).toEqual(["p", "so-bed-b1"]);
    expect(r.siteRemovedAt).toBe(T2);
  });

  it("draws no random ids and reads no clock", () => {
    const uuid = vi.spyOn(globalThis.crypto, "randomUUID");
    const random = vi.spyOn(Math, "random");
    const now = vi.spyOn(Date, "now");
    merge(site([pot("x", 1, 0, T2), { ...pot("y", 0, 0), id: 7 } as never]), site([pot("x", 2, 0, T1)], { removed: { q: T1 } }), { ra: T1 });
    sanitizeSite(site([{ ...pot("y", 0, 0), id: 7 } as never]), live, NOW);
    expect(uuid).not.toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
  });
});

describe("normalizeGardens step 6", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sanitises sites and reads the clock once per call (or never when now is given)", () => {
    const gardens = Array.from({ length: 10 }, (_, i) => ({ ...garden([bed(`b${i}`, 0, 0, 2, 2)], site([placement(`b${i}`, 0, 0), placement("gone", 0, 0)])), id: `g${i}` }));
    const spy = vi.spyOn(Date, "now");
    const out = normalizeGardens(gardens, []);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(out.gardens.every((g) => g.site!.objects.length === 1)).toBe(true);
    spy.mockClear();
    normalizeGardens(gardens, [], { now: NOW });
    expect(spy).not.toHaveBeenCalled();
  });

  it("leaves gardens without a map untouched and removes broken sites", () => {
    const g = garden([]);
    const out = normalizeGardens([g, { ...g, id: "g2", site: "broken" }], [], { now: NOW }).gardens;
    expect(out[0]).not.toHaveProperty("site");
    expect(out[0]).not.toHaveProperty("siteRemovedAt");
    expect(out[1]).not.toHaveProperty("site");
  });
});

describe("limits", () => {
  it("siteLimits reports objects, points, bytes and total in that order; exceedsLimits refuses only growth over a cap", () => {
    const small = site([pot("a", 0, 0)]);
    expect(siteLimits(small, [garden([], small)])).toMatchObject({ objects: 1, points: 0, cause: null });
    const full = site(Array.from({ length: 500 }, (_, i) => pot(`p${i}`, i, 0)));
    expect(siteLimits(full, []).cause).toBe("objects");
    const lines = site(Array.from({ length: 10 }, (_, i) => path(`l${i}`, 0, 0, Array.from({ length: 500 }, (_, j) => [j, 0] as [number, number]))));
    expect(siteLimits(lines, []).cause).toBe("points");
    const heavy = site(Array.from({ length: 130 }, (_, i) => pot(`n${i}`, i, 0, T1, { notes: "x".repeat(2000) })));
    expect(siteLimits(heavy, []).cause).toBe("bytes");
    const others = [1, 2, 3, 4].map((i) => ({ ...garden([], site(Array.from({ length: 125 }, (_, j) => pot(`g${i}-${j}`, j, 0, T1, { notes: "x".repeat(2000) })))), id: `o${i}` }));
    const r = siteLimits(small, [...others, garden([], small)]);
    expect(r.cause).toBe("total");
    expect(r.totalBytes).toBe(siteByteSize(small) + others.reduce((n, g) => n + siteByteSize(g.site!), 0));
    // At both caps the first one in the order is reported.
    expect(siteLimits(full, others).cause).toBe("objects");

    const plusOne = { ...full, objects: [...full.objects, pot("extra", 0, 0)] };
    expect(exceedsLimits(full, plusOne, [])).toBe("objects");
    expect(exceedsLimits(plusOne, full, [])).toBeNull(); // shrinking
    expect(exceedsLimits(plusOne, { ...plusOne, objects: plusOne.objects.map((o, i) => (i === 0 ? { ...o, x: 99999 } : o)) }, [])).toBeNull(); // same count
    expect(exceedsLimits(small, { ...small, objects: [...small.objects, pot("b", 0, 0)] }, others)).toBe("total");
    expect(exceedsLimits(undefined, small, [])).toBeNull();
  });
});

describe("review round 1 regressions", () => {
  const v2 = (updatedAt: string, extra: Record<string, unknown> = {}) => ({ version: 2, objects: "opaque", updatedAt, ...extra }) as unknown as SiteLayer;

  it("a deleted newer-version map does not come back; one changed after the delete survives", () => {
    expect(mergeSite({ siteRemovedAt: T2 }, { site: v2(T1) }, new Set(), NOW)).toEqual({ siteRemovedAt: T2 });
    expect(mergeSite({ site: v2(T1) }, { siteRemovedAt: T2 }, new Set(), NOW)).toEqual({ siteRemovedAt: T2 });
    expect(mergeSite({ siteRemovedAt: T2 }, { site: v2(T3) }, new Set(), NOW).site).toEqual(v2(T3));
    // A deleted v2 side no longer shadows a v1 map made after the delete.
    expect(mergeSite({ site: site([pot("n", 0, 0, T3)], { updatedAt: T3 }), siteRemovedAt: T2 }, { site: v2(T1) }, new Set(), NOW).site!.version).toBe(1);
  });

  it("a newer-version stamp in the far future does not win forever", () => {
    const FUTURE = "9999-12-31T00:00:00.000Z";
    const m = mergeSite({ site: v2(FUTURE, { tag: "future" }) }, { site: v2(T1, { tag: "real" }) }, new Set(), NOW);
    expect((m.site as unknown as { tag: string }).tag).toBe("real");
  });

  it("deeply nested newer-version sites are dropped, and the merge never throws", async () => {
    const deep = JSON.parse("[".repeat(5000) + "]".repeat(5000));
    expect(sanitizeSite({ version: 2, updatedAt: T1, deep }, live, NOW)).toBeUndefined();
    expect(sanitizeSite({ version: 2, updatedAt: T1, nest: JSON.parse("[".repeat(60) + "]".repeat(60)) }, live, NOW)).toBeDefined();
    const { mergeSanitizedSites } = await import("@/lib/site");
    const a = { version: 2, updatedAt: T1, deep } as unknown as SiteLayer;
    const b = { version: 2, updatedAt: T1, deep, other: 1 } as unknown as SiteLayer;
    expect(() => mergeSanitizedSites({ site: a }, { site: b }, new Set(), NOW)).not.toThrow();
    expect(mergeSite({ site: a }, { site: b }, new Set(), NOW)).toEqual({});
  });

  it("ids and tombstone keys that are Object.prototype members cannot delete or lose objects", async () => {
    const names = ["toString", "hasOwnProperty", "constructor", "__proto__", "valueOf"];
    const raw = JSON.parse(JSON.stringify(site([...names.map((n, i) => pot(n, i, 0)), pot("so-a", 9, 0)], { removed: { "so-zz": T1 } })));
    raw.removed = JSON.parse(`{"so-zz":"${T1}","__proto__":"${T3}","toString":"${T3}"}`);
    const s = sanitizeSite(raw, live, NOW)!;
    // Prototype-member ids are regenerated; their tombstone keys are dropped.
    expect(s.objects).toHaveLength(6);
    expect(s.objects.some((o) => names.includes(o.id))).toBe(false);
    expect(Object.keys(s.removed!)).toEqual(["so-zz"]);
    const m = mergeSite({ site: s }, { site: s }, new Set(), NOW).site!;
    expect(m.objects).toHaveLength(6);
    // Even an unsanitised object named after a prototype member survives a merge with tombstones.
    const { mergeSanitizedSites, withTombstones } = await import("@/lib/site");
    const trusted = site([pot("toString", 0, 0), pot("constructor", 0, 0)], { removed: { "so-zz": T1 } });
    expect(mergeSanitizedSites({ site: trusted }, { site: trusted }, new Set(), NOW).site!.objects.map((o) => o.id).sort()).toEqual(["constructor", "toString"]);
    expect(withTombstones(undefined, ["__proto__", "ok"], T2)).toEqual({ ok: T2 });
    expect(Object.getPrototypeOf(withTombstones(undefined, ["__proto__"], T2) ?? {})).toBe(Object.prototype);
  });

  it("the image merges symmetrically when stamps are EPOCH or absent", () => {
    const IMG = { ref: "photo:site-abcdefgh12", sourceHash: "abcdefgh12", processing: 1, mime: "image/jpeg", bytes: 1, widthPx: 10, heightPx: 10, cmPerPx: null, x: 0, y: 0, rotationDeg: 0, opacity: 0.85 } as const;
    const E = { updatedAt: SITE_EPOCH };
    const pairs: Array<[SiteLayer, SiteLayer]> = [
      [site([], E), site([], { ...E, image: null })],
      [site([], { ...E, image: IMG }), site([], { ...E, image: IMG, imageUpdatedAt: SITE_EPOCH })],
      [site([], { ...E, image: null, imageUpdatedAt: SITE_EPOCH }), site([], { ...E, image: IMG })],
      [site([], E), site([], { ...E, imageUpdatedAt: SITE_EPOCH })],
    ];
    for (const [a, b] of pairs) {
      expect(mergeSite({ site: a }, { site: b }, new Set(), NOW)).toEqual(mergeSite({ site: b }, { site: a }, new Set(), NOW));
    }
    // Neither side ever had an image: none is added.
    expect(mergeSite({ site: site([], E) }, { site: site([], E) }, new Set(), NOW).site).not.toHaveProperty("image");
  });

  it("mergeGarden does not re-sanitise: unchanged objects keep their identity", async () => {
    const { mergeGarden } = await import("@/lib/plantings");
    const objects = [pot("a", 0, 0), placement("b1", 0, 0)];
    const local = garden([bed("b1", 0, 0, 2, 2)], site(objects));
    const remote = garden([bed("b1", 0, 0, 2, 2)], site([...objects], { updatedAt: T2 }));
    const merged = mergeGarden(local, remote, NOW);
    expect(merged.site!.objects).toHaveLength(2);
    for (const o of merged.site!.objects) expect(objects).toContain(o);
  });
});
