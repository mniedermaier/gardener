import type { SiteLayer, SiteObject, SitePoint } from "@/types/site";
import { isLineObject, lineWorldPoints, objectPolygon, objectShape, type SiteCtx } from "@/lib/site";
import { shadowOffsetCm, shadowPolygon, type SunSample } from "@/lib/sunlight";

/**
 * Shadows on the property map (docs/design/property-map.md §9.1): only
 * objects with a height the user entered cast one. Nothing here assumes a
 * height (§3.1 "no implicit defaults").
 */

/** The kinds that can have a height above ground (and so a shadow). */
export const SHADOW_KINDS = ["building", "greenhouse", "tree", "shrub", "fence", "pot"] as const;
type ShadowKind = (typeof SHADOW_KINDS)[number];

const canCastShadow = (o: SiteObject): o is Extract<SiteObject, { kind: ShadowKind }> =>
  (SHADOW_KINDS as readonly string[]).includes(o.kind);

/** The height the user entered, in cm; undefined when there is none (no shadow). */
export function objectHeightCm(o: SiteObject): number | undefined {
  if (!canCastShadow(o)) return undefined;
  const h = o.heightAboveGroundCm;
  return typeof h === "number" && Number.isFinite(h) && h > 0 ? h : undefined;
}

/** Objects of a kind that could cast a shadow but have no height: the sun layer says so (§3.1). */
export function objectsWithoutHeight(site: Pick<SiteLayer, "objects">): number {
  return site.objects.filter((o) => canCastShadow(o) && objectHeightCm(o) === undefined).length;
}

const round = (p: SitePoint): SitePoint => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10];

/** One quad per segment of a line, buffered by half its width (fences: a wall of their height). */
function segmentQuads(o: Extract<SiteObject, { kind: "fence" | "path" | "irrigation" }>): SitePoint[][] {
  const pts = lineWorldPoints(o);
  const half = o.widthCm / 2;
  const quads: SitePoint[][] = [];
  const n = pts.length;
  const count = n < 2 ? 0 : n - 1 + (o.closed ? 1 : 0);
  for (let i = 0; i < count; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len === 0) continue;
    const nx = (-(q[1] - p[1]) / len) * half;
    const ny = ((q[0] - p[0]) / len) * half;
    quads.push([[p[0] + nx, p[1] + ny], [q[0] + nx, q[1] + ny], [q[0] - nx, q[1] - ny], [p[0] - nx, p[1] - ny]]);
  }
  return quads;
}

/**
 * The shadow polygons of one object for the sun `sun` on a map whose north
 * is at `northDeg`: none without a height, with the sun at most 2° high, or
 * for an orphan bed placement. Rects and circles give one convex hull; a line
 * gives one per segment, so an L-shaped fence does not shade its inner corner.
 */
export function objectShadow(o: SiteObject, ctx: SiteCtx, sun: Pick<SunSample, "azimuthDeg" | "altitudeDeg">, northDeg: number): SitePoint[][] {
  const h = objectHeightCm(o);
  if (h === undefined || !objectShape(o, ctx)) return [];
  const offset = shadowOffsetCm(h, sun, northDeg);
  if (!offset) return [];
  const parts = isLineObject(o) ? segmentQuads(o) : [objectPolygon(o, ctx)];
  return parts.map((footprint) => shadowPolygon(footprint, offset).map(round));
}

/** Every shadow on the map, in the objects' order (only objects that cast one). */
export function siteShadows(site: Pick<SiteLayer, "objects" | "northDeg">, ctx: SiteCtx, sun: Pick<SunSample, "azimuthDeg" | "altitudeDeg">, northDeg = site.northDeg): Array<{ id: string; polygons: SitePoint[][] }> {
  const out: Array<{ id: string; polygons: SitePoint[][] }> = [];
  for (const o of site.objects) {
    const polygons = objectShadow(o, ctx, sun, northDeg);
    if (polygons.length) out.push({ id: o.id, polygons });
  }
  return out;
}
