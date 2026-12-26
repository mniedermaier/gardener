/**
 * Free beds (design plant-counts §4, §7.3, stage 3a): plantings as rectangles
 * on a fine grid. Pure geometry for the canvas, the map and the place action;
 * the store keeps plain keys and the stored projection like every other bed.
 *
 * Every function here is pure and deterministic; the memo caches are keyed on
 * the (immutable) arrays they read, so a new write recomputes and an unchanged
 * bed costs nothing.
 */
import type { Bed, CellKey, CellPlanting, Garden, GrownAs, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { UnitSystem } from "@/lib/units";
import {
  bedCellCm, bedCellCount, bedLayout, defaultFreePlants, defaultPlants, freeBedBytes, freeBedRefusal, GRID_LIMITS, plantsInPlanting, SQUARE_FOOT_CM, type FreeBedRefusal,
} from "@/lib/plantCounts";
import { DIRECT_CM } from "@/lib/placementValidation";
import { bedIntercrops, intercropSet } from "@/lib/layers";

/** A free bed's grid in cm: 10 cm to 30.48 cm (design §7.1; 12 in in imperial, 30 cm and a little in metric). */
export const FREE_GRID = { min: 10, max: SQUARE_FOOT_CM } as const;

/** Keys of one free-bed planting at most: history never truncates it (LIMITS.historyKeys, invariant 5). */
export const FREE_PLANTING_KEYS = 1024;

/** The grid a new free bed starts with: 10 cm, 4 in (10.16 cm) in imperial. */
export function defaultFreeCm(unitSystem: UnitSystem): number {
  return unitSystem === "imperial" ? 10.16 : 10;
}

/** A free-bed grid in the allowed range. */
export function isFreeGrid(cm: number | undefined): cm is number {
  return cm !== undefined && Number.isFinite(cm) && cm >= FREE_GRID.min && cm <= FREE_GRID.max;
}

interface ClientRect { left: number; top: number; width: number; height: number }

/**
 * The cell a drop lands on: the centre of the dragged item over the canvas
 * (a box sized to the bed), clamped into the bed; undefined without a usable
 * drop or canvas box (the caller then takes the first free spot).
 */
export function dropCell(drop: ClientRect | null | undefined, canvas: ClientRect, bed: Pick<Bed, "width" | "height">): { x: number; y: number } | undefined {
  if (!drop || !(canvas.width > 0) || !(canvas.height > 0)) return undefined;
  const cell = (centre: number, start: number, size: number, cells: number) =>
    Math.min(cells - 1, Math.max(0, Math.floor(((centre - start) / size) * cells)));
  return {
    x: cell(drop.left + drop.width / 2, canvas.left, canvas.width, bed.width),
    y: cell(drop.top + drop.height / 2, canvas.top, canvas.height, bed.height),
  };
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Keys of a rectangle, row by row. */
export function rectKeys({ x, y, w, h }: Rect): CellKey[] {
  const out: CellKey[] = [];
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) out.push(`${i}-${j}`);
  return out;
}

/**
 * The rectangle a crop gets when it is placed (design §7.3): one station at
 * its spacing, `ceil(spacing / cell) × ceil(rowSpacing / cell)` cells, never
 * more than the bed or the planting key cap. Width runs along the bed's width.
 */
export function stationRect(plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, cellCm: number, bed?: Pick<Bed, "width" | "height">): { w: number; h: number } {
  const along = plant && plant.spacingCm > 0 ? plant.spacingCm : cellCm;
  const across = plant && plant.rowSpacingCm > 0 ? plant.rowSpacingCm : along;
  // The epsilon keeps exact multiples exact (30 / 10 stays 3 despite floating point).
  let w = Math.max(1, Math.ceil(along / cellCm - 1e-9));
  let h = Math.max(1, Math.ceil(across / cellCm - 1e-9));
  if (bed) {
    w = Math.min(w, Math.max(1, Math.floor(bed.width)));
    h = Math.min(h, Math.max(1, Math.floor(bed.height)));
  }
  while (w * h > FREE_PLANTING_KEYS) {
    if (w >= h) w--; else h--;
  }
  return { w, h };
}

/** Keys a placement must not cover: the bed's paths and every key of the given rows. */
export function takenKeys(bed: Pick<Bed, "paths">, rows: readonly CellPlanting[]): Set<CellKey> {
  const taken = new Set<CellKey>(bed.paths ?? []);
  for (const r of rows) taken.add(`${r.cellX}-${r.cellY}`);
  return taken;
}

function fitsAt(taken: ReadonlySet<CellKey>, x: number, y: number, w: number, h: number): boolean {
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) if (taken.has(`${i}-${j}`)) return false;
  return true;
}

/**
 * Where a `w × h` rectangle can go (the minimal place action of stage 3a):
 * at `prefer` (its top-left, moved inside the bed) when that ground is free,
 * else the first free position row by row from the top left; null when the
 * bed has no such free spot. Worst case O(cells × w × h), a few hundred
 * thousand look-ups for a full 2,000-cell bed.
 */
export function findFreeSpot(
  bed: Pick<Bed, "width" | "height">,
  taken: ReadonlySet<CellKey>,
  size: { w: number; h: number },
  prefer?: { x: number; y: number },
): Rect | null {
  const { w, h } = size;
  const W = Math.floor(bed.width);
  const H = Math.floor(bed.height);
  if (w < 1 || h < 1 || w > W || h > H) return null;
  if (prefer) {
    const x = Math.min(Math.max(0, Math.floor(prefer.x)), W - w);
    const y = Math.min(Math.max(0, Math.floor(prefer.y)), H - h);
    if (fitsAt(taken, x, y, w, h)) return { x, y, w, h };
  }
  for (let y = 0; y + h <= H; y++) {
    for (let x = 0; x + w <= W; x++) {
      if (fitsAt(taken, x, y, w, h)) return { x, y, w, h };
    }
  }
  return null;
}

const rectCache = new WeakMap<readonly CellKey[], Rect[]>();

/**
 * A planting's keys merged into rectangles (design §7.3): row runs first,
 * then runs of equal span stacked downwards. A rectangle planting gives one
 * rectangle; a planting carved by a merge or painted by an older build gives
 * the union of a few. Memoised per keys array.
 */
export function mergeRects(keys: readonly CellKey[]): Rect[] {
  const hit = rectCache.get(keys);
  if (hit) return hit;
  const set = new Set<string>();
  const coords: Array<[number, number]> = [];
  for (const k of keys) {
    const i = k.indexOf("-");
    const x = Number(k.slice(0, i));
    const y = Number(k.slice(i + 1));
    if (!Number.isInteger(x) || !Number.isInteger(y) || set.has(k)) continue;
    set.add(k);
    coords.push([x, y]);
  }
  coords.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const used = new Set<string>();
  const out: Rect[] = [];
  for (const [x, y] of coords) {
    if (used.has(`${x}-${y}`)) continue;
    let w = 1;
    while (set.has(`${x + w}-${y}`) && !used.has(`${x + w}-${y}`)) w++;
    let h = 1;
    for (;;) {
      let full = true;
      for (let i = x; i < x + w; i++) if (!set.has(`${i}-${y + h}`) || used.has(`${i}-${y + h}`)) { full = false; break; }
      if (!full) break;
      h++;
    }
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) used.add(`${i}-${j}`);
    out.push({ x, y, w, h });
  }
  rectCache.set(keys, out);
  return out;
}

/** The largest rectangle (by area, then the first): where a planting's icon and label go. */
export function mainRect(rects: readonly Rect[]): Rect | undefined {
  let best: Rect | undefined;
  for (const r of rects) if (!best || r.w * r.h > best.w * best.h) best = r;
  return best;
}

/** One planting of a free bed as drawn: its rows grouped, its keys merged. */
export interface FreePlanting {
  /** The planting's id, or a stable fallback for rows without one. */
  id: string;
  plantingId?: string;
  plantId: string;
  variety?: string;
  keys: CellKey[];
  rects: Rect[];
  /** The first key in the projection's order: the planting's anchor for selection. */
  anchor: { x: number; y: number };
  /** "intercrop" for a planting of the intercrop layer (freeIntercrops); absent = the main layer. */
  layer?: "intercrop";
}

const groupCache = new WeakMap<readonly CellPlanting[], FreePlanting[]>();

/**
 * A free bed's crops as plantings, from the rows it shows (`bed.cells`, or
 * the rows of a month view), in order of first appearance. Rows without a
 * planting id (an older build's projection) group by crop and fields.
 * Memoised per rows array.
 */
export function freePlantings(rows: readonly CellPlanting[]): FreePlanting[] {
  const hit = groupCache.get(rows);
  if (hit) return hit;
  const byId = new Map<string, FreePlanting>();
  for (const r of rows) {
    const id = r.plantingId ?? `${r.plantId}|${r.variety ?? ""}|${r.plantedDate ?? ""}`;
    let g = byId.get(id);
    if (!g) {
      g = { id, plantingId: r.plantingId, plantId: r.plantId, variety: r.variety, keys: [], rects: [], anchor: { x: r.cellX, y: r.cellY } };
      byId.set(id, g);
    }
    g.keys.push(`${r.cellX}-${r.cellY}`);
  }
  const out = [...byId.values()];
  for (const g of out) g.rects = mergeRects(g.keys);
  groupCache.set(rows, out);
  return out;
}

/** `shown` sorted by each planting's place in the bed's intercrop layer (by id); unknown ones last, as given. */
function inLayerOrder(bed: Bed, shown: readonly Planting[]): readonly Planting[] {
  const index = new Map(bedIntercrops(bed).map((p, i) => [p.id, i]));
  const at = (p: Planting) => index.get(p.id) ?? Infinity;
  return [...shown].sort((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1));
}

const icGroupCache = new WeakMap<Bed, FreePlanting[]>();
const icShownCache = new WeakMap<Bed, WeakMap<readonly Planting[], FreePlanting[]>>();

/**
 * A free bed's intercrops as drawn (design intercropping §8.2): one FreePlanting
 * per intercrop, built from the planting itself — its usable keys (inside the
 * bed, not on a path) merged into rectangles, its crop and variety, anchored at
 * its first usable key — flagged `layer: "intercrop"`. Without `shown`, the
 * growing intercrops that every other reader counts (lib/layers.ts
 * intercropSet); with it, exactly those plantings (a month view's intercrops,
 * or a selected plan). Memoised per bed (and per `shown` array).
 */
export function freeIntercrops(bed: Bed, shown?: readonly Planting[]): FreePlanting[] {
  let perShown = shown ? icShownCache.get(bed) : undefined;
  if (shown && !perShown) icShownCache.set(bed, (perShown = new WeakMap()));
  const hit = shown ? perShown!.get(shown) : icGroupCache.get(bed);
  if (hit) return hit;
  // In the layer's order whatever order `shown` comes in, so icons that share a corner keep their places (intercropIconLayout).
  const list = shown ? inLayerOrder(bed, shown) : [...intercropSet(bed)].filter((p) => p.status === "growing");
  const paths = new Set(bed.paths ?? []);
  const out: FreePlanting[] = [];
  for (const p of list) {
    const keys = p.cells.filter((k) => {
      if (paths.has(k)) return false;
      const [x, y] = parseXY(k);
      return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < bed.width && y < bed.height;
    });
    if (keys.length === 0) continue;
    const [x, y] = parseXY(keys[0]);
    const g: FreePlanting = { id: `ic:${p.id}`, plantingId: p.id, plantId: p.plantId, keys, rects: mergeRects(keys), anchor: { x, y }, layer: "intercrop" };
    if (p.variety !== undefined) g.variety = p.variety;
    out.push(g);
  }
  if (shown) perShown!.set(shown, out);
  else icGroupCache.set(bed, out);
  return out;
}

/** One intercrop icon to place (design intercropping §8.2), sizes in screen units of the drawing. */
export interface IconBox {
  id: string;
  /** The top-right corner of the planting's largest rectangle, as a key: icons on the same corner share it. */
  corner: string;
  /** That rectangle's size. */
  w: number;
  h: number;
  /** The icon's own size (already capped to the rectangle); below the minimum it is not drawn. */
  icon: number;
}

/** Where an icon goes: an offset from the corner slot, its size (0 = not drawn) and its hit area around its centre. */
export interface IconSlot {
  dx: number;
  dy: number;
  icon: number;
  /** Shares its corner with other drawn icons (the conflict mark then sits on the icon itself). */
  shared: boolean;
  /** Extents of the hit area from the icon's centre (from the corner when not drawn); null = none. */
  hit: { left: number; right: number; top: number; bottom: number } | null;
}

/**
 * Icon layout of a free bed's intercrops (design intercropping §8.2). An icon
 * sits at the top right of its planting's largest rectangle. Intercrops on
 * the same corner (two added on the same ground) would hide each other, so
 * they share one size (the smallest of theirs) and go side by side in the
 * order of `boxes` (the layer's): leftwards, then on the next line, inside
 * the smallest of their rectangles; when they do not fit, the size shrinks
 * down to `minIcon`, and icons that still do not fit are not drawn (the
 * outline and "Intercrops here" still select them), nor are icons too small
 * to draw on a corner where others are. Hit areas are `hitPx`
 * around a lone icon; between neighbours they end halfway, so no hit area
 * covers another icon, and reach `hitPx / 2` outwards on the cluster's edges.
 */
export function intercropIconLayout(boxes: readonly IconBox[], pad: number, minIcon: number, hitPx: number): Map<string, IconSlot> {
  const half = hitPx / 2;
  const all = { left: half, right: half, top: half, bottom: half };
  const out = new Map<string, IconSlot>();
  const clusters = new Map<string, IconBox[]>();
  const tiny: IconBox[] = [];
  for (const b of boxes) {
    if (b.icon < minIcon) {
      tiny.push(b);
      continue;
    }
    const list = clusters.get(b.corner);
    if (list) list.push(b);
    else clusters.set(b.corner, [b]);
  }
  for (const list of clusters.values()) {
    if (list.length === 1) {
      out.set(list[0].id, { dx: 0, dy: 0, icon: list[0].icon, shared: false, hit: all });
      continue;
    }
    const w = Math.min(...list.map((b) => b.w));
    const h = Math.min(...list.map((b) => b.h));
    // n icons in a line take pad + n × size + (n − 1) × pad and leave 1 at the far side, as a lone icon does (side − 4).
    const fit = (size: number) => {
      const step = size + pad;
      return { step, perRow: Math.floor((w - 1) / step), rows: Math.floor((h - 1) / step) };
    };
    const maxSize = Math.min(...list.map((b) => b.icon));
    let size = maxSize;
    let f = fit(size);
    while (size > minIcon && f.perRow * f.rows < list.length) f = fit((size = Math.max(minIcon, size - 1)));
    const placed = Math.min(list.length, f.perRow * f.rows);
    // Not all fit even at the smallest size: the ones that do get the largest size that still holds them.
    while (placed < list.length && size < maxSize && fit(size + 1).perRow * fit(size + 1).rows >= placed) f = fit(++size);
    list.forEach((b, k) => {
      if (k >= placed) {
        out.set(b.id, { dx: 0, dy: 0, icon: 0, shared: true, hit: null });
        return;
      }
      const col = k % f.perRow;
      const row = Math.floor(k / f.perRow);
      const mid = f.step / 2;
      out.set(b.id, {
        dx: col * -f.step || 0,
        dy: row * f.step,
        icon: size,
        shared: placed > 1,
        hit: {
          right: col === 0 ? half : mid,
          left: col === f.perRow - 1 || k === placed - 1 ? half : mid,
          top: row === 0 ? half : mid,
          bottom: k + f.perRow >= placed ? half : mid,
        },
      });
    });
  }
  // Too small for an icon: the 44 px hit area on the corner, unless drawn icons sit there (it would cover them).
  for (const b of tiny) out.set(b.id, { dx: 0, dy: 0, icon: 0, shared: false, hit: clusters.has(b.corner) ? null : all });
  return out;
}

/** The icon boxes of drawn intercrops: their largest rectangles at `cell` units per key, icons `min(max, side - 4)`. */
export function intercropIconBoxes(groups: readonly FreePlanting[], cell: number, maxIcon: number): IconBox[] {
  return groups.flatMap((g) => {
    const r = mainRect(g.rects);
    return r ? [{ id: g.id, corner: `${r.x + r.w}-${r.y}`, w: r.w * cell, h: r.h * cell, icon: Math.min(maxIcon, Math.min(r.w, r.h) * cell - 4) }] : [];
  });
}

/**
 * Plants of a drawn planting (canvas, list "In this bed"): plantsInPlanting of
 * its planting when the rows show all of its keys, else the free layout's
 * default for the keys shown (rows of an older build, a month view's part).
 */
export function freePlantingPlants(
  g: FreePlanting,
  bed: Pick<Bed, "plantings" | "layout" | "cellSizeCm" | "intercrops">,
  plantMap: ReadonlyMap<string, Plant>,
  gridCellSizeCm: number,
): number {
  // An intercrop is looked up in its own layer (its keys drawn are its usable keys, so the counts agree).
  const layer = g.layer === "intercrop" ? (Array.isArray(bed.intercrops) ? bed.intercrops : []) : bed.plantings;
  const p = g.plantingId !== undefined ? layer.find((x) => x.id === g.plantingId) : undefined;
  const plant = plantMap.get(g.plantId);
  if (p && p.plantId === g.plantId && p.cells.length === g.keys.length) return plantsInPlanting(p, plant, bed, gridCellSizeCm);
  const cm = bedCellCm(bed, gridCellSizeCm);
  return p && p.plantId === g.plantId ? defaultPlants(p, plant, cm, g.keys.length) : defaultFreePlants(g.keys.length, plant, cm);
}

/**
 * Room left in a bed for the sowing agenda (design §5, `freeCells`): free
 * cells for every bed, plus the free area in cm² for free beds, where a crop
 * needs at least one default footprint (`fitsFreeArea`).
 */
export function bedFreeRoom(bed: Pick<Bed, "width" | "height" | "paths" | "cells" | "layout" | "cellSizeCm">, gridCellSizeCm: number): { freeCells: number; freeAreaCm2?: number; cellCm: number } {
  const freeCells = Math.max(0, bedCellCount(bed) - new Set(bed.paths ?? []).size - bed.cells.length);
  const cellCm = bedCellCm(bed, gridCellSizeCm);
  if (bedLayout(bed) !== "free") return { freeCells, cellCm };
  return { freeCells, cellCm, freeAreaCm2: freeCells * cellCm * cellCm };
}

/** A crop's default footprint fits into `freeAreaCm2` of a free bed (by area, not by shape). */
export function fitsFreeArea(freeAreaCm2: number, plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, cellCm: number): boolean {
  const { w, h } = stationRect(plant, cellCm);
  return freeAreaCm2 + 1e-6 >= w * h * cellCm * cellCm;
}

/** The largest free bed at `cellCm`, in m² (the cell cap times the cell's area): the dialog's "at most" hint. */
export function largestFreeBedM2(cellCm: number): number {
  return (GRID_LIMITS.freeBedCells * cellCm * cellCm) / 10_000;
}

/**
 * Why the bed dialog cannot save a free bed of `cols × rows` cells, or null
 * (design §7.1): above the cell cap, or the bed's crops (switching an
 * existing bed to free) over the byte budget. Uses the same check as the store.
 */
export function freeDraftRefusal(
  bed: Bed | undefined,
  layout: GrownAs,
  cellCm: number,
  cols: number,
  rows: number,
  gardens: readonly Garden[],
): FreeBedRefusal | null {
  if (layout !== "free") return null;
  const base: Bed = bed ?? { id: "\u0000new", name: "", x: 0, y: 0, width: 0, height: 0, environmentType: "outdoor_bed", cells: [], plantings: [] };
  const after: Bed = { ...base, layout: "free", cellSizeCm: cellCm, width: cols, height: rows };
  return freeBedRefusal(bed, after, gardens);
}

/** Share of the per-bed byte budget a free bed uses, 0..∞ (the editor shows it from 80 %). */
export function freeBudgetUse(bed: Pick<Bed, "cells" | "layout" | "cellSizeCm" | "intercrops">): number {
  if (bedLayout(bed) !== "free") return 0;
  return freeBedBytes(bed) / GRID_LIMITS.freeBedBytes;
}

// --- the editor (stage 3b, design §7.3, §7.4) -----------------------------------------------

/** An edge of a planting's rectangle: what a resize handle drags. */
export type FreeEdge = "left" | "right" | "top" | "bottom";

/** Why an edit of a free-bed planting did not happen. */
export type FreeEditRefusal = "taken" | "bounds" | "cap" | "budget" | "tooLarge" | "invalid" | "intercropFull";

function parseXY(k: CellKey): [number, number] {
  const i = k.indexOf("-");
  return [Number(k.slice(0, i)), Number(k.slice(i + 1))];
}

/** The keys' bounding rectangle, or null for no keys. */
export function boundingRect(keys: readonly CellKey[]): Rect | null {
  if (keys.length === 0) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const k of keys) {
    const [x, y] = parseXY(k);
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** The planting's keys form one rectangle (only then can it be resized or rotated). */
export function isRectangle(keys: readonly CellKey[]): boolean {
  return mergeRects(keys).length === 1;
}

/** The keys moved by (dx, dy) cells. */
export function shiftKeys(keys: readonly CellKey[], dx: number, dy: number): CellKey[] {
  return keys.map((k) => {
    const [x, y] = parseXY(k);
    return `${x + dx}-${y + dy}`;
  });
}

/**
 * Why a rectangle cannot hold the planting, or null when it can (the inspector's
 * fields, rotate): inside the bed, on no path or other planting (`taken`, without
 * the planting's own keys), at most FREE_PLANTING_KEYS keys.
 */
export function rectRefusal(bed: Pick<Bed, "width" | "height">, taken: ReadonlySet<CellKey>, r: Rect): "invalid" | "bounds" | "cap" | "taken" | null {
  if (![r.x, r.y, r.w, r.h].every(Number.isInteger) || r.w < 1 || r.h < 1) return "invalid";
  if (r.x < 0 || r.y < 0 || r.x + r.w > bed.width || r.y + r.h > bed.height) return "bounds";
  if (r.w * r.h > FREE_PLANTING_KEYS) return "cap";
  return fitsAt(taken, r.x, r.y, r.w, r.h) ? null : "taken";
}

/**
 * Why the keys moved by (dx, dy) cells do not fit, or null when they do: every key
 * inside the bed and on no path or other planting (`taken`, without the planting's
 * own keys). A jump straight to the target (the inspector's position fields).
 */
export function shiftRefusal(
  bed: Pick<Bed, "width" | "height">,
  taken: ReadonlySet<CellKey>,
  keys: readonly CellKey[],
  dx: number,
  dy: number,
): "taken" | "bounds" | null {
  for (const k of keys) {
    const [kx, ky] = parseXY(k);
    const ax = kx + dx;
    const ay = ky + dy;
    if (ax < 0 || ay < 0 || ax >= bed.width || ay >= bed.height) return "bounds";
    if (taken.has(`${ax}-${ay}`)) return "taken";
  }
  return null;
}

/**
 * How far a planting moves towards (dx, dy) cells (drag, arrow keys): one cell at a
 * time, first along x, then along y, stopping at the bed's edge or the first
 * neighbour (design §7.3: "the move stops at the neighbour"). Works for plantings
 * of any shape. Returns the delta reached and, when it falls short, why.
 */
export function moveReach(
  bed: Pick<Bed, "width" | "height">,
  taken: ReadonlySet<CellKey>,
  keys: readonly CellKey[],
  dx: number,
  dy: number,
): { dx: number; dy: number; stop: "taken" | "bounds" | null } {
  let x = 0;
  let y = 0;
  let stop: "taken" | "bounds" | null = null;
  const blocked = (nx: number, ny: number) => shiftRefusal(bed, taken, keys, nx, ny);
  const sx = Math.sign(dx);
  while (x !== dx) {
    const why = blocked(x + sx, y);
    if (why) { stop = why; break; }
    x += sx;
  }
  const sy = Math.sign(dy);
  while (y !== dy) {
    const why = blocked(x, y + sy);
    if (why) { stop = why; break; }
    y += sy;
  }
  return { dx: x, dy: y, stop };
}

/**
 * A rectangle with one edge moved by `delta` cells (outwards positive), one cell at a
 * time: never below one cell, never past the bed, a neighbour or the planting key
 * cap. Returns the rectangle reached and, when it falls short, why.
 */
export function resizeReach(
  bed: Pick<Bed, "width" | "height">,
  taken: ReadonlySet<CellKey>,
  r: Rect,
  edge: FreeEdge,
  delta: number,
): { rect: Rect; stop: "taken" | "bounds" | "cap" | null } {
  let cur = { ...r };
  const step = Math.sign(delta);
  for (let i = 0; i !== delta; i += step) {
    const next = { ...cur };
    if (edge === "left") { next.x -= step; next.w += step; }
    if (edge === "right") next.w += step;
    if (edge === "top") { next.y -= step; next.h += step; }
    if (edge === "bottom") next.h += step;
    if (next.w < 1 || next.h < 1) return { rect: cur, stop: null };
    if (step > 0) {
      const why = rectRefusal(bed, taken, next);
      if (why) return { rect: cur, stop: why === "invalid" ? null : why };
    }
    cur = next;
  }
  return { rect: cur, stop: null };
}

/**
 * The rectangle turned by 90° (design §7.3, "Rotate" and R): width and length
 * swapped around the same centre, moved inside the bed when it sticks out. A
 * square is unchanged. Refused when the turned rectangle meets a neighbour.
 */
export function rotateRect(bed: Pick<Bed, "width" | "height">, taken: ReadonlySet<CellKey>, r: Rect): { rect: Rect } | { refusal: FreeEditRefusal } {
  if (r.w === r.h) return { rect: r };
  if (r.h > bed.width || r.w > bed.height) return { refusal: "bounds" };
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const x = Math.min(Math.max(0, Math.round(cx - r.h / 2)), bed.width - r.h);
  const y = Math.min(Math.max(0, Math.round(cy - r.w / 2)), bed.height - r.w);
  const turned = { x, y, w: r.h, h: r.w };
  const why = rectRefusal(bed, taken, turned);
  return why ? { refusal: why } : { rect: turned };
}

/**
 * A planting of any shape as rectangles (design §7.3, "Split into rectangles"):
 * repeatedly the largest rectangle inside what is left (the maximal-rectangle
 * histogram method over the bounding box), ties to the top left. Pure; covers
 * every key exactly once. A rectangle planting gives itself.
 */
export function splitIntoRects(keys: readonly CellKey[]): Rect[] {
  const box = boundingRect(keys);
  if (!box) return [];
  const left = new Set<string>();
  for (const k of keys) left.add(k);
  const out: Rect[] = [];
  while (left.size > 0) {
    let best: Rect | null = null;
    const heights: number[] = Array.from({ length: box.w }, () => 0);
    for (let j = 0; j < box.h; j++) {
      for (let i = 0; i < box.w; i++) heights[i] = left.has(`${box.x + i}-${box.y + j}`) ? heights[i] + 1 : 0;
      // Largest rectangle in the histogram of this row (stack of increasing heights).
      const stack: number[] = [];
      for (let i = 0; i <= box.w; i++) {
        const hgt = i === box.w ? 0 : heights[i];
        while (stack.length > 0 && heights[stack[stack.length - 1]] >= hgt) {
          const top = stack.pop()!;
          const h = heights[top];
          const start = stack.length > 0 ? stack[stack.length - 1] + 1 : 0;
          const w = i - start;
          if (h > 0 && (!best || w * h > best.w * best.h)) best = { x: box.x + start, y: box.y + j - h + 1, w, h };
        }
        stack.push(i);
      }
    }
    if (!best) break;
    for (const k of rectKeys(best)) left.delete(k);
    out.push(best);
  }
  // Reading order, so the first rectangle (which keeps the planting's id) is the top-left one.
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

/** The gap between two rectangles in cells per axis (0 when they touch or overlap). */
function gapCells(a: Rect, b: Rect): [number, number] {
  const gx = Math.max(0, b.x - (a.x + a.w), a.x - (b.x + b.w));
  const gy = Math.max(0, b.y - (a.y + a.h), a.y - (b.y + b.h));
  return [gx, gy];
}

/** The shortest distance in cm between two plantings' rectangles (edge to edge). */
export function plantingGapCm(a: readonly Rect[], b: readonly Rect[], cellCm: number): number {
  let best = Infinity;
  for (const ra of a) for (const rb of b) {
    const [gx, gy] = gapCells(ra, rb);
    best = Math.min(best, Math.hypot(gx * cellCm, gy * cellCm));
  }
  return best;
}

/** Two plantings of a free bed that are bad neighbours: their ids, crops and anchors (where a list entry selects). */
export interface FreeConflict {
  a: { id: string; plantId: string; x: number; y: number };
  b: { id: string; plantId: string; x: number; y: number };
  gapCm: number;
}

/** Whether two plantings share a key (only possible when one of them is an intercrop). */
function shareKey(a: FreePlanting, b: FreePlanting): boolean {
  const [small, large] = a.keys.length <= b.keys.length ? [a.keys, b.keys] : [b.keys, a.keys];
  const set = new Set(large);
  return small.some((k) => set.has(k));
}

/**
 * The neighbour analysis of a free bed, per planting (design §5, stage 3): what
 * analyzeNeighbours does per cell for direct neighbours, with the direct radius of
 * square and free beds (DIRECT_CM, 30 cm) measured edge to edge between the
 * plantings' rectangles. Antagonists that close are a conflict, companions a good
 * pair. O(P²) over the plantings shown, never per cell.
 *
 * `intercrops` (freeIntercrops, design intercropping §7) are sources too; a pair
 * in which one is an intercrop and that shares keys is skipped (the issues
 * intercropSameCrop and intercropAntagonist speak for those).
 */
export function freeNeighbours(
  rows: readonly CellPlanting[],
  plantMap: ReadonlyMap<string, Plant>,
  cellCm: number,
  intercrops: readonly FreePlanting[] = [],
): { conflicts: FreeConflict[]; companionPairs: number } {
  const groups = intercrops.length === 0 ? freePlantings(rows) : [...freePlantings(rows), ...intercrops];
  const conflicts: FreeConflict[] = [];
  let companionPairs = 0;
  for (let i = 0; i < groups.length; i++) {
    const a = groups[i];
    const pa = plantMap.get(a.plantId);
    if (!pa) continue;
    for (let j = i + 1; j < groups.length; j++) {
      const b = groups[j];
      const pb = plantMap.get(b.plantId);
      if (!pb) continue;
      const bad = pa.antagonists.includes(pb.id) || pb.antagonists.includes(pa.id);
      const good = !bad && pa.id !== pb.id && (pa.companions.includes(pb.id) || pb.companions.includes(pa.id));
      if (!bad && !good) continue;
      if ((a.layer === "intercrop" || b.layer === "intercrop") && shareKey(a, b)) continue;
      const gapCm = plantingGapCm(a.rects, b.rects, cellCm);
      if (gapCm > DIRECT_CM + 1e-6) continue;
      if (bad) {
        conflicts.push({
          // The planting's id (a main group's id is its planting id; an intercrop's group id is prefixed).
          a: { id: a.plantingId ?? a.id, plantId: a.plantId, x: a.anchor.x, y: a.anchor.y },
          b: { id: b.plantingId ?? b.id, plantId: b.plantId, x: b.anchor.x, y: b.anchor.y },
          gapCm,
        });
      } else {
        companionPairs++;
      }
    }
  }
  return { conflicts, companionPairs };
}

/** Per planting id: the crops it conflicts with (the inspector's note, the canvas's mark). */
export function freeConflictPartners(conflicts: readonly FreeConflict[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (id: string, plantId: string) => {
    const list = out.get(id) ?? [];
    if (!list.includes(plantId)) list.push(plantId);
    out.set(id, list);
  };
  for (const c of conflicts) {
    add(c.a.id, c.b.plantId);
    add(c.b.id, c.a.plantId);
  }
  return out;
}
