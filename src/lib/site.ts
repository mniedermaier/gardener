/**
 * The property map's pure functions (docs/design/property-map.md §3.3):
 * geometry in centimetres, snapping, the initial layout, cloning, the
 * hostile-input sanitiser, the per-object merge with tombstones, and the
 * action-time size limits.
 *
 * Everything here is deterministic. `sanitizeSite` and `mergeSite` never read
 * the clock (they take `now`) and never draw random ids; only
 * `newSiteObjectId` (for user actions) and `cloneSite` do.
 */
import type { Bed, Garden } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type {
  SiteBedObject, SiteImage, SiteImageMime, SiteLabelObject, SiteLayer, SiteLineObject, SiteMarkerObject, SiteObject, SiteObjectKind,
  SitePoint, SiteRectObject, SiteRoundObject,
} from "@/types/site";
import { cyrb53 } from "./hash";
import { bedCellCm, plantsOnRows } from "./plantCounts";
import type { TFunction } from "i18next";
import type { Formatter } from "./format";

// --- constants ---------------------------------------------------------------------

/** Stamp for missing or invalid dates: any real edit wins over it (same value as plantings' EPOCH). */
export const SITE_EPOCH = "1970-01-01T00:00:00.000Z";

export const SITE_KINDS: readonly SiteObjectKind[] = [
  "bed", "pot", "tree", "shrub", "greenhouse", "building", "path", "water", "irrigation", "fence", "label",
];
const LINE_KINDS = new Set<SiteObjectKind>(["path", "irrigation", "fence"]);
const RECT_KINDS = new Set<SiteObjectKind>(["greenhouse", "building"]);
const ROUND_KINDS = new Set<SiteObjectKind>(["pot", "tree", "shrub"]);

/** Stacking order per kind, bottom to top (§3.1). The image is drawn below everything. */
export const DEFAULT_Z: Record<SiteObjectKind, number> = {
  path: 100, irrigation: 150, bed: 200, greenhouse: 250, building: 250, pot: 300, tree: 400, shrub: 400, fence: 450, water: 500, label: 900,
};

/** Placeholder text of the optional height field only: never written as data (§3.1, no implicit heights). */
export const HEIGHT_PLACEHOLDER_CM = { building: 600, greenhouse: 250, tree: 400, shrub: 150, fence: 150, pot: 40 } as const;

/** Defaults the builders use when a size is missing. */
export const DEFAULT_LINE_WIDTH_CM = { path: 60, irrigation: 2, fence: 5 } as const;
export const DEFAULT_DIAMETER_CM = { pot: 40, tree: 400, shrub: 150 } as const;
export const DEFAULT_RECT_CM = 300;
export const DEFAULT_LABEL_FONT_CM = 50;
/** Water sources have no size of their own; this is their drawn and hit diameter on the plan. */
export const MARKER_DIAMETER_CM = 60;

/** Product limits, enforced at action time only (§3.4). */
export const SITE_LIMITS = { objects: 500, points: 5000, bytes: 256 * 1024, totalBytes: 1024 * 1024 } as const;
/** Hostile-input caps of sanitizeSite (§13): far above the product limits, so a merge never loses data. */
export const SITE_HOSTILE_LIMITS = { objects: 5000, points: 50000, bytes: 1024 * 1024 } as const;
export const SITE_TOMBSTONE_CAP = 256;
export const SITE_TEXT_LIMITS = { name: 100, notes: 2000, text: 200, plantId: 64, id: 128 } as const;
export const LINE_POINTS_MAX = 500;
/** World coordinates are clamped to ±2 km (§4). */
export const COORD_LIMIT_CM = 200_000;
const SIZE_MIN_CM = 10;
const SIZE_MAX_CM = 100_000;
/** Shelf packing (§3.3): aisles and the maximum row width. */
export const AISLE_CM = 50;
export const ROW_MAX_CM = 1200;
/** siteBounds never reports less than 10 × 10 m. */
export const MIN_SITE_CM = 1000;

/** The hash part of a site-image key: the one pattern every site-image ref, key and file name is built from. */
export const SITE_IMAGE_HASH = "[0-9a-z]{8,32}";
/** A site image's ref (not its thumbnail's). */
export const SITE_IMAGE_REF_RE = new RegExp(`^photo:site-${SITE_IMAGE_HASH}$`);
const SOURCE_HASH_RE = /^[0-9a-z]{8,32}$/;
const MIMES: readonly SiteImageMime[] = ["image/jpeg", "image/png", "image/webp"];
const WATER_KINDS = ["tap", "rain_barrel", "pond", "well"] as const;
/** Nesting depth a newer-version site may have (it is kept verbatim and compared, §13). */
const NEWER_MAX_DEPTH = 64;
const DAY_MS = 86_400_000;
const BED_ID_PREFIX = "so-bed-";

// --- small helpers -----------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Rounded to `digits` decimals, never −0. */
function round(v: number, digits = 1): number {
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return r === 0 ? 0 : r;
}

/** Stored precision for positions and sizes: 0.1 cm. */
export function roundCm(v: number): number {
  return round(v, 1);
}

/** Clockwise degrees normalised to [0, 360) at 0.1°. */
export function normalizeDeg(v: number): number {
  if (!finite(v)) return 0;
  const r = round(((v % 360) + 360) % 360, 1);
  return r >= 360 ? 0 : r;
}

/**
 * True for ids and record keys that are safe as plain-object keys: not a
 * member of Object.prototype ("__proto__", "constructor", "toString" …), which
 * would read or write the prototype instead of an own entry.
 */
export function isSafeKey(id: string): boolean {
  return !(id in Object.prototype);
}

function own(record: Record<string, string> | undefined, id: string): string | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, id) ? record[id] : undefined;
}

/** A world coordinate: finite, clamped to ±2 km, at 0.1 cm (0 for anything else). */
export function clampCoord(v: unknown): number {
  return coord(v);
}

function coord(v: unknown, limit = COORD_LIMIT_CM): number {
  return finite(v) ? roundCm(clamp(v, -limit, limit)) : 0;
}

function sizeCm(v: unknown, fallback: number, min = SIZE_MIN_CM, max = SIZE_MAX_CM): number {
  return finite(v) ? roundCm(clamp(v, min, max)) : fallback;
}

function optSize(v: unknown, min = SIZE_MIN_CM, max = SIZE_MAX_CM): number | undefined {
  return finite(v) && v > 0 ? roundCm(clamp(v, min, max)) : undefined;
}

function optText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string" || v.length === 0) return undefined;
  return v.length > max ? v.slice(0, max) : v;
}

/** UTF-8 length of a string without allocating (lone surrogates count as U+FFFD, 3 bytes, as TextEncoder does). */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

/** JSON with sorted keys, so equal content gives equal strings. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  if (isRecord(v)) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** A 53-bit hash as a fixed-width base36 string, so string order = numeric order. */
function hash36(s: string): string {
  return cyrb53(s).toString(36).padStart(11, "0");
}

/** A valid ISO timestamp, canonicalised and clamped to [EPOCH, now + 1 day]; EPOCH when invalid. */
function stampOf(v: unknown, maxMs: number): string {
  if (typeof v !== "string" || v.length > 40 || !/^\d{4}-\d{2}-\d{2}T/.test(v)) return SITE_EPOCH;
  const ms = Date.parse(v);
  if (Number.isNaN(ms) || ms <= 0) return SITE_EPOCH;
  return new Date(Math.min(ms, maxMs)).toISOString();
}

/** `siteRemovedAt` from untrusted input: a valid ISO time clamped to ≤ now + 1 day, else undefined (§13). */
export function sanitizeSiteRemovedAt(v: unknown, now: number): string | undefined {
  const s = stampOf(v, now + DAY_MS);
  return s === SITE_EPOCH && v !== SITE_EPOCH ? undefined : s;
}

function rotate(p: SitePoint, deg: number): SitePoint {
  if (deg === 0) return [p[0], p[1]];
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
}

/** The kind groups, shared by the canvas, the handles and the inspector (one place for the lists). */
export type SiteLineKind = SiteLineObject["kind"];
export function isLineKind(k: unknown): k is SiteLineKind {
  return typeof k === "string" && LINE_KINDS.has(k as SiteObjectKind);
}
export function isLineObject(o: SiteObject): o is SiteLineObject {
  return LINE_KINDS.has(o.kind);
}
export function isRectObject(o: SiteObject): o is SiteRectObject {
  return RECT_KINDS.has(o.kind);
}
export function isRoundObject(o: SiteObject): o is SiteRoundObject {
  return ROUND_KINDS.has(o.kind);
}
const isLine = isLineObject;

/** Deterministic id of a bed's placement (§15.2): two devices placing the same bed agree. */
export function bedObjectId(bedId: string): string {
  return `${BED_ID_PREFIX}${bedId}`;
}

/** The thumbnail's ref (derived, never a field): ref + "-t" (§5.1). */
export function thumbRefOf(ref: string): string {
  return `${ref}-t`;
}

/** A random object id for user actions ("so-<uuid>"); never used by the sanitiser or the merge. */
export function newSiteObjectId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return `so-${c.randomUUID()}`;
  // crypto.randomUUID needs a secure context (the Docker image on plain http is not one).
  let rand = "";
  for (let i = 0; i < 12; i++) rand += Math.floor(Math.random() * 36).toString(36);
  return `so-${Date.now().toString(36)}-${rand}`;
}

// --- geometry ----------------------------------------------------------------------

export interface SiteCtx {
  beds: Map<string, Bed>;
  gridCellSizeCm: number;
}

/** Axis-aligned rectangle in world cm. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Corner = "nw" | "ne" | "sw" | "se";

/** A snap guide line: x = at (vertical) or y = at (horizontal), drawn from `from` to `to`. */
export interface Guide {
  axis: "x" | "y";
  at: number;
  from: number;
  to: number;
}

/**
 * An object's geometry in its local frame (before rotation and translation):
 * rect from (0, 0) to (width, height); circle and text centred on the origin;
 * line points relative to the origin.
 */
export type Shape =
  | { type: "rect"; width: number; height: number }
  | { type: "circle"; radius: number }
  | { type: "text"; width: number; height: number }
  | { type: "line"; points: SitePoint[]; width: number; closed: boolean };

/** The context the geometry needs, from a garden and the global cell size. */
export function siteCtx(garden: Pick<Garden, "beds">, gridCellSizeCm: number): SiteCtx {
  return { beds: new Map(garden.beds.map((b) => [b.id, b])), gridCellSizeCm };
}

/**
 * A bed's real size: cells × the bed's cell size (its own `cellSizeCm`, else
 * the global gridCellSizeCm; derived, never stored, §3.2).
 */
export function bedFootprintCm(bed: Pick<Bed, "width" | "height"> & Partial<Pick<Bed, "cellSizeCm">>, gridCellSizeCm: number): { widthCm: number; heightCm: number } {
  const n = (v: unknown) => (finite(v) && v > 0 ? Math.floor(v) : 0);
  const cm = bedCellCm(bed, gridCellSizeCm);
  const cell = finite(cm) && cm > 0 ? cm : 0;
  return { widthCm: roundCm(n(bed.width) * cell), heightCm: roundCm(n(bed.height) * cell) };
}

/** Local-frame geometry; null for a bed placement whose bed does not exist (orphan, §13). */
export function objectShape(o: SiteObject, ctx: SiteCtx): Shape | null {
  switch (o.kind) {
    case "bed": {
      const bed = ctx.beds.get(o.bedId);
      if (!bed) return null;
      const fp = bedFootprintCm(bed, ctx.gridCellSizeCm);
      return { type: "rect", width: fp.widthCm, height: fp.heightCm };
    }
    case "greenhouse":
    case "building":
      return { type: "rect", width: o.widthCm, height: o.heightCm };
    case "pot":
    case "tree":
    case "shrub":
      return { type: "circle", radius: o.diameterCm / 2 };
    case "water":
      return { type: "circle", radius: MARKER_DIAMETER_CM / 2 };
    case "label": {
      const fs = o.fontSizeCm ?? DEFAULT_LABEL_FONT_CM;
      return { type: "text", width: Math.max(1, [...o.text].length) * fs * 0.6, height: fs * 1.2 };
    }
    case "path":
    case "irrigation":
    case "fence":
      return { type: "line", points: o.points, width: o.widthCm, closed: o.closed === true };
  }
}

function unit(dx: number, dy: number): SitePoint | null {
  const len = Math.hypot(dx, dy);
  return len > 0 ? [dx / len, dy / len] : null;
}

/** A polyline buffered by width / 2 (mitred joins, miter limited to 4×), in the local frame. */
function bufferLine(points: SitePoint[], width: number, closed: boolean): SitePoint[] {
  const half = width / 2;
  const n = points.length;
  const left: SitePoint[] = [];
  const right: SitePoint[] = [];
  for (let i = 0; i < n; i++) {
    const p = points[i];
    // The nearest distinct neighbours, so repeated points do not give NaN normals.
    let din: SitePoint | null = null;
    for (let k = 1; k < n && !din; k++) {
      const j = i - k;
      if (j < 0 && !closed) break;
      const q = points[(j + n) % n];
      din = unit(p[0] - q[0], p[1] - q[1]);
    }
    let dout: SitePoint | null = null;
    for (let k = 1; k < n && !dout; k++) {
      const j = i + k;
      if (j >= n && !closed) break;
      const q = points[j % n];
      dout = unit(q[0] - p[0], q[1] - p[1]);
    }
    const d = din && dout ? unit(din[0] + dout[0], din[1] + dout[1]) ?? dout : din ?? dout ?? [1, 0];
    // Left normal of the direction; the miter grows by 1 / cos(half the turn).
    const normal: SitePoint = [-d[1], d[0]];
    const ref = dout ?? din ?? d;
    const cos = Math.abs(normal[0] * -ref[1] + normal[1] * ref[0]);
    const k = half / Math.max(cos, 0.25);
    left.push([p[0] + normal[0] * k, p[1] + normal[1] * k]);
    right.push([p[0] - normal[0] * k, p[1] - normal[1] * k]);
  }
  return [...left, ...right.toReversed()];
}

const CIRCLE_SEGMENTS = 16;

/** The object's footprint polygon in world cm (circles as a 16-gon, lines buffered by their width). */
export function objectPolygon(o: SiteObject, ctx: SiteCtx): SitePoint[] {
  const shape = objectShape(o, ctx);
  if (!shape) return [];
  let local: SitePoint[];
  switch (shape.type) {
    case "rect":
      local = [[0, 0], [shape.width, 0], [shape.width, shape.height], [0, shape.height]];
      break;
    case "text": {
      const w = shape.width / 2;
      const h = shape.height / 2;
      local = [[-w, -h], [w, -h], [w, h], [-w, h]];
      break;
    }
    case "circle":
      local = Array.from({ length: CIRCLE_SEGMENTS }, (_, i) => {
        const a = (2 * Math.PI * i) / CIRCLE_SEGMENTS;
        return [Math.cos(a) * shape.radius, Math.sin(a) * shape.radius] as SitePoint;
      });
      break;
    case "line":
      local = bufferLine(shape.points, shape.width, shape.closed);
      break;
  }
  return local.map((p) => {
    const r = rotate(p, o.rotationDeg);
    return [o.x + r[0], o.y + r[1]] as SitePoint;
  });
}

function boundsOfPoints(points: SitePoint[]): Rect {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

/** The rotated object's axis-aligned bounds in world cm (circles exact). An orphan bed is a point at its origin. */
export function objectBounds(o: SiteObject, ctx: SiteCtx): Rect {
  const shape = objectShape(o, ctx);
  if (!shape) return { x: o.x, y: o.y, width: 0, height: 0 };
  if (shape.type === "circle") return { x: o.x - shape.radius, y: o.y - shape.radius, width: 2 * shape.radius, height: 2 * shape.radius };
  return boundsOfPoints(objectPolygon(o, ctx));
}

// --- the aerial image's frame (§5.2–5.3) ----------------------------------------------------

/** cm per image px as drawn: the calibrated scale, else 1 cm/px (flagged "not to scale"). */
export function imageScale(image: Pick<SiteImage, "cmPerPx">): number {
  return image.cmPerPx ?? 1;
}

/** Image px → world cm: scaled, turned about the image's top-left, moved to (x, y). */
export function imageToWorld(image: Pick<SiteImage, "x" | "y" | "rotationDeg" | "cmPerPx">, p: SitePoint): SitePoint {
  const k = imageScale(image);
  const r = rotate([p[0] * k, p[1] * k], image.rotationDeg);
  return [image.x + r[0], image.y + r[1]];
}

/** World cm → image px (the inverse of imageToWorld). */
export function worldToImage(image: Pick<SiteImage, "x" | "y" | "rotationDeg" | "cmPerPx">, p: SitePoint): SitePoint {
  const k = imageScale(image);
  const r = rotate([p[0] - image.x, p[1] - image.y], -image.rotationDeg);
  return [r[0] / k, r[1] / k];
}

/** The image's centre in world cm. */
export function imageCentre(image: Pick<SiteImage, "x" | "y" | "rotationDeg" | "cmPerPx" | "widthPx" | "heightPx">): SitePoint {
  return imageToWorld(image, [image.widthPx / 2, image.heightPx / 2]);
}

/** The top-left (x, y) that puts the image's centre at `centre` with its current angle and scale. */
export function imageOriginFor(image: Pick<SiteImage, "rotationDeg" | "cmPerPx" | "widthPx" | "heightPx">, centre: SitePoint): SitePoint {
  const k = imageScale(image);
  const r = rotate([(image.widthPx * k) / 2, (image.heightPx * k) / 2], image.rotationDeg);
  return [round(clamp(centre[0] - r[0], -COORD_LIMIT_CM, COORD_LIMIT_CM)), round(clamp(centre[1] - r[1], -COORD_LIMIT_CM, COORD_LIMIT_CM))];
}

/** The image turned to `deg` about its centre (§5.3): the new top-left and angle. */
export function rotateImageAboutCentre(image: Pick<SiteImage, "x" | "y" | "rotationDeg" | "cmPerPx" | "widthPx" | "heightPx">, deg: number): { x: number; y: number; rotationDeg: number } {
  const rotationDeg = normalizeDeg(deg);
  const [x, y] = imageOriginFor({ ...image, rotationDeg }, imageCentre(image));
  return { x, y, rotationDeg };
}

/**
 * The calibration carried over to a re-encoded copy of the same picture
 * (§5.6, iOS transcoding): with k = newWidth / oldWidth the scale becomes
 * cmPerPx / k and the reference points (image px) are multiplied by k, so
 * `calibrate(a', b', distanceCm)` gives the new scale; the distance stays.
 * A scale that would leave 0.1–500 cm/px is dropped (null: recalibrate).
 */
export function rescaleCalibration(image: Pick<SiteImage, "cmPerPx" | "calibration" | "widthPx">, newWidthPx: number): Pick<SiteImage, "cmPerPx" | "calibration"> {
  const k = newWidthPx / image.widthPx;
  if (!finite(k) || k <= 0 || image.cmPerPx === null) return { cmPerPx: null };
  const cmPerPx = image.cmPerPx / k;
  if (!(cmPerPx >= 0.1 && cmPerPx <= 500)) return { cmPerPx: null };
  const out: Pick<SiteImage, "cmPerPx" | "calibration"> = { cmPerPx };
  if (image.calibration) {
    const { a, b, distanceCm } = image.calibration;
    out.calibration = { a: [round(a[0] * k), round(a[1] * k)], b: [round(b[0] * k), round(b[1] * k)], distanceCm };
  }
  return out;
}

/** Two aspect ratios within 1 % (§5.6: "the same picture in a different format"). */
export function sameAspect(w1: number, h1: number, w2: number, h2: number): boolean {
  const a = w1 / h1;
  const b = w2 / h2;
  return finite(a) && finite(b) && Math.abs(a - b) <= 0.01 * a;
}

/** The image's world bounds: widthPx × cmPerPx (1 cm/px uncalibrated), rotated about its top-left. */
export function siteImageBounds(image: SiteImage): Rect {
  return imageBounds(image);
}

function imageBounds(image: SiteImage): Rect {
  const k = image.cmPerPx ?? 1;
  const w = image.widthPx * k;
  const h = image.heightPx * k;
  return boundsOfPoints(([[0, 0], [w, 0], [w, h], [0, h]] as SitePoint[]).map((p) => {
    const r = rotate(p, image.rotationDeg);
    return [image.x + r[0], image.y + r[1]] as SitePoint;
  }));
}

/** Objects ∪ image ∪ boundsCm, grown about its centre to at least 10 × 10 m (an empty map: 0, 0, 10 × 10 m). */
export function siteBounds(site: SiteLayer, ctx: SiteCtx): Rect {
  let r: Rect | null = null;
  for (const o of site.objects) {
    if (!objectShape(o, ctx)) continue;
    const b = objectBounds(o, ctx);
    r = r ? union(r, b) : b;
  }
  if (site.image && !site.image.hidden) r = r ? union(r, imageBounds(site.image)) : imageBounds(site.image);
  if (site.boundsCm) {
    const b = { x: 0, y: 0, width: site.boundsCm.width, height: site.boundsCm.height };
    r = r ? union(r, b) : b;
  }
  if (!r) return { x: 0, y: 0, width: MIN_SITE_CM, height: MIN_SITE_CM };
  const grow = (pos: number, len: number): [number, number] => (len >= MIN_SITE_CM ? [pos, len] : [pos - (MIN_SITE_CM - len) / 2, MIN_SITE_CM]);
  const [x, width] = grow(r.x, r.width);
  const [y, height] = grow(r.y, r.height);
  return { x, y, width, height };
}

/** The visual centre in the object's local frame. */
function localCentre(o: SiteObject, ctx: SiteCtx): SitePoint {
  const shape = objectShape(o, ctx);
  if (!shape) return [0, 0];
  if (shape.type === "rect") return [shape.width / 2, shape.height / 2];
  if (shape.type === "line") {
    const b = boundsOfPoints(shape.points);
    return [b.x + b.width / 2, b.y + b.height / 2];
  }
  return [0, 0];
}

/** The object's visual centre in world cm (rects/beds: middle; circles, markers, labels: origin; lines: middle of the points). */
export function centreOf(o: SiteObject, ctx: SiteCtx): SitePoint {
  const r = rotate(localCentre(o, ctx), o.rotationDeg);
  return [o.x + r[0], o.y + r[1]];
}

/**
 * The pose that turns the object to the absolute angle `deg` about its visual
 * centre (the stored rotation is about the origin, §2): the centre stays put.
 */
export function rotateAboutCentre(o: SiteObject, deg: number, ctx: SiteCtx): Pick<SiteObject, "x" | "y" | "rotationDeg"> {
  const rotationDeg = normalizeDeg(deg);
  const c = centreOf(o, ctx);
  const r = rotate(localCentre(o, ctx), rotationDeg);
  return { x: coord(c[0] - r[0]), y: coord(c[1] - r[1]), rotationDeg };
}

/**
 * Resizes a rect kind by dragging `handle` to `worldPt`: the opposite corner
 * stays fixed in world coordinates, rotation is kept, sides ≥ 10 cm. With
 * `keepRatio` both sides scale by the larger factor.
 */
export function resizeRect(o: SiteRectObject, handle: Corner, worldPt: SitePoint, opts: { keepRatio: boolean; stepCm?: number }): SiteRectObject {
  const local = rotate([worldPt[0] - o.x, worldPt[1] - o.y], -o.rotationDeg);
  const west = handle[1] === "w";
  const north = handle[0] === "n";
  const fx = west ? o.widthCm : 0;
  const fy = north ? o.heightCm : 0;
  let w = clamp(west ? fx - local[0] : local[0] - fx, SIZE_MIN_CM, SIZE_MAX_CM);
  let h = clamp(north ? fy - local[1] : local[1] - fy, SIZE_MIN_CM, SIZE_MAX_CM);
  if (opts.keepRatio && o.widthCm > 0 && o.heightCm > 0) {
    const k = Math.max(w / o.widthCm, h / o.heightCm);
    w = clamp(o.widthCm * k, SIZE_MIN_CM, SIZE_MAX_CM);
    h = clamp(o.heightCm * k, SIZE_MIN_CM, SIZE_MAX_CM);
  }
  // Grid snap of the sides (not of the corner: a rotated rect's corner is off the grid anyway).
  if (opts.stepCm && !opts.keepRatio) {
    w = clamp(snapValue(w, opts.stepCm), SIZE_MIN_CM, SIZE_MAX_CM);
    h = clamp(snapValue(h, opts.stepCm), SIZE_MIN_CM, SIZE_MAX_CM);
  }
  w = roundCm(w);
  h = roundCm(h);
  const origin = rotate([west ? fx - w : fx, north ? fy - h : fy], o.rotationDeg);
  return { ...o, x: coord(o.x + origin[0]), y: coord(o.y + origin[1]), widthCm: w, heightCm: h };
}

/** Grid snap from the origin: round(v / step) × step, then 0.1 cm (imperial steps do not drift). */
export function snapValue(v: number, stepCm: number): number {
  if (!finite(stepCm) || stepCm <= 0) return roundCm(v);
  return roundCm(Math.round(v / stepCm) * stepCm);
}

/**
 * Edge snap of a moving rect against others: the nearest of left/centre/right
 * (top/middle/bottom) lines within `tolCm`, per axis independently. Returns
 * the shift and one guide per snapped axis, spanning both rects.
 */
export function snapToEdges(moving: Rect, others: Rect[], tolCm: number): { dx: number; dy: number; guides: Guide[] } {
  const xs = (r: Rect) => [r.x, r.x + r.width / 2, r.x + r.width];
  const ys = (r: Rect) => [r.y, r.y + r.height / 2, r.y + r.height];
  let best: { dx?: { d: number; at: number; other: Rect }; dy?: { d: number; at: number; other: Rect } } = {};
  for (const other of others) {
    for (const m of xs(moving)) for (const t of xs(other)) {
      const d = t - m;
      if (Math.abs(d) <= tolCm && (!best.dx || Math.abs(d) < Math.abs(best.dx.d))) best = { ...best, dx: { d, at: t, other } };
    }
    for (const m of ys(moving)) for (const t of ys(other)) {
      const d = t - m;
      if (Math.abs(d) <= tolCm && (!best.dy || Math.abs(d) < Math.abs(best.dy.d))) best = { ...best, dy: { d, at: t, other } };
    }
  }
  const dx = best.dx?.d ?? 0;
  const dy = best.dy?.d ?? 0;
  const moved: Rect = { ...moving, x: moving.x + dx, y: moving.y + dy };
  const guides: Guide[] = [];
  if (best.dx) {
    const o = best.dx.other;
    guides.push({ axis: "x", at: best.dx.at, from: Math.min(moved.y, o.y), to: Math.max(moved.y + moved.height, o.y + o.height) });
  }
  if (best.dy) {
    const o = best.dy.other;
    guides.push({ axis: "y", at: best.dy.at, from: Math.min(moved.x, o.x), to: Math.max(moved.x + moved.width, o.x + o.width) });
  }
  return { dx, dy, guides };
}

/** An angle snapped to `step` degrees, normalised to [0, 360). */
export function snapAngle(deg: number, step = 15): number {
  if (!finite(step) || step <= 0) return normalizeDeg(deg);
  return normalizeDeg(Math.round(deg / step) * step);
}

// --- handles: rotation, round resize, line vertices (§7.3) ---------------------------

/**
 * The angle a rotation handle dragged to `pt` asks for: the handle sits above
 * the object in its own frame, so the angle is the clockwise direction from
 * `centre` to `pt`, measured from "up". Snapped to `step` degrees, or to 0.1°
 * when `step` is 0.
 */
export function angleFromCentre(centre: SitePoint, pt: SitePoint, step = 15): number {
  const dx = pt[0] - centre[0];
  const dy = pt[1] - centre[1];
  if (dx === 0 && dy === 0) return 0;
  const deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
  return step > 0 ? snapAngle(deg, step) : normalizeDeg(deg);
}

/** Round kinds: the diameter a radius handle dragged to `pt` asks for (centre = origin), 10 cm at least, optionally on the grid. */
export function resizeRound(o: SiteRoundObject, pt: SitePoint, stepCm?: number): number {
  const d = 2 * Math.hypot(pt[0] - o.x, pt[1] - o.y);
  const snapped = stepCm ? snapValue(d, stepCm) : d;
  return roundCm(clamp(snapped, SIZE_MIN_CM, SIZE_MAX_CM));
}

/** A line's vertices in world cm (rotated about the origin). */
export function lineWorldPoints(o: SiteLineObject): SitePoint[] {
  return o.points.map((p) => {
    const r = rotate(p, o.rotationDeg);
    return [roundCm(o.x + r[0]), roundCm(o.y + r[1])] as SitePoint;
  });
}

/** A line's pose from world vertices: the origin at the first one, no rotation, the points relative to it (Draw mode, the inspector's point list). */
export function lineFromWorld(world: readonly SitePoint[]): { x: number; y: number; rotationDeg: number; points: SitePoint[] } {
  const [ox, oy] = world[0] ?? [0, 0];
  const x = coord(ox);
  const y = coord(oy);
  return { x, y, rotationDeg: 0, points: world.map(([px, py]) => [coord(px - x), coord(py - y)] as SitePoint) };
}

/** Number of segments of a line: n − 1, plus the closing one. */
export function lineSegments(o: Pick<SiteLineObject, "points" | "closed">): number {
  return o.points.length < 2 ? 0 : o.points.length - 1 + (o.closed ? 1 : 0);
}

/**
 * Inserts a vertex in the middle of segment `segment` (from point `segment`
 * to the next, the closing segment wrapping to the first). Null when the line
 * already holds LINE_POINTS_MAX points or the segment does not exist. The site's
 * 5,000-point cap is the store's to check.
 */
export function insertLinePoint(o: SiteLineObject, segment: number): SiteLineObject | null {
  const n = o.points.length;
  if (n >= LINE_POINTS_MAX || !Number.isInteger(segment) || segment < 0 || segment >= lineSegments(o)) return null;
  const a = o.points[segment];
  const b = o.points[(segment + 1) % n];
  const mid: SitePoint = [roundCm((a[0] + b[0]) / 2), roundCm((a[1] + b[1]) / 2)];
  const points = [...o.points.slice(0, segment + 1), mid, ...o.points.slice(segment + 1)];
  return { ...o, points };
}

/**
 * Removes vertex `index`; a line keeps at least 2 points (null then). A closed
 * line with 2 points left is no longer closed. Removing the first point moves
 * the origin to the new first point, so the others stay where they are.
 */
export function removeLinePoint(o: SiteLineObject, index: number): SiteLineObject | null {
  const n = o.points.length;
  if (n <= 2 || !Number.isInteger(index) || index < 0 || index >= n) return null;
  const points = o.points.filter((_, i) => i !== index);
  const next: SiteLineObject = { ...o, points };
  if (next.closed && points.length < 3) delete next.closed;
  if (index === 0) return { ...next, ...rebase(next) };
  return next;
}

/** Moves vertex `index` to the world point `pt` (rotation and origin kept, except that the first point carries the origin with it). */
export function moveLinePoint(o: SiteLineObject, index: number, pt: SitePoint): SiteLineObject {
  if (!Number.isInteger(index) || index < 0 || index >= o.points.length) return o;
  const local = rotate([pt[0] - o.x, pt[1] - o.y], -o.rotationDeg);
  const points = o.points.map((p, i) => (i === index ? [coord(local[0]), coord(local[1])] as SitePoint : p));
  const next = { ...o, points };
  return index === 0 ? { ...next, ...rebase(next) } : next;
}

/** The same line with its origin on its first point (the points relative to it, rotation kept). */
function rebase(o: SiteLineObject): Pick<SiteLineObject, "x" | "y" | "points"> {
  const [fx, fy] = o.points[0];
  if (fx === 0 && fy === 0) return { x: o.x, y: o.y, points: o.points };
  const r = rotate([fx, fy], o.rotationDeg);
  return { x: coord(o.x + r[0]), y: coord(o.y + r[1]), points: o.points.map(([px, py]) => [coord(px - fx), coord(py - fy)] as SitePoint) };
}

function inPolygon(pt: SitePoint, poly: readonly SitePoint[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segmentDistance(p: SitePoint, a: SitePoint, b: SitePoint): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Whether the world point lies on the object (lines: within half their width, at least `slopCm`). */
export function objectContains(o: SiteObject, pt: SitePoint, ctx: SiteCtx, slopCm = 0): boolean {
  if (isLineObject(o)) {
    const world = lineWorldPoints(o);
    const reach = Math.max(o.widthCm / 2, slopCm);
    for (let i = 0; i < lineSegments(o); i++) {
      if (segmentDistance(pt, world[i], world[(i + 1) % world.length]) <= reach) return true;
    }
    // A closed fence is its outline: a press inside it is on what lies inside.
    return false;
  }
  const poly = objectPolygon(o, ctx);
  return poly.length >= 3 && inPolygon(pt, poly);
}

/** The topmost object under a world point (highest z, then the later one), or null. */
export function objectAt(objects: readonly SiteObject[], pt: SitePoint, ctx: SiteCtx, opts: { except?: string; slopCm?: number } = {}): SiteObject | null {
  let best: SiteObject | null = null;
  for (const o of objects) {
    if (o.id === opts.except || !objectContains(o, pt, ctx, opts.slopCm)) continue;
    if (!best || o.z >= best.z) best = o;
  }
  return best;
}

/** Total length of a line in cm (with the closing segment). */
export function lineLength(o: Pick<SiteLineObject, "points" | "closed">): number {
  let len = 0;
  const n = o.points.length;
  for (let i = 0; i < lineSegments(o); i++) {
    const a = o.points[i];
    const b = o.points[(i + 1) % n];
    len += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return len;
}

/**
 * The object to move keyboard focus to (§8): among objects whose centre lies
 * in that direction (strictly), the one with the smallest
 * distance-along + 2 × distance-across; ties by id. Orphan beds are skipped.
 */
export function nearestInDirection(fromId: string, dir: "up" | "down" | "left" | "right", site: SiteLayer, ctx: SiteCtx): string | null {
  const from = site.objects.find((o) => o.id === fromId);
  if (!from) return null;
  const [fx, fy] = centreOf(from, ctx);
  let best: { id: string; score: number } | null = null;
  for (const o of site.objects) {
    if (o.id === fromId || !objectShape(o, ctx)) continue;
    const [cx, cy] = centreOf(o, ctx);
    const dx = cx - fx;
    const dy = cy - fy;
    const along = dir === "right" ? dx : dir === "left" ? -dx : dir === "down" ? dy : -dy;
    const across = dir === "right" || dir === "left" ? Math.abs(dy) : Math.abs(dx);
    if (along <= 0) continue;
    const score = along + 2 * across;
    if (!best || score < best.score || (score === best.score && o.id < best.id)) best = { id: o.id, score };
  }
  return best?.id ?? null;
}

// --- layout, initial site, clone ----------------------------------------------------

/**
 * Shelf-packs beds in planner order (§3.3): 50 cm aisles, rows at most 12 m
 * wide (a wider bed gets a row of its own), starting at `origin`.
 */
export function autoLayoutBeds(beds: Bed[], gridCellSizeCm: number, origin: SitePoint, now: string): SiteBedObject[] {
  const out: SiteBedObject[] = [];
  let x = origin[0];
  let y = origin[1];
  let rowHeight = 0;
  for (const bed of beds) {
    const fp = bedFootprintCm(bed, gridCellSizeCm);
    if (x > origin[0] && x - origin[0] + fp.widthCm > ROW_MAX_CM) {
      x = origin[0];
      y += rowHeight + AISLE_CM;
      rowHeight = 0;
    }
    out.push({ id: bedObjectId(bed.id), kind: "bed", bedId: bed.id, x: coord(x), y: coord(y), rotationDeg: 0, z: DEFAULT_Z.bed, updatedAt: now });
    x += fp.widthCm + AISLE_CM;
    rowHeight = Math.max(rowHeight, fp.heightCm);
  }
  return out;
}

/** True when every bed's legacy x/y, read as cell coordinates, keeps at least one free cell to every other bed. */
function separatedCellCoordinates(beds: Bed[]): boolean {
  const cells = (v: unknown) => (finite(v) && v >= 0 && Number.isInteger(v) ? v : null);
  const rects = beds.map((b) => {
    const x = cells(b.x);
    const y = cells(b.y);
    const w = cells(b.width);
    const h = cells(b.height);
    return x === null || y === null || w === null || h === null ? null : { x, y, w, h };
  });
  if (rects.some((r) => r === null)) return false;
  const rs = rects as Array<{ x: number; y: number; w: number; h: number }>;
  for (let i = 0; i < rs.length; i++) {
    for (let j = i + 1; j < rs.length; j++) {
      const a = rs[i];
      const b = rs[j];
      const apart = a.x + a.w + 1 <= b.x || b.x + b.w + 1 <= a.x || a.y + a.h + 1 <= b.y || b.y + b.h + 1 <= a.y;
      if (!apart) return false;
    }
  }
  return true;
}

/**
 * A new site for a garden (§3.3), deterministic:
 *  1. ordinal pattern (x = 0, y = index for every bed, what the planner writes) → 3;
 *  2. legacy x/y as cell coordinates when the beds keep a free cell between them (starter garden);
 *  3. otherwise autoLayoutBeds from (0, 0).
 * `snapStepCm` defaults to 50 cm (pass 30.48 for imperial users).
 */
export function initialSite(garden: Garden, gridCellSizeCm: number, now: string, opts: { snapStepCm?: number } = {}): SiteLayer {
  const beds = garden.beds;
  const ordinal = beds.every((b, i) => b.x === 0 && b.y === i);
  let objects: SiteBedObject[];
  if (!ordinal && separatedCellCoordinates(beds)) {
    objects = beds.map((b) => ({
      id: bedObjectId(b.id), kind: "bed", bedId: b.id, x: coord(b.x * gridCellSizeCm), y: coord(b.y * gridCellSizeCm),
      rotationDeg: 0, z: DEFAULT_Z.bed, updatedAt: now,
    }));
  } else {
    objects = autoLayoutBeds(beds, gridCellSizeCm, [0, 0], now);
  }
  return { version: 1, objects, northDeg: 0, snapStepCm: opts.snapStepCm ?? 50, snap: true, updatedAt: now };
}

/**
 * A copy of a site for a duplicated garden (§3.4): bed placements follow
 * `bedIdMap` (old → new; unmapped ones are dropped), other objects get fresh
 * ids, every stamp is `now`, tombstones are not inherited. The image ref is
 * shared (blobs are immutable).
 */
export function cloneSite(site: SiteLayer, bedIdMap: Map<string, string>, now: string): SiteLayer {
  const objects: SiteObject[] = [];
  for (const o of site.objects) {
    if (o.kind === "bed") {
      const bedId = bedIdMap.get(o.bedId);
      if (bedId) objects.push({ ...o, id: bedObjectId(bedId), bedId, updatedAt: now });
    } else {
      const copy = JSON.parse(JSON.stringify(o)) as SiteObject;
      objects.push({ ...copy, id: newSiteObjectId(), updatedAt: now });
    }
  }
  const { removed: _r, image, imageUpdatedAt: _i, ...rest } = site;
  void _r; void _i;
  const clone: SiteLayer = { ...JSON.parse(JSON.stringify(rest)), objects, updatedAt: now };
  if (image !== undefined) {
    clone.image = image === null ? null : JSON.parse(JSON.stringify(image));
    clone.imageUpdatedAt = now;
  }
  return clone;
}

// --- sizes and limits ------------------------------------------------------------------

/** UTF-8 bytes of JSON.stringify(site) (§16). */
export function siteByteSize(site: SiteLayer): number {
  return utf8Length(JSON.stringify(site));
}

function pointCount(site: SiteLayer): number {
  if (!Array.isArray(site.objects)) return 0;
  let n = 0;
  for (const o of site.objects) if (isLine(o) && Array.isArray(o.points)) n += o.points.length;
  return n;
}

function objectCount(site: SiteLayer): number {
  return Array.isArray(site.objects) ? site.objects.length : 0;
}

/** Bytes of every garden's site except the ones given (matched by identity). */
function otherSitesBytes(gardens: Garden[], ...skip: Array<SiteLayer | undefined>): number {
  let n = 0;
  for (const g of gardens) if (g.site && !skip.includes(g.site)) n += siteByteSize(g.site);
  return n;
}

export type SiteLimitCause = "objects" | "points" | "bytes" | "total" | null;

/**
 * Action-time caps (§3.4). `cause` = the first cap the site is at or over, in
 * this order; null = room left. `totalBytes` counts this site plus every other
 * garden's site (`allGardens` may contain this site; it is matched by identity).
 */
export function siteLimits(site: SiteLayer, allGardens: Garden[]): {
  objects: number; points: number; bytes: number; totalBytes: number; cause: SiteLimitCause;
} {
  const objects = objectCount(site);
  const points = pointCount(site);
  const bytes = siteByteSize(site);
  const totalBytes = bytes + otherSitesBytes(allGardens, site);
  const cause: SiteLimitCause =
    objects >= SITE_LIMITS.objects ? "objects"
      : points >= SITE_LIMITS.points ? "points"
        : bytes >= SITE_LIMITS.bytes ? "bytes"
          : totalBytes >= SITE_LIMITS.totalBytes ? "total"
            : null;
  return { objects, points, bytes, totalBytes, cause };
}

/**
 * Would a write from `before` to `after` be refused? Only when it grows a
 * measure AND the result is over that cap (§3.4), so neutral and shrinking
 * writes pass even on a site over a cap. `before` undefined = a new site.
 */
export function exceedsLimits(before: SiteLayer | undefined, after: SiteLayer, allGardens: Garden[]): SiteLimitCause {
  const others = otherSitesBytes(allGardens, before, after);
  const b = before ? { objects: objectCount(before), points: pointCount(before), bytes: siteByteSize(before) } : { objects: 0, points: 0, bytes: 0 };
  const a = { objects: objectCount(after), points: pointCount(after), bytes: siteByteSize(after) };
  if (a.objects > b.objects && a.objects > SITE_LIMITS.objects) return "objects";
  if (a.points > b.points && a.points > SITE_LIMITS.points) return "points";
  if (a.bytes > b.bytes && a.bytes > SITE_LIMITS.bytes) return "bytes";
  if (a.bytes > b.bytes && a.bytes + others > SITE_LIMITS.totalBytes) return "total";
  return null;
}

/** Every live image ref plus its thumbnail ref, across all gardens (for GC, export and media sync). */
export function siteImageRefs(gardens: Garden[]): Set<string> {
  const refs = new Set<string>();
  for (const g of gardens) {
    const ref = (g.site?.image as { ref?: unknown } | null | undefined)?.ref;
    if (typeof ref === "string" && SITE_IMAGE_REF_RE.test(ref)) {
      refs.add(ref);
      refs.add(thumbRefOf(ref));
    }
  }
  return refs;
}

/** cm per image px from two points and their real distance; null when |ab| < 20 px, the distance ≤ 0 or the scale outside 0.1–500. */
export function calibrate(a: SitePoint, b: SitePoint, distanceCm: number): number | null {
  const px = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!finite(px) || px < 20 || !finite(distanceCm) || distanceCm <= 0) return null;
  const k = distanceCm / px;
  return k >= 0.1 && k <= 500 ? k : null;
}

/** cyrb53 of the object's canonical JSON (sorted keys): the merge tie-break (§15.2). */
export function objectContentHash(o: SiteObject): string {
  return hash36(canonicalJson(o));
}

// --- sanitising ------------------------------------------------------------------------

function sanitizePoints(v: unknown): SitePoint[] {
  if (!Array.isArray(v)) return [];
  const out: SitePoint[] = [];
  for (const p of v) {
    if (out.length >= LINE_POINTS_MAX) break;
    if (!Array.isArray(p) || !finite(p[0]) || !finite(p[1])) continue;
    out.push([coord(p[0]), coord(p[1])]);
  }
  return out;
}

/**
 * One object from untrusted input, rebuilt from the known fields of its kind
 * (unknown fields are dropped), or null when it cannot be kept (unknown kind,
 * a bed placement without a live bed, a line with < 2 points). `index` only
 * seeds a deterministic id for objects without a usable one. This is also the
 * object builder of the store actions.
 */
export function buildSiteObject(raw: unknown, liveBedIds: ReadonlySet<string>, now: number, index = 0): SiteObject | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind as SiteObjectKind;
  if (typeof kind !== "string" || !SITE_KINDS.includes(kind)) return null;
  const x = coord(raw.x);
  const y = coord(raw.y);
  const z = finite(raw.z) ? clamp(Math.round(raw.z), -1_000_000, 1_000_000) : DEFAULT_Z[kind];
  const base = {
    x, y, rotationDeg: normalizeDeg(finite(raw.rotationDeg) ? raw.rotationDeg : 0), z: z === 0 ? 0 : z,
    updatedAt: stampOf(raw.updatedAt, now + DAY_MS),
  };
  const common: { name?: string; notes?: string; locked?: boolean } = {};
  const notes = optText(raw.notes, SITE_TEXT_LIMITS.notes);
  if (notes !== undefined) common.notes = notes;
  if (raw.locked === true) common.locked = true;

  if (kind === "bed") {
    const bedId = raw.bedId;
    if (typeof bedId !== "string" || !bedId || bedId.length > SITE_TEXT_LIMITS.id - BED_ID_PREFIX.length || !liveBedIds.has(bedId)) return null;
    return { id: bedObjectId(bedId), kind, bedId, ...base, ...common };
  }

  const name = optText(raw.name, SITE_TEXT_LIMITS.name);
  if (name !== undefined) common.name = name;
  let id = typeof raw.id === "string" && raw.id.length > 0 && raw.id.length <= SITE_TEXT_LIMITS.id && !raw.id.startsWith(BED_ID_PREFIX) && isSafeKey(raw.id) ? raw.id : "";
  if (!id) id = `so-${cyrb53(`${index}|${kind}|${x}|${y}`).toString(36)}`;
  const height = optSize(raw.heightAboveGroundCm);

  if (RECT_KINDS.has(kind)) {
    const o: SiteRectObject = {
      id, kind: kind as "greenhouse" | "building", ...base, ...common,
      widthCm: sizeCm(raw.widthCm, DEFAULT_RECT_CM), heightCm: sizeCm(raw.heightCm, DEFAULT_RECT_CM),
    };
    if (height !== undefined) o.heightAboveGroundCm = height;
    return o;
  }
  if (ROUND_KINDS.has(kind)) {
    const k = kind as "pot" | "tree" | "shrub";
    const o: SiteRoundObject = { id, kind: k, ...base, ...common, diameterCm: sizeCm(raw.diameterCm, DEFAULT_DIAMETER_CM[k]) };
    if (height !== undefined) o.heightAboveGroundCm = height;
    if (typeof raw.plantId === "string" && raw.plantId.length > 0 && raw.plantId.length <= SITE_TEXT_LIMITS.plantId) o.plantId = raw.plantId;
    return o;
  }
  if (LINE_KINDS.has(kind)) {
    const k = kind as "path" | "irrigation" | "fence";
    const points = sanitizePoints(raw.points);
    if (points.length < 2) return null;
    // Hoses and fences are drawn thinner than the 10 cm minimum of other sizes.
    const o: SiteLineObject = { id, kind: k, ...base, ...common, points, widthCm: sizeCm(raw.widthCm, DEFAULT_LINE_WIDTH_CM[k], 1) };
    if (raw.closed === true) o.closed = true;
    if (height !== undefined) o.heightAboveGroundCm = height;
    return o;
  }
  if (kind === "water") {
    const o: SiteMarkerObject = { id, kind, ...base, ...common };
    if (typeof raw.waterKind === "string" && (WATER_KINDS as readonly string[]).includes(raw.waterKind)) o.waterKind = raw.waterKind as (typeof WATER_KINDS)[number];
    if (finite(raw.capacityL) && raw.capacityL > 0) o.capacityL = round(clamp(raw.capacityL, 0.1, 1_000_000), 1);
    return o;
  }
  // label
  const o: SiteLabelObject = { id, kind: "label", ...base, ...common, text: optText(raw.text, SITE_TEXT_LIMITS.text) ?? "" };
  const fs = optSize(raw.fontSizeCm);
  if (fs !== undefined) o.fontSizeCm = fs;
  return o;
}

function sanitizePoint(v: unknown): SitePoint | null {
  return Array.isArray(v) && finite(v[0]) && finite(v[1]) ? [round(v[0], 1), round(v[1], 1)] : null;
}

/** An image record from untrusted input, or null when any identifying field is invalid (§13). */
export function sanitizeSiteImage(raw: unknown): SiteImage | null {
  if (!isRecord(raw)) return null;
  const { ref, sourceHash, processing, mime, widthPx, heightPx, cmPerPx } = raw;
  if (typeof ref !== "string" || !SITE_IMAGE_REF_RE.test(ref)) return null;
  if (typeof sourceHash !== "string" || !SOURCE_HASH_RE.test(sourceHash)) return null;
  if (!Number.isInteger(processing) || (processing as number) < 1) return null;
  if (typeof mime !== "string" || !MIMES.includes(mime as SiteImageMime)) return null;
  const px = (v: unknown) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 20_000 ? (v as number) : null);
  const w = px(widthPx);
  const h = px(heightPx);
  if (w === null || h === null) return null;
  if (cmPerPx !== null && !(finite(cmPerPx) && cmPerPx >= 0.1 && cmPerPx <= 500)) return null;
  const image: SiteImage = {
    ref, sourceHash, processing: processing as number, mime: mime as SiteImageMime,
    bytes: finite(raw.bytes) && raw.bytes >= 0 ? Math.min(Math.round(raw.bytes), 1e9) : 0,
    widthPx: w, heightPx: h, cmPerPx: cmPerPx as number | null,
    x: coord(raw.x), y: coord(raw.y), rotationDeg: normalizeDeg(finite(raw.rotationDeg) ? raw.rotationDeg : 0),
    opacity: finite(raw.opacity) ? round(clamp(raw.opacity, 0.2, 1), 2) : 0.85,
  };
  const cal = raw.calibration;
  if (isRecord(cal)) {
    const a = sanitizePoint(cal.a);
    const b = sanitizePoint(cal.b);
    if (a && b && finite(cal.distanceCm) && cal.distanceCm > 0) image.calibration = { a, b, distanceCm: roundCm(clamp(cal.distanceCm, 0.1, 2 * COORD_LIMIT_CM)) };
  }
  if (raw.hidden === true) image.hidden = true;
  if (raw.locked === true) image.locked = true;
  return image;
}

/** Tombstones: valid ids → clamped stamps, the newest 256 kept (equal times: smaller id kept), sorted by id. */
function capTombstones(entries: Array<[string, string]>): Record<string, string> | undefined {
  const safe = entries.filter(([id]) => isSafeKey(id));
  if (safe.length === 0) return undefined;
  const kept = safe
    .sort((a, b) => (a[1] === b[1] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : a[1] < b[1] ? 1 : -1))
    .slice(0, SITE_TOMBSTONE_CAP)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const out: Record<string, string> = {};
  for (const [id, at] of kept) out[id] = at;
  return out;
}

function sanitizeTombstones(v: unknown, maxMs: number): Record<string, string> | undefined {
  if (!isRecord(v)) return undefined;
  const entries: Array<[string, string]> = [];
  for (const id of Object.keys(v)) {
    if (!isSafeKey(id) || id.length === 0 || id.length > SITE_TEXT_LIMITS.id) continue;
    entries.push([id, stampOf(v[id], maxMs)]);
  }
  return capTombstones(entries);
}

/** The snap step: 1–10,000 cm at 0.01 cm (imperial presets such as 15.24 need two decimals). */
export function sanitizeSnapStep(v: unknown): number {
  return finite(v) && v > 0 ? round(clamp(v, 1, 10_000), 2) : 50;
}

function sanitizeBoundsCm(v: unknown): { width: number; height: number } | undefined {
  if (!isRecord(v) || !finite(v.width) || !finite(v.height) || v.width <= 0 || v.height <= 0) return undefined;
  return { width: sizeCm(v.width, 0, SIZE_MIN_CM, 2 * COORD_LIMIT_CM), height: sizeCm(v.height, 0, SIZE_MIN_CM, 2 * COORD_LIMIT_CM) };
}

/** `site.northDeg`, `snapStepCm`, `snap` and `boundsCm` from untrusted input. */
export function sanitizeSiteSettings(raw: Record<string, unknown>): Pick<SiteLayer, "northDeg" | "snapStepCm" | "snap" | "boundsCm"> {
  const out: Pick<SiteLayer, "northDeg" | "snapStepCm" | "snap" | "boundsCm"> = {
    northDeg: normalizeDeg(finite(raw.northDeg) ? raw.northDeg : 0),
    snapStepCm: sanitizeSnapStep(raw.snapStepCm),
    snap: typeof raw.snap === "boolean" ? raw.snap : true,
  };
  const bounds = sanitizeBoundsCm(raw.boundsCm);
  if (bounds) out.boundsCm = bounds;
  return out;
}

function utf8Json(v: unknown): number {
  return utf8Length(JSON.stringify(v));
}

/** Newer layouts are kept verbatim (read-only) when they are a plain object within the hostile byte cap (§13). */
function keepNewer(input: Record<string, unknown>): SiteLayer | undefined {
  // Depth first, iteratively: a deeply nested value would overflow the stack of every
  // recursive walk later (JSON.stringify, the merge's canonical JSON).
  const stack: Array<[unknown, number]> = [[input, 1]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (!v || typeof v !== "object") continue;
    if (depth > NEWER_MAX_DEPTH) return undefined;
    for (const child of Array.isArray(v) ? v : Object.values(v)) if (child && typeof child === "object") stack.push([child, depth + 1]);
  }
  try {
    return utf8Json(input) <= SITE_HOSTILE_LIMITS.bytes ? (input as unknown as SiteLayer) : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeSiteWith(input: unknown, liveBedIds: ReadonlySet<string>, now: number): SiteLayer | undefined {
  if (!isRecord(input)) return undefined;
  const version = input.version;
  if (!Number.isInteger(version) || (version as number) < 1) return undefined;
  if (version !== 1) return keepNewer(input);
  const maxMs = now + DAY_MS;

  // Objects: rebuilt per kind; one placement per bed (newer updatedAt, then the smaller original id); duplicate ids keep the first.
  const raws = Array.isArray(input.objects) ? input.objects : [];
  const built: Array<{ o: SiteObject; rawId: string }> = [];
  const bestBed = new Map<string, number>();
  for (let i = 0; i < raws.length; i++) {
    const o = buildSiteObject(raws[i], liveBedIds, now, i);
    if (!o) continue;
    const rawId = isRecord(raws[i]) && typeof raws[i].id === "string" ? (raws[i].id as string) : "";
    if (o.kind === "bed") {
      const at = bestBed.get(o.bedId);
      if (at !== undefined) {
        const prev = built[at];
        const better = o.updatedAt > prev.o.updatedAt || (o.updatedAt === prev.o.updatedAt && rawId < prev.rawId);
        if (better) built[at] = { o, rawId };
        continue;
      }
      bestBed.set(o.bedId, built.length);
    }
    built.push({ o, rawId });
  }
  const seen = new Set<string>();
  let objects: SiteObject[] = [];
  for (const { o } of built) {
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    objects.push(o);
  }

  const site: SiteLayer = { version: 1, objects: [], ...sanitizeSiteSettings(input), updatedAt: stampOf(input.updatedAt, maxMs) };
  if ("image" in input && input.image !== undefined) site.image = input.image === null ? null : sanitizeSiteImage(input.image);
  if (input.imageUpdatedAt !== undefined) site.imageUpdatedAt = stampOf(input.imageUpdatedAt, maxMs);
  const removed = sanitizeTombstones(input.removed, maxMs);
  if (removed) site.removed = removed;

  // Hostile-input caps: beyond them, objects are kept by (updatedAt desc, id) until a cap is reached.
  const points = (o: SiteObject) => (isLine(o) ? o.points.length : 0);
  const totalPoints = objects.reduce((n, o) => n + points(o), 0);
  const headerBytes = siteByteSize(site);
  const sizes = objects.map((o) => utf8Json(o));
  const totalBytes = headerBytes + sizes.reduce((n, b) => n + b, 0) + Math.max(0, objects.length - 1);
  if (objects.length > SITE_HOSTILE_LIMITS.objects || totalPoints > SITE_HOSTILE_LIMITS.points || totalBytes > SITE_HOSTILE_LIMITS.bytes) {
    const order = objects.map((_, i) => i).sort((a, b) => {
      const oa = objects[a];
      const ob = objects[b];
      if (oa.updatedAt !== ob.updatedAt) return oa.updatedAt < ob.updatedAt ? 1 : -1;
      return oa.id < ob.id ? -1 : oa.id > ob.id ? 1 : 0;
    });
    const keep = new Set<number>();
    let n = 0;
    let pts = 0;
    let bytes = headerBytes;
    for (const i of order) {
      const add = sizes[i] + (n > 0 ? 1 : 0);
      if (n + 1 > SITE_HOSTILE_LIMITS.objects || pts + points(objects[i]) > SITE_HOSTILE_LIMITS.points || bytes + add > SITE_HOSTILE_LIMITS.bytes) break;
      keep.add(i);
      n += 1;
      pts += points(objects[i]);
      bytes += add;
    }
    objects = objects.filter((_, i) => keep.has(i));
  }
  site.objects = objects;
  return site;
}

/**
 * A garden's site from untrusted input (import, sync, templates, restore; §13):
 * rebuilt from known fields, numbers clamped and rounded, strings truncated,
 * stamps clamped to ≤ now + 1 day, placements of missing beds dropped, image
 * refs checked, tombstones capped at 256, and only the hostile-input caps
 * applied (never the product limits). A newer `version` is kept verbatim when
 * it is a plain object within 1 MB, else dropped. Deterministic and
 * idempotent for a given `now` (ms); never reads the clock.
 */
export function sanitizeSite(input: unknown, garden: Pick<Garden, "beds">, now: number): SiteLayer | undefined {
  const beds = Array.isArray(garden.beds) ? garden.beds : [];
  return sanitizeSiteWith(input, new Set(beds.map((b) => b?.id).filter((id): id is string => typeof id === "string")), now);
}

// --- merge ------------------------------------------------------------------------------

export interface SiteSide {
  site?: SiteLayer;
  siteRemovedAt?: string;
}

function lastChange(site: SiteLayer): string {
  let last = site.updatedAt;
  if (site.imageUpdatedAt && site.imageUpdatedAt > last) last = site.imageUpdatedAt;
  for (const o of site.objects) if (o.updatedAt > last) last = o.updatedAt;
  return last;
}

/** What survives of a site after a "Delete map" at `removedAt` (§15.2): only parts changed later. */
function sliceAfter(site: SiteLayer | undefined, removedAt: string | undefined): SiteLayer | undefined {
  if (!site || !removedAt || site.version !== 1) return site;
  if (lastChange(site) <= removedAt) return undefined;
  const objects = site.objects.filter((o) => o.updatedAt > removedAt);
  const out: SiteLayer = site.updatedAt > removedAt
    ? { ...site, objects }
    : { version: 1, objects, northDeg: 0, snapStepCm: 50, snap: true, updatedAt: site.updatedAt };
  delete out.image;
  delete out.imageUpdatedAt;
  if (site.imageUpdatedAt && site.imageUpdatedAt > removedAt) {
    if (site.image !== undefined) out.image = site.image;
    out.imageUpdatedAt = site.imageUpdatedAt;
  }
  delete out.removed;
  const removed = Object.entries(site.removed ?? {}).filter(([, at]) => at > removedAt);
  if (removed.length > 0) out.removed = Object.fromEntries(removed);
  return out;
}

/** -1 when `a` wins, 1 when `b` wins: newer stamp, then the smaller content hash, then the smaller canonical JSON. */
function pick(aStamp: string, bStamp: string, aContent: unknown, bContent: unknown): -1 | 1 {
  if (aStamp !== bStamp) return aStamp > bStamp ? -1 : 1;
  let ja: string;
  let jb: string;
  try {
    ja = canonicalJson(aContent);
    jb = canonicalJson(bContent);
  } catch {
    // Never throw inside a merge (sync would be wedged): fall back to plain JSON, then to `a`.
    try {
      ja = JSON.stringify(aContent) ?? "";
      jb = JSON.stringify(bContent) ?? "";
    } catch {
      return -1;
    }
  }
  const ha = hash36(ja);
  const hb = hash36(jb);
  if (ha !== hb) return ha < hb ? -1 : 1;
  return ja <= jb ? -1 : 1;
}

function settingsOf(site: SiteLayer) {
  return { northDeg: site.northDeg, snapStepCm: site.snapStepCm, snap: site.snap, boundsCm: site.boundsCm };
}

/**
 * Newer-version sites (kept verbatim): one that is not newer than the site
 * tombstone is dropped (a deleted v2 map must not come back); of two, the
 * newer `updatedAt` (a stamp beyond now + 1 day counts as EPOCH, so year
 * 9999 cannot win forever), then content wins.
 */
function pickNewer(a: SiteLayer | undefined, b: SiteLayer | undefined, removedAt: string | undefined, now: number): SiteLayer | undefined {
  // A verbatim site keeps its stamp, so clamping would re-clamp a year-9999 stamp to "now + 1 day"
  // on every merge and it would still win forever: a stamp beyond that counts as invalid (EPOCH).
  const stamp = (s: SiteLayer) => {
    const t = stampOf(s.updatedAt, Number.MAX_SAFE_INTEGER);
    return Date.parse(t) > now + DAY_MS ? SITE_EPOCH : t;
  };
  const newer = [a, b].filter((s): s is SiteLayer => !!s && s.version !== 1 && !(removedAt && stamp(s) <= removedAt));
  if (newer.length < 2) return newer[0];
  return pick(stamp(newer[0]), stamp(newer[1]), newer[0], newer[1]) < 0 ? newer[0] : newer[1];
}

/** Sites of other versions only reach the merge as plain objects; anything else is sanitised first. */
function isSaneSite(s: unknown): s is SiteLayer {
  return isRecord(s) && Number.isInteger(s.version) && (s.version !== 1 || (Array.isArray(s.objects) && typeof s.updatedAt === "string"));
}

/**
 * Merges the site of one garden from two sides (§15.2): the site tombstone
 * `siteRemovedAt` is max of both and slices away everything older; scalars and
 * image are last-writer-wins by their stamps; objects are a union by id with
 * the newer `updatedAt`, tombstones (union, newest per id, capped) drop
 * objects not changed after their deletion; placements of beds not in
 * `liveBedIds` are dropped. Ties go to the smaller content hash, so the result
 * does not depend on the argument order. No product caps (only the
 * sanitiser's hostile-input caps), no random ids, no clock (`now` in ms).
 * Both sides are sanitised first and the result last: the entry point for
 * untrusted input. mergeGarden uses mergeSanitizedSites instead.
 */
export function mergeSite(local: SiteSide, remote: SiteSide, liveBedIds: Set<string>, now: number): SiteSide {
  const side = (s: SiteSide): SiteSide => {
    const out: SiteSide = {};
    const site = sanitizeSiteWith(s.site, liveBedIds, now);
    if (site) out.site = site;
    if (s.siteRemovedAt !== undefined) out.siteRemovedAt = s.siteRemovedAt;
    return out;
  };
  const merged = mergeSanitizedSites(side(local), side(remote), liveBedIds, now);
  if (merged.site) {
    const site = sanitizeSiteWith(merged.site, liveBedIds, now);
    if (site) merged.site = site;
    else delete merged.site;
  }
  return merged;
}

/**
 * mergeSite for sides that are already sanitised (normalizeGardens output, the
 * store's own state): no re-sanitising before or after, and unchanged objects
 * keep their identity. A side that is not even shaped like a site is
 * sanitised anyway. The result is NOT capped by the hostile-input caps: the
 * caller normalises it (mergeGardenStates does).
 */
export function mergeSanitizedSites(local: SiteSide, remote: SiteSide, liveBedIds: Set<string>, now: number): SiteSide {
  const ra = sanitizeSiteRemovedAt(local.siteRemovedAt, now);
  const rb = sanitizeSiteRemovedAt(remote.siteRemovedAt, now);
  const removedAt = ra && rb ? (ra > rb ? ra : rb) : ra ?? rb;
  const result = (site: SiteLayer | undefined): SiteSide => {
    const out: SiteSide = {};
    if (site) out.site = site;
    if (removedAt) out.siteRemovedAt = removedAt;
    return out;
  };
  const trusted = (s: SiteLayer | undefined) => (s === undefined || isSaneSite(s) ? s : sanitizeSiteWith(s, liveBedIds, now));
  const sa = trusted(local.site);
  const sb = trusted(remote.site);
  // A layout from a newer build is never interpreted: it wins as a whole (unless deleted later).
  const newerSa = sa?.version !== 1 ? pickNewer(sa, undefined, removedAt, now) : undefined;
  const newerSb = sb?.version !== 1 ? pickNewer(sb, undefined, removedAt, now) : undefined;
  if (newerSa || newerSb) return result(pickNewer(newerSa, newerSb, removedAt, now));

  const a = sliceAfter(sa?.version === 1 ? sa : undefined, removedAt);
  const b = sliceAfter(sb?.version === 1 ? sb : undefined, removedAt);
  if (!a || !b) return result(prune(a ?? b, liveBedIds));

  const scalars = pick(a.updatedAt, b.updatedAt, settingsOf(a), settingsOf(b)) < 0 ? a : b;
  // The image compares normalised (absent = null, no stamp = EPOCH), so the result is the same in both orders.
  const imageOf = (s: SiteLayer) => ({ image: s.image ?? null, at: s.imageUpdatedAt ?? SITE_EPOCH });
  const ia = imageOf(a);
  const ib = imageOf(b);
  const image = pick(ia.at, ib.at, ia.image, ib.image) < 0 ? ia : ib;
  const hasImage = (s: SiteLayer) => s.image !== undefined || s.imageUpdatedAt !== undefined;

  const tombs = new Map<string, string>();
  for (const s of [a, b]) for (const [id, at] of Object.entries(s.removed ?? {})) {
    const prev = tombs.get(id);
    if (!prev || at > prev) tombs.set(id, at);
  }
  const removed = capTombstones([...tombs.entries()]);

  const byId = new Map<string, SiteObject>();
  for (const o of [...a.objects, ...b.objects]) {
    const prev = byId.get(o.id);
    if (!prev) { byId.set(o.id, o); continue; }
    // Identical copies (the common case: unchanged on both devices) need no canonical JSON.
    if (prev === o || (prev.updatedAt === o.updatedAt && JSON.stringify(prev) === JSON.stringify(o))) continue;
    if (pick(o.updatedAt, prev.updatedAt, o, prev) < 0) byId.set(o.id, o);
  }
  const objects = [...byId.values()]
    .filter((o) => { const at = own(removed, o.id); return !(at !== undefined && at >= o.updatedAt); })
    .filter((o) => o.kind !== "bed" || liveBedIds.has(o.bedId))
    .sort((x, y) => x.z - y.z || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

  const merged: SiteLayer = { version: 1, objects, ...settingsOf(scalars), updatedAt: scalars.updatedAt };
  if (!merged.boundsCm) delete merged.boundsCm;
  if (hasImage(a) || hasImage(b)) {
    merged.image = image.image;
    merged.imageUpdatedAt = image.at;
  }
  if (removed) merged.removed = removed;
  return result(merged);
}

/** A one-sided merge result without placements of beds that are gone (same object when there are none). */
function prune(site: SiteLayer | undefined, liveBedIds: Set<string>): SiteLayer | undefined {
  if (!site || site.version !== 1) return site;
  const objects = site.objects.filter((o) => o.kind !== "bed" || liveBedIds.has(o.bedId));
  return objects.length === site.objects.length ? site : { ...site, objects };
}

/** Tombstones with `ids` stamped `at` added (capped at 256, newest kept). */
export function withTombstones(removed: Record<string, string> | undefined, ids: string[], at: string): Record<string, string> | undefined {
  const map = new Map(Object.entries(removed ?? {}));
  for (const id of ids) map.set(id, at);
  return capTombstones([...map.entries()]);
}

// --- labels ------------------------------------------------------------------------------

/** What a bed needs you for, as on the dashboard map: ripe crops, tasks due, frost (plant ids). */
export interface SiteBedStatus {
  harvest: string[];
  tasks: number;
  frost: string[];
}

/** Translation function as siteObjectLabel uses it (i18next's TFunction fits). */
type LabelT = TFunction;

/** A clockwise angle as shown ("15°", "22,5°"). */
export function formatDeg(fmt: Pick<Formatter, "formatNumber">, deg: number): string {
  return `${fmt.formatNumber(deg, { maximumFractionDigits: 1 })}°`;
}

/** The object's size as shown: rects and beds "w × d", circles their diameter, lines their length, labels and markers none. */
export function siteObjectSize(o: SiteObject, ctx: SiteCtx, fmt: Pick<Formatter, "formatLength" | "formatDimensions">): string | null {
  const shape = objectShape(o, ctx);
  if (!shape) return null;
  if (o.kind === "water" || o.kind === "label") return null;
  if (shape.type === "rect") return fmt.formatDimensions(shape.width, shape.height);
  if (shape.type === "circle") return fmt.formatLength(shape.radius * 2);
  if (shape.type === "line") return fmt.formatLength(lineLength(shape));
  return null;
}

/** The kind as named on the map: "Baum · Apfel" when a tree, shrub or pot names its plant; a water source by its type. */
export function siteKindLabel(o: SiteObject, t: LabelT, plantName?: (id: string) => string): string {
  const kind = t(`site.kind.${o.kind}`);
  if ((o.kind === "tree" || o.kind === "shrub" || o.kind === "pot") && o.plantId && plantName) return `${kind} · ${plantName(o.plantId)}`;
  if (o.kind === "water" && o.waterKind) return `${kind} · ${t(`site.waterKind.${o.waterKind}`)}`;
  return kind;
}

/** The name a person reads for the object: bed name, label text, the object's own name, else its kind. */
export function siteObjectName(o: SiteObject, ctx: SiteCtx, t: LabelT, plantName?: (id: string) => string): string {
  if (o.kind === "bed") return ctx.beds.get(o.bedId)?.name ?? t("site.kind.bed");
  if (o.kind === "label") return o.text || t("site.kind.label");
  return o.name || siteKindLabel(o, t, plantName);
}

/**
 * The accessible name of a map object (§8), parts joined with " · " (bed
 * names are free text, so no prepositions):
 *  - beds: name · "Bed" · size · plant count · ripe / tasks / frost · rotation;
 *  - other kinds: kind · name · size · position.
 * Locked objects end in "locked". "" for an orphan bed placement.
 */
export function siteObjectLabel(
  o: SiteObject, ctx: SiteCtx, fmt: Formatter, t: LabelT,
  extra: { status?: SiteBedStatus; plantName?: (id: string) => string; plantMap?: ReadonlyMap<string, Plant> } = {},
): string {
  const { status, plantName = (id: string) => id, plantMap } = extra;
  const size = siteObjectSize(o, ctx, fmt);
  const parts: Array<string | null | false> = [];
  if (o.kind === "bed") {
    const bed = ctx.beds.get(o.bedId);
    if (!bed) return "";
    parts.push(
      bed.name, t("site.kind.bed"), size, t("site.a11y.plants", { count: plantsOnRows(bed, plantMap, ctx.gridCellSizeCm) }),
      !!status?.harvest.length && t("dashboard.mapRipe", { plants: [...new Set(status.harvest)].map(plantName).join(", ") }),
      !!status?.tasks && t("dashboard.mapTasks", { count: status.tasks }),
      !!status?.frost.length && t("dashboard.mapFrostPlants", { plants: status.frost.map(plantName).join(", ") }),
      o.rotationDeg !== 0 && t("site.a11y.rotated", { angle: formatDeg(fmt, o.rotationDeg) }),
    );
  } else {
    const [cx, cy] = centreOf(o, ctx);
    const own = o.kind === "label" ? o.text : o.name;
    parts.push(
      siteKindLabel(o, t, plantName), own || null, size,
      t("site.a11y.position", { x: fmt.formatLength(cx), y: fmt.formatLength(cy) }),
      o.rotationDeg !== 0 && t("site.a11y.rotated", { angle: formatDeg(fmt, o.rotationDeg) }),
    );
  }
  if (o.locked) parts.push(t("site.a11y.locked"));
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).join(" · ");
}

/** Objects in reading order (top to bottom, then left to right, by their bounds), orphans skipped; ties by id. */
export function readingOrder(objects: readonly SiteObject[], ctx: SiteCtx): SiteObject[] {
  const keyed = objects
    .filter((o) => objectShape(o, ctx))
    .map((o) => ({ o, b: objectBounds(o, ctx) }));
  keyed.sort((a, b) => a.b.y - b.b.y || a.b.x - b.b.x || (a.o.id < b.o.id ? -1 : a.o.id > b.o.id ? 1 : 0));
  return keyed.map((k) => k.o);
}

// --- Bed names on the map (screen px) ---------------------------------------

/** Average advance of a 12 px UI character: an estimate, enough to keep names apart. */
export const NAME_CHAR_PX = 6.8;
/** Narrower beds carry no name on the property map: a few letters no longer say anything. */
export const MAP_NAME_MIN_PX = 20;
/** A name on the property map may reach this far past each side of its bed. */
const MAP_NAME_OVERHANG_PX = 8;

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
/** The grapheme clusters of `s` (code points where Intl.Segmenter is missing). */
export function graphemes(s: string): string[] {
  return segmenter ? Array.from(segmenter.segment(s), (g) => g.segment) : [...s];
}

/**
 * `name` cut to about `maxPx` of 12 px text with an ellipsis, between
 * user-perceived characters (never inside an emoji or an accent), and the
 * estimated width of the result.
 */
export function fitName(name: string, maxPx: number): { text: string; width: number } {
  const fits = Math.max(1, Math.floor(maxPx / NAME_CHAR_PX));
  const chars = graphemes(name);
  const text = chars.length > fits ? `${chars.slice(0, Math.max(1, fits - 1)).join("").trimEnd()}…` : name;
  return { text, width: Math.min(maxPx, graphemes(text).length * NAME_CHAR_PX) };
}

/**
 * The name under a bed on the property map, for a bed `bedPx` wide on screen:
 * whole when it fits the bed plus a small overhang, else cut with an ellipsis,
 * and none below MAP_NAME_MIN_PX (at the zoom bucket's scale, about 17–24 px
 * real). Neighbours further apart than twice the overhang usually do not get
 * touching names (by the glyph-width estimate).
 */
export function mapBedName(name: string, bedPx: number): string | null {
  if (bedPx < MAP_NAME_MIN_PX || !name.trim()) return null;
  return fitName(name, bedPx + 2 * MAP_NAME_OVERHANG_PX).text;
}
