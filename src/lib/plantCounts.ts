/**
 * Plant counts, per-bed cell sizes and bed layouts: the one answer to "how many
 * plants" and "how much area" for every forecast, statistic and label
 * (docs/design/plant-counts-and-free-beds.md §3.4, §3.5).
 *
 * Pure and deterministic. Classic beds (no `layout`) without counts behave
 * exactly as before counts existed: one plant per cell, `plantAreaM2` per cell
 * at the global cell size.
 *
 * This module depends on no other planner module, so lib/plantings.ts and
 * lib/metrics.ts can both import it.
 */
import type { Bed, BedLayout, CellKey, CellPlanting, Garden, GrownAs, PlantCount, Planting, RowDirection, TrellisEdge } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { UnitSystem } from "@/lib/units";

/** Limits of the grid model (§9); lib/plantings.ts LIMITS includes them. */
/** The global cell size of a new metric installation (Settings), in cm. */
export const DEFAULT_METRIC_GRID_CM = 30;

export const GRID_LIMITS = {
  /** Cell side in cm, the Settings range. */
  cellSizeMin: 10,
  cellSizeMax: 100,
  /** Cells per bed side: 50 m (the bed dialog's maximum) at the finest grid, 10 cm. */
  bedSide: 500,
  /** Cells per bed (width × height): what the bed dialog can produce, so no legitimate bed is cut. */
  bedCells: 250_000,
  /** A bed from a shared link above this is refused. */
  linkBedCells: 10_000,
  /** The planner asks before rendering a larger bed through BedGrid. */
  largeBedCells: 10_000,
  /** Cells per free bed (20 m² at 10 cm). */
  freeBedCells: 2_000,
  /** Stored projection (`bed.cells`) plus growing and planned intercrops per free bed and for all free beds, in UTF-8 bytes (action time only). */
  freeBedBytes: 256 * 1024,
  freeBedsBytes: 1024 * 1024,
  /** PlantCount.cells: at least the largest key count a planting can have. */
  countCells: 250_000,
  /** PlantCount.plants. */
  countPlants: 1_000_000,
  /** Most plants per square the count field accepts (sowings such as radishes or carrots stay well below). */
  perSquareMax: 100,
} as const;

/** Most crops on one square in the default pattern (4 × 4). */
const MAX_PER_SQUARE = 16;
const LAYOUTS: readonly BedLayout[] = ["squares", "free"];
const GROWN_AS: readonly GrownAs[] = ["grid", "squares", "free"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

export function isBedLayout(v: unknown): v is BedLayout {
  return LAYOUTS.includes(v as BedLayout);
}

export const TRELLIS_EDGES: readonly TrellisEdge[] = ["top", "right", "bottom", "left"];

export function isTrellisEdge(v: unknown): v is TrellisEdge {
  return TRELLIS_EDGES.includes(v as TrellisEdge);
}

export function isGrownAs(v: unknown): v is GrownAs {
  return GROWN_AS.includes(v as GrownAs);
}

/** Whether `keys` fill exactly one axis-aligned rectangle (no gaps, no duplicates). */
function fillsRectangle(keys: readonly CellKey[]): boolean {
  if (keys.length === 0) return false;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const k of keys) {
    const [x, y] = k.split("-").map(Number);
    if (!Number.isInteger(x) || !Number.isInteger(y)) return false;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return new Set(keys).size === keys.length && keys.length === (maxX - minX + 1) * (maxY - minY + 1);
}

/**
 * One plant across a rectangle of squares (design plant-counts §7.2): marked by `onePlant`, which only
 * the one-plant placement sets (across two or more squares), in a square bed, on keys that still form one rectangle. It is edited and
 * removed as a whole. A typed count never makes one; its count ({1, keys}) keeps older builds at one plant.
 */
export function isSquareFootprint(bed: Pick<Bed, "layout" | "cellSizeCm">, planting: Pick<Planting, "cells" | "onePlant">): boolean {
  return planting.onePlant === true && planting.cells.length > 1 && bedLayout(bed) === "squares" && fillsRectangle(planting.cells);
}

export interface SquareFootprintMark {
  anchor: boolean;
  squares: number;
  top: boolean;
  right: boolean;
  bottom: boolean;
  left: boolean;
}

/** Draw the perimeter of each visible planting and label it once. */
export function squareFootprintMarks(bed: Bed): Map<CellKey, SquareFootprintMark> {
  const out = new Map<CellKey, SquareFootprintMark>();
  if (bedLayout(bed) !== "squares") return out;
  const footprints = new Map(bed.plantings.filter((p) => isSquareFootprint(bed, p)).map((p) => [p.id, p.cells.length]));
  if (footprints.size === 0) return out;
  const ids = new Map(bed.cells.map((c) => [`${c.cellX}-${c.cellY}`, c.plantingId]));
  const seen = new Set<string>();
  for (const { cellX: x, cellY: y, plantingId: id } of bed.cells) {
    if (id === undefined) continue;
    const squares = footprints.get(id);
    if (!squares) continue;
    out.set(`${x}-${y}`, {
      anchor: !seen.has(id), squares,
      top: ids.get(`${x}-${y - 1}`) !== id,
      right: ids.get(`${x + 1}-${y}`) !== id,
      bottom: ids.get(`${x}-${y + 1}`) !== id,
      left: ids.get(`${x - 1}-${y}`) !== id,
    });
    seen.add(id);
  }
  return out;
}

/** A stored cell size that may be used: a finite number in the Settings range. */
export function isCellSize(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= GRID_LIMITS.cellSizeMin && v <= GRID_LIMITS.cellSizeMax;
}

/** A cell size from untrusted input, rounded to two decimals (30.48 stays exact); undefined when out of range. */
export function sanitizeCellSize(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  const r = Math.round(v * 100) / 100;
  return isCellSize(r) ? r : undefined;
}

// --- sizes and layouts -----------------------------------------------------------

/** Cells for a side of `metres` at `cellCm` (at least one), as the bed dialog computes them. */
export function metresToCells(metres: number, cellCm: number): number {
  return Math.max(1, Math.round(metres / (cellCm / 100)));
}

/** One square foot's side: 30.48 cm (design plant-counts §7.1). */
export const SQUARE_FOOT_CM = 30.48;

/** The square size a new square bed starts with: 1 ft in imperial, 30 cm in metric (design plant-counts §7.1). */
export function defaultSquareCm(unitSystem: UnitSystem): number {
  return unitSystem === "imperial" ? SQUARE_FOOT_CM : 30;
}

/** The bed's own cell size, or the global one for classic beds. */
export function bedCellCm(bed: Pick<Bed, "cellSizeCm"> | undefined, gridCellSizeCm: number): number {
  const own = bed?.cellSizeCm;
  return isCellSize(own) ? own : gridCellSizeCm;
}

/** The bed's layout; a layout without a valid cell size is the classic grid (invariant 2). */
export function bedLayout(bed: Pick<Bed, "layout" | "cellSizeCm">): GrownAs {
  return isBedLayout(bed.layout) && isCellSize(bed.cellSizeCm) ? bed.layout : "grid";
}

/** The layout a planting is evaluated in: `grownAs` for cleared plantings, else the bed's. */
export function plantingLayout(p: Pick<Planting, "status" | "grownAs">, bed: Pick<Bed, "layout" | "cellSizeCm">): GrownAs {
  return p.status === "cleared" && isGrownAs(p.grownAs) ? p.grownAs : bedLayout(bed);
}

// --- counts ------------------------------------------------------------------------

/** A count that is valid for this crop (anything else counts as absent). */
export function isValidCount(raw: unknown, plantId: string): raw is PlantCount {
  return isRecord(raw)
    && intIn(raw.plants, 1, GRID_LIMITS.countPlants)
    && intIn(raw.cells, 1, GRID_LIMITS.countCells)
    && raw.plantId === plantId;
}

/** The planting's count when it is valid for its crop, else undefined. */
export function effectiveCount(p: Pick<Planting, "count" | "plantId">): PlantCount | undefined {
  return isValidCount(p.count, p.plantId) ? p.count : undefined;
}

/** Untrusted input → a valid PlantCount (a fresh object without extra fields) or undefined. Never repaired. */
export function sanitizeCount(raw: unknown, plantId: string): PlantCount | undefined {
  if (!isValidCount(raw, plantId)) return undefined;
  return { plants: raw.plants, cells: raw.cells, plantId };
}

/** Same density: both absent, or both for the same crop with plants_a × cells_b === plants_b × cells_a. */
export function sameDensity(a: PlantCount | undefined, b: PlantCount | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.plantId === b.plantId && a.plants * b.cells === b.plants * a.cells;
}

/** Plants per square in the square layout when the user set none: an n × n pattern, 1..16. */
export function defaultPerSquare(plant: Pick<Plant, "spacingCm" | "squareSpacingCm"> | undefined, cellCm: number): number {
  const spacing = plant?.squareSpacingCm ?? plant?.spacingCm;
  if (!spacing || spacing < 0) return 1;
  // The epsilon keeps exact floors exact (30 / 10 stays 3 despite floating point).
  const n = Math.max(1, Math.floor(cellCm / spacing + 1e-9));
  return Math.min(MAX_PER_SQUARE, n * n);
}

/** Plants of a free-layout planting when the user set none: stations at the crop's spacing. */
export function defaultFreePlants(keys: number, plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, cellCm: number): number {
  if (!plant || !(plant.spacingCm > 0)) return 1;
  const station = plant.spacingCm * (plant.rowSpacingCm > 0 ? plant.rowSpacingCm : plant.spacingCm);
  return Math.max(1, Math.round((keys * cellCm * cellCm) / station));
}

/** A stored or shared row direction that this build knows. */
export function isRowDirection(raw: unknown): raw is RowDirection {
  return raw === "x" || raw === "y";
}

const boxCache = new WeakMap<readonly CellKey[], { w: number; h: number } | null>();

/**
 * Width and height in cells when the keys fill one rectangle, else null. Memoised per keys array.
 * The twin of lib/freeBeds.ts `boundingRect` + `isRectangle`, which this module cannot import
 * (freeBeds imports it); keep the two in step. Duplicate keys never fake a rectangle.
 */
function rectSize(keys: readonly CellKey[]): { w: number; h: number } | null {
  const hit = boxCache.get(keys);
  if (hit !== undefined) return hit;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const k of keys) {
    const i = k.indexOf("-");
    const x = Number(k.slice(0, i));
    const y = Number(k.slice(i + 1));
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const size = keys.length > 0 && w * h === keys.length && new Set(keys).size === keys.length ? { w, h } : null;
  boxCache.set(keys, size);
  return size;
}

/** Length and width in cells of a planting that is a row, or null (no direction, or not one rectangle). */
export function rowShape(p: Pick<Planting, "cells" | "rowDirection">): { length: number; width: number } | null {
  if (!isRowDirection(p.rowDirection)) return null;
  const size = rectSize(p.cells);
  if (!size) return null;
  return p.rowDirection === "x" ? { length: size.w, width: size.h } : { length: size.h, width: size.w };
}

/**
 * Default plants of a free-layout planting on `keys` of its keys: a row has
 * `floor(length / spacing)` stations whatever its width (part of its keys: that
 * share of them), everything else the area rule of `defaultFreePlants`.
 */
export function defaultPlants(p: Pick<Planting, "cells" | "rowDirection">, plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, cellCm: number, keys: number = p.cells.length): number {
  const row = rowShape(p);
  if (!row || !plant || !(plant.spacingCm > 0)) return defaultFreePlants(keys, plant, cellCm);
  // The epsilon keeps exact floors exact, like defaultPerSquare.
  const stations = Math.max(1, Math.floor((row.length * cellCm) / plant.spacingCm + 1e-9));
  return keys >= p.cells.length ? stations : Math.max(1, Math.round((stations * keys) / p.cells.length));
}

/**
 * `total` plants shared out over parts of `sizes` keys in proportion, by cumulative
 * rounding: the shares add up to `total` exactly as long as each part of a size above
 * 0 gets at least one (every such share is at least 1; a part of size 0, an intercrop's
 * part on a path, gets 0). For a row that is not one rectangle and is split into
 * rectangles (store splitPlantingIntoRects, share links): each part as a row of its own
 * would count its own length, so the parts carry their share as a count instead.
 */
export function apportion(total: number, sizes: readonly number[]): number[] {
  const all = sizes.reduce((a, b) => a + Math.max(0, b), 0);
  if (all <= 0) return sizes.map(() => 0);
  let done = 0;
  let given = 0;
  return sizes.map((k) => {
    if (!(k > 0)) return 0;
    done += k;
    const upTo = Math.round((done * total) / all);
    const share = Math.min(GRID_LIMITS.countPlants, Math.max(1, upTo - given));
    given += share;
    return share;
  });
}

/**
 * The count of a row whose width went from `from` to `to` cells: a count is a
 * density over keys, so it is rescaled to keep the plants per length. Exact
 * (reduced fraction) unless it would leave the limits.
 */
export function countAtRowWidth(count: PlantCount, from: number, to: number): PlantCount {
  if (from === to) return count;
  let a = count.plants * from;
  let b = count.cells * to;
  const [n, d] = [a, b];
  while (b) [a, b] = [b, a % b];
  const plants = n / a;
  const cells = d / a;
  if (plants <= GRID_LIMITS.countPlants && cells <= GRID_LIMITS.countCells) return { ...count, plants, cells };
  const shrink = Math.max(plants / GRID_LIMITS.countPlants, cells / GRID_LIMITS.countCells);
  return { ...count, plants: Math.max(1, Math.floor(plants / shrink)), cells: Math.max(1, Math.floor(cells / shrink)) };
}

type CountBed = Pick<Bed, "layout" | "cellSizeCm">;

/** Plants of planting `p` on `keys` of its keys (the same density), see plantsInPlanting. */
function plantsOnKeys(p: Pick<Planting, "status" | "grownAs" | "count" | "plantId" | "cells" | "rowDirection">, keys: number, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  if (keys <= 0) return 0;
  const count = effectiveCount(p);
  if (count) return Math.max(1, Math.round((keys * count.plants) / count.cells));
  const layout = plantingLayout(p, bed);
  if (layout === "grid") return keys;
  const cm = bedCellCm(bed, gridCellSizeCm);
  return layout === "squares" ? keys * defaultPerSquare(plant, cm) : defaultPlants(p, plant, cm, keys);
}

/**
 * The one answer to "how many plants": the count when set (its density times
 * the planting's keys, at least one), else the layout's default — one per cell
 * in classic beds, `defaultPerSquare` per square, `defaultPlants` in free beds.
 */
export function plantsInPlanting(p: Planting, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  return plantsOnKeys(p, p.cells.length, plant, bed, gridCellSizeCm);
}

/**
 * Plants per key of a planting, unrounded: the count's density when set, else
 * the layout's default per key (1 in classic beds, `defaultPerSquare` per square,
 * the default stations of the whole planting spread over its keys in free
 * beds). What a square bed shows per square (badge, dots, inspector).
 */
export function plantsPerKey(p: Planting, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  const count = effectiveCount(p);
  if (count) return count.plants / count.cells;
  const layout = plantingLayout(p, bed);
  if (layout === "grid") return 1;
  const cm = bedCellCm(bed, gridCellSizeCm);
  if (layout === "squares") return defaultPerSquare(plant, cm);
  return p.cells.length > 0 ? defaultPlants(p, plant, cm) / p.cells.length : 0;
}

/**
 * A count for `total` plants on the planting's current keys, or no count when
 * `total` is null or equals the default (a count is stored only when the user
 * changed it). Clamped to the limits. Returns `p` itself when nothing changes.
 */
export function withCount(p: Planting, total: number | null, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): Planting {
  const { count: _old, ...rest } = p;
  void _old;
  const bare = rest as Planting;
  const keys = Math.min(p.cells.length, GRID_LIMITS.countCells);
  let next: Planting = bare;
  if (total !== null && Number.isFinite(total) && keys > 0) {
    const plants = Math.min(GRID_LIMITS.countPlants, Math.max(1, Math.round(total)));
    if (plants !== plantsInPlanting(bare, plant, bed, gridCellSizeCm)) next = { ...bare, count: { plants, cells: keys, plantId: p.plantId } };
  }
  const a = p.count;
  const b = next.count;
  const same = a === undefined ? b === undefined : b !== undefined && a.plants === b.plants && a.cells === b.cells && a.plantId === b.plantId;
  return same ? p : next;
}

// --- area --------------------------------------------------------------------------

/**
 * Growing area one placed plant stands for in a classic cell, in m²: the
 * crop's spacing, never less than its cell (lib/metrics.ts re-exports it).
 */
export function plantAreaM2(plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, gridCellSizeCm: number): number {
  const cell = (gridCellSizeCm / 100) ** 2;
  if (!plant) return cell;
  return Math.max(cell, (plant.spacingCm / 100) * ((plant.rowSpacingCm || plant.spacingCm) / 100));
}

/**
 * Credited growing area of a planting before the bed-level cap (§3.5), m²:
 *  - classic, with or without a count: keys × plantAreaM2 at the bed's cell
 *    size (the count changes plant numbers only);
 *  - squares and free: min(plants × the crop's spacing area, footprint).
 */
export function plantingAreaM2(p: Planting, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  const keys = p.cells.length;
  if (keys === 0) return 0;
  const cm = bedCellCm(bed, gridCellSizeCm);
  if (plantingLayout(p, bed) === "grid") return keys * plantAreaM2(plant, cm);
  const cell = (cm / 100) ** 2;
  return Math.min(plantsInPlanting(p, plant, bed, gridCellSizeCm) * spacingAreaM2(plant, cell), keys * cell);
}

/** The crop's spacing area in m² (spacing × row spacing), `cell` for crops without a spacing. */
function spacingAreaM2(plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, cell: number): number {
  return plant && plant.spacingCm > 0
    ? (plant.spacingCm / 100) * ((plant.rowSpacingCm > 0 ? plant.rowSpacingCm : plant.spacingCm) / 100)
    : cell;
}

/**
 * Area per key of a planting (plantingAreaM2 spread evenly over its keys);
 * for classic plantings exactly plantAreaM2 at the bed's cell size.
 */
export function plantingKeyAreaM2(p: Planting, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  if (plantingLayout(p, bed) === "grid") return plantAreaM2(plant, bedCellCm(bed, gridCellSizeCm));
  return p.cells.length > 0 ? plantingAreaM2(p, plant, bed, gridCellSizeCm) / p.cells.length : 0;
}

// --- plant numbers on rows ----------------------------------------------------------

/**
 * Plants per crop on rows of a bed (`bed.cells`, or the rows of a bedAt view):
 * the rows of one planting count together as plantsInPlanting over those keys;
 * rows without a known planting of the same crop count one plant each. Classic
 * beds without counts therefore give exactly one plant per row, as before.
 */
export function plantsByCrop(
  bed: Pick<Bed, "plantings" | "layout" | "cellSizeCm">,
  rows: readonly CellPlanting[],
  plantMap: ReadonlyMap<string, Plant> | null | undefined,
  gridCellSizeCm: number,
): Map<string, number> {
  const out = new Map<string, number>();
  const byId = new Map((Array.isArray(bed.plantings) ? bed.plantings : []).map((p) => [p.id, p]));
  const keysOf = new Map<Planting, number>();
  for (const r of rows) {
    const p = r.plantingId !== undefined ? byId.get(r.plantingId) : undefined;
    if (!p || p.plantId !== r.plantId) out.set(r.plantId, (out.get(r.plantId) ?? 0) + 1);
    else keysOf.set(p, (keysOf.get(p) ?? 0) + 1);
  }
  for (const [p, keys] of keysOf) {
    out.set(p.plantId, (out.get(p.plantId) ?? 0) + plantsOnKeys(p, keys, plantMap?.get(p.plantId), bed, gridCellSizeCm));
  }
  return out;
}

/** All plants on rows of a bed (default: its current crops), see plantsByCrop. */
export function plantsOnRows(
  bed: Pick<Bed, "plantings" | "layout" | "cellSizeCm" | "cells">,
  plantMap: ReadonlyMap<string, Plant> | null | undefined,
  gridCellSizeCm: number,
  rows: readonly CellPlanting[] = bed.cells,
): number {
  let total = 0;
  for (const n of plantsByCrop(bed, rows, plantMap, gridCellSizeCm).values()) total += n;
  return total;
}

// --- intercrops (design intercropping §4, §6) ----------------------------------------

type IntercropBed = CountBed & Pick<Bed, "width" | "height" | "paths">;

/**
 * Keys of `keys` that are cells of the bed as it stands: "x-y" in bounds and
 * not a path, without duplicates (the rule of lib/occupancy.ts usableCells,
 * repeated here because this module depends on no planner module). Intercrop
 * keys are fitted on every new-build write; an older build's resize may leave
 * keys outside until then (design intercropping §5.1).
 */
export function usableKeyCount(keys: readonly CellKey[], bed: Pick<Bed, "width" | "height" | "paths">): number {
  const width = Math.max(0, Math.floor(Number(bed.width) || 0));
  const height = Math.max(0, Math.floor(Number(bed.height) || 0));
  const paths = new Set(Array.isArray(bed.paths) ? bed.paths : []);
  const seen = new Set<string>();
  for (const key of keys) {
    const xy = typeof key === "string" ? /^(\d+)-(\d+)$/.exec(key) : null;
    if (!xy || Number(xy[1]) >= width || Number(xy[2]) >= height || paths.has(key)) continue;
    seen.add(key);
  }
  return seen.size;
}

/**
 * The bed's growing intercrops as lib/layers.ts layeredPlantings counts them
 * (repeated here: this module may not import lib/layers.ts): `bed.intercrops`
 * read defensively, an intercrop whose id a main planting or an earlier
 * intercrop already holds (an unrepaired duplicate) left out.
 */
function growingIntercrops(bed: Pick<Bed, "plantings" | "intercrops">): Planting[] {
  const list: unknown = bed.intercrops;
  if (!Array.isArray(list) || list.length === 0) return [];
  const seen = new Set((Array.isArray(bed.plantings) ? bed.plantings : []).map((p) => p?.id));
  const out: Planting[] = [];
  for (const p of list as Planting[]) {
    if (!isRecord(p) || seen.has(p.id)) continue;
    seen.add(p.id);
    if (p.status === "growing" && Array.isArray(p.cells)) out.push(p);
  }
  return out;
}

/** Plants of an intercrop on its usable keys: plantsInPlanting's rule (count, else the layout's default) over those keys. */
export function intercropPlants(p: Planting, plant: Plant | undefined, bed: IntercropBed, gridCellSizeCm: number): number {
  return plantsOnKeys(p, usableKeyCount(p.cells, bed), plant, bed, gridCellSizeCm);
}

/**
 * Credited growing area of an intercrop in m² (design intercropping §6), in
 * every layout: min(plants × the crop's spacing area, usable keys × cell
 * area). Plantings of other layers take no share of it and no bed cap
 * applies: the footprint bounds each intercrop. Classic beds use this too,
 * not plantAreaM2's per-cell floor, which would credit a pumpkin on nine
 * 30 cm cells with nine times its spacing.
 */
export function intercropAreaM2(p: Planting, plant: Plant | undefined, bed: IntercropBed, gridCellSizeCm: number): number {
  const keys = usableKeyCount(p.cells, bed);
  if (keys === 0) return 0;
  const cell = (bedCellCm(bed, gridCellSizeCm) / 100) ** 2;
  return Math.min(plantsOnKeys(p, keys, plant, bed, gridCellSizeCm) * spacingAreaM2(plant, cell), keys * cell);
}

/**
 * Plants per crop in a bed now: plantsByCrop over its rows (`bed.cells`, the
 * main layer) plus intercropPlants of every growing intercrop. A bed without
 * intercrops gives exactly plantsByCrop(bed, bed.cells, …).
 */
export function plantsByCropInBed(
  bed: Pick<Bed, "plantings" | "layout" | "cellSizeCm" | "cells" | "intercrops" | "width" | "height" | "paths">,
  plantMap: ReadonlyMap<string, Plant> | null | undefined,
  gridCellSizeCm: number,
): Map<string, number> {
  const out = plantsByCrop(bed, Array.isArray(bed.cells) ? bed.cells : [], plantMap, gridCellSizeCm);
  for (const p of growingIntercrops(bed)) {
    const n = intercropPlants(p, plantMap?.get(p.plantId), bed, gridCellSizeCm);
    if (n > 0) out.set(p.plantId, (out.get(p.plantId) ?? 0) + n);
  }
  return out;
}

/**
 * All plants in a bed now, both layers ("3 corn, 9 beans, 4 pumpkins" adds up
 * to 16): plantsOnRows plus intercropPlants of every growing intercrop. A bed
 * without intercrops gives exactly plantsOnRows(bed, …).
 */
export function plantsInBed(
  bed: Pick<Bed, "plantings" | "layout" | "cellSizeCm" | "cells" | "intercrops" | "width" | "height" | "paths">,
  plantMap: ReadonlyMap<string, Plant> | null | undefined,
  gridCellSizeCm: number,
): number {
  let total = plantsOnRows(bed, plantMap, gridCellSizeCm);
  for (const p of growingIntercrops(bed)) total += intercropPlants(p, plantMap?.get(p.plantId), bed, gridCellSizeCm);
  return total;
}

// --- key conversion (merge race) and paths -------------------------------------------

const EPS = 1e-6;

function parse(key: CellKey): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(key);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** The cells of the new grid one old cell's span [i·from, (i+1)·from) overlaps with a positive length. */
function overlapRange(i: number, fromCm: number, toCm: number): [number, number] {
  const first = Math.floor((i * fromCm) / toCm + EPS);
  const last = Math.ceil(((i + 1) * fromCm) / toCm - EPS) - 1;
  return [first, Math.max(first, last)];
}

/**
 * Keys on a grid of `fromCm` converted to a grid of `toCm` (§6.3 size race):
 * every new cell that overlaps an old one, in the order of the old keys
 * (row by row within one old cell), without duplicates.
 */
export function overlapKeys(keys: readonly CellKey[], fromCm: number, toCm: number): CellKey[] {
  const out: CellKey[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const xy = parse(key);
    if (!xy) continue;
    const [x0, x1] = overlapRange(xy[0], fromCm, toCm);
    const [y0, y1] = overlapRange(xy[1], fromCm, toCm);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const k = `${x}-${y}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(k);
      }
    }
  }
  return out;
}

/**
 * Paths on a grid of `fromCm` converted to a `width` × `height` grid of `toCm`
 * by the centre rule: a new cell is a path when its centre lies in an old path
 * cell (overlap would widen every path).
 */
export function centreKeys(paths: readonly CellKey[], fromCm: number, toCm: number, width: number, height: number): CellKey[] {
  const old = new Set(paths);
  if (old.size === 0) return [];
  const out: CellKey[] = [];
  for (let y = 0; y < height; y++) {
    const oy = Math.floor(((y + 0.5) * toCm) / fromCm);
    for (let x = 0; x < width; x++) {
      const ox = Math.floor(((x + 0.5) * toCm) / fromCm);
      if (old.has(`${ox}-${oy}`)) out.push(`${x}-${y}`);
    }
  }
  return out;
}

// --- free-bed budget (action time only, §4.2) ----------------------------------------

const projectionBytes = new WeakMap<readonly CellPlanting[], number>();

/** UTF-8 bytes of a bed's stored projection (`JSON.stringify(bed.cells)`), memoised per cells array. */
export function freeProjectionBytes(bed: Pick<Bed, "cells">): number {
  const cells = Array.isArray(bed.cells) ? bed.cells : [];
  let n = projectionBytes.get(cells);
  if (n === undefined) {
    n = new TextEncoder().encode(JSON.stringify(cells)).length;
    projectionBytes.set(cells, n);
  }
  return n;
}

const intercropBytes = new WeakMap<readonly unknown[], number>();

/**
 * UTF-8 bytes a free bed counts against its budget (design intercropping §11):
 * the projection plus the JSON of its growing and planned intercrops, which have
 * no projection. History is not counted, as for main plantings. Memoised per array.
 */
export function freeBedBytes(bed: Pick<Bed, "cells" | "intercrops">): number {
  const list: unknown = bed.intercrops;
  if (!Array.isArray(list) || list.length === 0) return freeProjectionBytes(bed);
  let n = intercropBytes.get(list);
  if (n === undefined) {
    const live = list.filter((p) => isRecord(p) && p.status !== "cleared");
    n = live.length === 0 ? 0 : new TextEncoder().encode(JSON.stringify(live)).length;
    intercropBytes.set(list, n);
  }
  return freeProjectionBytes(bed) + n;
}

/** Cells of a bed (width × height, non-negative integers). */
export function bedCellCount(bed: Pick<Bed, "width" | "height">): number {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  return n(bed.width) * n(bed.height);
}

export type FreeBedRefusal = "tooLarge" | "budget";

/**
 * Why the write `before` → `after` of one bed is refused for free beds, or null:
 * a free bed above `freeBedCells`, or stored bytes (freeBedBytes) that grow past their cap
 * (per bed or for all free beds in `gardens`, where `before` stands). Writes
 * that do not grow a measure past its cap pass, as for the property map.
 */
export function freeBedRefusal(before: Bed | undefined, after: Bed, gardens: readonly Garden[]): FreeBedRefusal | null {
  if (bedLayout(after) !== "free") return null;
  const wasFree = !!before && bedLayout(before) === "free";
  if (bedCellCount(after) > GRID_LIMITS.freeBedCells && (!wasFree || bedCellCount(after) > bedCellCount(before))) return "tooLarge";
  const own = (b: Bed | undefined) => (b && bedLayout(b) === "free" ? freeBedBytes(b) : 0);
  const next = own(after);
  const prev = own(before);
  if (next > GRID_LIMITS.freeBedBytes && next > prev) return "budget";
  if (next > prev) {
    let others = 0;
    for (const g of gardens) for (const b of g.beds) if (b.id !== after.id) others += own(b);
    if (others + next > GRID_LIMITS.freeBedsBytes) return "budget";
  }
  return null;
}
