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
import type { Bed, BedLayout, CellKey, CellPlanting, Garden, GrownAs, PlantCount, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";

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
  /** Stored projection (`bed.cells`) per free bed and for all free beds, in UTF-8 bytes (action time only). */
  freeBedBytes: 256 * 1024,
  freeBedsBytes: 1024 * 1024,
  /** PlantCount.cells: at least the largest key count a planting can have. */
  countCells: 250_000,
  /** PlantCount.plants. */
  countPlants: 1_000_000,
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

export function isGrownAs(v: unknown): v is GrownAs {
  return GROWN_AS.includes(v as GrownAs);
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
export function defaultPerSquare(plant: Pick<Plant, "spacingCm"> | undefined, cellCm: number): number {
  if (!plant || !(plant.spacingCm > 0)) return 1;
  // The epsilon keeps exact floors exact (30 / 10 stays 3 despite floating point).
  const n = Math.max(1, Math.floor(cellCm / plant.spacingCm + 1e-9));
  return Math.min(MAX_PER_SQUARE, n * n);
}

/** Plants of a free-layout planting when the user set none: stations at the crop's spacing. */
export function defaultFreePlants(keys: number, plant: Pick<Plant, "spacingCm" | "rowSpacingCm"> | undefined, cellCm: number): number {
  if (!plant || !(plant.spacingCm > 0)) return 1;
  const station = plant.spacingCm * (plant.rowSpacingCm > 0 ? plant.rowSpacingCm : plant.spacingCm);
  return Math.max(1, Math.round((keys * cellCm * cellCm) / station));
}

type CountBed = Pick<Bed, "layout" | "cellSizeCm">;

/** Plants of planting `p` on `keys` of its keys (the same density), see plantsInPlanting. */
function plantsOnKeys(p: Pick<Planting, "status" | "grownAs" | "count" | "plantId">, keys: number, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  if (keys <= 0) return 0;
  const count = effectiveCount(p);
  if (count) return Math.max(1, Math.round((keys * count.plants) / count.cells));
  const layout = plantingLayout(p, bed);
  if (layout === "grid") return keys;
  const cm = bedCellCm(bed, gridCellSizeCm);
  return layout === "squares" ? keys * defaultPerSquare(plant, cm) : defaultFreePlants(keys, plant, cm);
}

/**
 * The one answer to "how many plants": the count when set (its density times
 * the planting's keys, at least one), else the layout's default — one per cell
 * in classic beds, `defaultPerSquare` per square, `defaultFreePlants` in free beds.
 */
export function plantsInPlanting(p: Planting, plant: Plant | undefined, bed: CountBed, gridCellSizeCm: number): number {
  return plantsOnKeys(p, p.cells.length, plant, bed, gridCellSizeCm);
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
  const spacing = plant && plant.spacingCm > 0
    ? (plant.spacingCm / 100) * ((plant.rowSpacingCm > 0 ? plant.rowSpacingCm : plant.spacingCm) / 100)
    : cell;
  return Math.min(plantsInPlanting(p, plant, bed, gridCellSizeCm) * spacing, keys * cell);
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

/** Cells of a bed (width × height, non-negative integers). */
export function bedCellCount(bed: Pick<Bed, "width" | "height">): number {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  return n(bed.width) * n(bed.height);
}

export type FreeBedRefusal = "tooLarge" | "budget";

/**
 * Why the write `before` → `after` of one bed is refused for free beds, or null:
 * a free bed above `freeBedCells`, or a projection that grows past its cap
 * (per bed or for all free beds in `gardens`, where `before` stands). Writes
 * that do not grow a measure past its cap pass, as for the property map.
 */
export function freeBedRefusal(before: Bed | undefined, after: Bed, gardens: readonly Garden[]): FreeBedRefusal | null {
  if (bedLayout(after) !== "free") return null;
  const wasFree = !!before && bedLayout(before) === "free";
  if (bedCellCount(after) > GRID_LIMITS.freeBedCells && (!wasFree || bedCellCount(after) > bedCellCount(before))) return "tooLarge";
  const own = (b: Bed | undefined) => (b && bedLayout(b) === "free" ? freeProjectionBytes(b) : 0);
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
