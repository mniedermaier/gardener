/**
 * The lifecycle of plantings (docs/design/seasonal-planning.md §4.4): a plan
 * goes into the ground (promote), a crop leaves it into history (clear), a
 * season ends for a whole garden (endSeason), and the per-garden "Seasons"
 * list is built from that history plus what older archives still hold.
 *
 * Pure functions over plantings; the store (gardenSlice) stamps and writes
 * them through withPlantings. Random ids are drawn only for user-initiated
 * splits (newPlantingId), never by the normaliser.
 */
import { addDays, format, startOfDay } from "date-fns";
import type { Bed, CellKey, Garden, Planting, SeasonArchive } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { bedIntercrops, cellKey, isIsoDay, newPlantingId, splitPlanting } from "@/lib/plantings";
import { findPlanting, layeredPlantings } from "@/lib/layers";
import { isSkippedPlan, occupancy, plantingSeason, seasonOf, type OccupancyCtx } from "@/lib/occupancy";
import { harvestStatus, isPerennial } from "@/lib/season";
import { bedCellCm, bedLayout, DEFAULT_METRIC_GRID_CM, isSquareFootprint, plantingLayout, plantsInPlanting } from "@/lib/plantCounts";

const SEASON_RE = /^\d{4}$/;
const isoDay = (d: Date) => format(d, "yyyy-MM-dd");

/** The day a planting went into the bed (planted, else planned), if known. */
function startDay(p: Planting): string | undefined {
  return p.plantedDate ?? p.plannedDate;
}

/**
 * A growing planting cleared on `date`: never before the day it went in and
 * never after `today`. A crop entered with a planting day after today never
 * went into the ground: it is recorded as a skipped plan for that day
 * (cleared today, no plantedDate), so no history row carries a future date.
 */
function cleared(p: Planting, date: string, today: string, now: string): Planting {
  const start = startDay(p);
  if (start && start > today) {
    const skipped: Planting = { ...p, status: "cleared", plannedDate: start, clearedDate: today, updatedAt: now };
    delete skipped.plantedDate;
    return skipped;
  }
  let clearedDate = start && start > date ? start : date;
  if (clearedDate > today) clearedDate = today;
  return { ...p, status: "cleared", clearedDate, updatedAt: now };
}

/**
 * Applies `fn` to the given keys of a planting: all of them → the planting
 * itself changes (same id); some → the keys split off into a new block right
 * after the origin, which keeps its id and the remaining keys.
 */
function onKeys(plantings: Planting[], index: number, keys: CellKey[] | undefined, now: string, fn: (p: Planting) => Planting): { plantings: Planting[]; changedId: string } | null {
  const p = plantings[index];
  const take = keys ? p.cells.filter((k) => keys.includes(k)) : p.cells;
  if (take.length === 0) return null;
  const out = [...plantings];
  if (take.length === p.cells.length) {
    out[index] = fn(p);
    return { plantings: out, changedId: p.id };
  }
  const { kept, split } = splitPlanting(p, take, newPlantingId(), now);
  const changed = fn(split!);
  out.splice(index, 1, kept!, changed);
  return { plantings: out, changedId: changed.id };
}

/**
 * Whether a lifecycle action on `planting` always takes all its keys: one plant across a rectangle of squares in the
 * main layer (design plant-counts §7.2). Promote, clear and the date dialog's "Only this cell" go by it.
 */
export function actsWhole(bed: Bed, planting: Planting): boolean {
  return isSquareFootprint(bed, planting) && findPlanting(bed, planting.id)?.layer === "main";
}

/** The keys a lifecycle action on `planting` takes: `keys`, or undefined (all of them) when it acts whole (actsWhole). */
export function actionKeys(bed: Bed, planting: Planting, keys: CellKey[] | undefined): CellKey[] | undefined {
  return keys && !actsWhole(bed, planting) ? keys : undefined;
}

/**
 * Growing plantings that hold any of `keys`, with the keys they hold; one plant across squares in `bed` with all
 * of its keys (it is cleared whole, design plant-counts §7.2).
 */
export function occupantsOf(plantings: Planting[], keys: CellKey[], exceptId: string | undefined, bed: Pick<Bed, "layout" | "cellSizeCm">): Array<{ planting: Planting; keys: CellKey[] }> {
  const out: Array<{ planting: Planting; keys: CellKey[] }> = [];
  for (const p of plantings) {
    if (p.status !== "growing" || p.id === exceptId) continue;
    const held = p.cells.filter((k) => keys.includes(k));
    if (held.length > 0) out.push({ planting: p, keys: isSquareFootprint(bed, p) ? p.cells : held });
  }
  return out;
}

/** The keys a promotion of plan `id` would plant (all its cells, or those of `keys` it holds). */
export function promotedKeys(plan: Planting, keys?: CellKey[]): CellKey[] {
  return keys ? plan.cells.filter((k) => keys.includes(k)) : plan.cells;
}

/**
 * "Mark planted" (§4.4): plan `id` becomes growing with `plantedDate = date`
 * (its plannedDate stays, for plan-vs-actual). Only some keys → those split
 * off as the growing block, the rest stays planned under the original id.
 * Growing plantings on the promoted keys are cleared on `date` (split when
 * only some of their keys are taken), so no cell is claimed twice. An
 * occupant planted after `date` is cleared on its own planting day; one with
 * a planting day after `today` becomes a skipped plan (see cleared()).
 * `bed` tells one plant across squares (occupantsOf). `clearOccupants` false (the intercrop layer, whose crops share keys on
 * purpose, design intercropping §4) leaves every other planting alone.
 * Returns null when there is nothing to promote.
 */
export function promoteInPlantings(
  plantings: Planting[], id: string, date: string, keys: CellKey[] | undefined, today: string, now: string, bed: Pick<Bed, "layout" | "cellSizeCm">, clearOccupants = true,
): { plantings: Planting[]; promotedId: string } | null {
  const index = plantings.findIndex((p) => p.id === id && p.status === "planned");
  if (index < 0) return null;
  const take = promotedKeys(plantings[index], keys);
  const promoted = onKeys(plantings, index, take, now, (p) => {
    const next: Planting = { ...p, status: "growing", plantedDate: date, updatedAt: now };
    delete next.clearedDate;
    delete next.season;
    return next;
  });
  if (!promoted) return null;
  let out = promoted.plantings;
  if (!clearOccupants) return { plantings: out, promotedId: promoted.changedId };
  for (const { planting, keys: occupied } of occupantsOf(out, take, promoted.changedId, bed)) {
    const at = out.indexOf(planting);
    const r = onKeys(out, at, occupied, now, (p) => cleared(p, date, today, now));
    if (r) out = r.plantings;
  }
  return { plantings: out, promotedId: promoted.changedId };
}

/**
 * Clear (§4.4, harvest finished): growing planting `id` goes into history on
 * `date`; only some keys → those split off as the cleared block. The day is
 * never before the crop went in nor after today. Returns null when nothing changes.
 */
export function clearInPlantings(plantings: Planting[], id: string, date: string, keys: CellKey[] | undefined, today: string, now: string): Planting[] | null {
  const index = plantings.findIndex((p) => p.id === id && p.status === "growing");
  if (index < 0) return null;
  return onKeys(plantings, index, keys, now, (p) => cleared(p, date, today, now))?.plantings ?? null;
}

/**
 * Clear bed: every growing crop of the bed into history on `date`, in one
 * pass. Crops entered with a future planting day are left alone (they get the
 * "turn into plan" hint instead). Returns null when nothing changes.
 */
export function clearBedPlantings(plantings: Planting[], date: string, today: string, now: string): Planting[] | null {
  let out = plantings;
  for (const p of plantings) {
    if (p.status !== "growing" || isFutureGrowing(p, today)) continue;
    out = clearInPlantings(out, p.id, date, undefined, today, now) ?? out;
  }
  return out === plantings ? null : out;
}

/**
 * A growing crop whose planting day lies in the future (legacy data entered
 * ahead) back into a plan for that day. Returns null when it is no such crop.
 */
export function turnIntoPlanInPlantings(plantings: Planting[], id: string, today: string, now: string): Planting[] | null {
  const index = plantings.findIndex((p) => p.id === id && p.status === "growing");
  const p = plantings[index];
  if (!p?.plantedDate || p.plantedDate <= today) return null;
  const plan: Planting = { ...p, status: "planned", plannedDate: p.plantedDate, updatedAt: now };
  delete plan.plantedDate;
  delete plan.season;
  const out = [...plantings];
  out[index] = plan;
  return out;
}

/** Whether a growing crop was entered with a planting day after today (the "turn into plan" hint). */
export function isFutureGrowing(p: Planting, today: string): boolean {
  return p.status === "growing" && !!p.plantedDate && p.plantedDate > today;
}

// --- end of season ------------------------------------------------------------------

/**
 * What the end-of-season dialog proposes for one growing planting:
 *  - "perennial": stands until cleared by hand (strawberries, rhubarb …), always kept;
 *  - "open": its harvest is still open (kale, leek …), kept unless chosen;
 *  - "future": entered with a planting day after today, kept (it can be
 *    turned into a plan instead; clearing it would date history in the future);
 *  - "done": cleared into history.
 */
export type EndSeasonKind = "perennial" | "open" | "future" | "done";

export interface EndSeasonItem {
  bedId: string;
  bedName: string;
  planting: Planting;
  kind: EndSeasonKind;
  /** End of the open harvest window ("open" only). */
  harvestEnd?: Date;
}

function openEnded(plant: Plant): boolean {
  return isPerennial(plant) || plant.harvestDaysMax >= 365;
}

/** Every growing planting of the garden, both layers, with what ending the season does to it, bed by bed. */
export function endSeasonItems(garden: Garden, ctx: OccupancyCtx): EndSeasonItem[] {
  const today = startOfDay(ctx.today);
  const todayIso = isoDay(today);
  const items: EndSeasonItem[] = [];
  for (const bed of garden.beds) {
    for (const { planting: p } of layeredPlantings(bed)) {
      if (p.status !== "growing") continue;
      if (isFutureGrowing(p, todayIso)) {
        items.push({ bedId: bed.id, bedName: bed.name, planting: p, kind: "future" });
        continue;
      }
      const plant = ctx.plantMap.get(p.plantId);
      if (plant && openEnded(plant)) {
        items.push({ bedId: bed.id, bedName: bed.name, planting: p, kind: "perennial" });
        continue;
      }
      const harvest = plant ? occupancy(p, bed, ctx).harvest : null;
      if (harvest && harvestStatus(harvest, today) === "open") {
        items.push({ bedId: bed.id, bedName: bed.name, planting: p, kind: "open", harvestEnd: harvest.end });
        continue;
      }
      items.push({ bedId: bed.id, bedName: bed.name, planting: p, kind: "done" });
    }
  }
  return items;
}

/** The ids the dialog clears by default: every "done" crop. */
export function defaultEndSeasonIds(items: EndSeasonItem[]): string[] {
  return items.filter((i) => i.kind === "done").map((i) => i.planting.id);
}

/**
 * Ends the garden's season: the growing plantings in `clearIds` are cleared
 * into history on `date`, everything else stays (crops with a future
 * planting day always), and `garden.season` becomes the season after
 * today's (`currentSeason`, seasonOf(today)), never lower than it was, so
 * ending twice does not climb. No archive copy is made (§4.4). `clearIds`
 * may name plantings of either layer (design intercropping §4).
 */
export function endGardenSeason(garden: Garden, clearIds: Iterable<string>, date: string, today: string, currentSeason: number, now: string): Garden {
  const ids = new Set(clearIds);
  const clears = (p: Planting) => p.status === "growing" && ids.has(p.id) && !isFutureGrowing(p, today);
  const beds = garden.beds.map((b) => {
    const intercrops = bedIntercrops(b);
    const main = b.plantings.some(clears);
    const ic = intercrops.some(clears);
    if (!main && !ic) return b;
    const next: Bed = main ? { ...b, plantings: b.plantings.map((p) => (clears(p) ? cleared(p, date, today, now) : p)) } : { ...b };
    if (ic) next.intercrops = intercrops.map((p) => (clears(p) ? cleared(p, date, today, now) : p));
    return next;
  });
  const stored = SEASON_RE.test(garden.season) ? Number(garden.season) : -Infinity;
  const season = String(Math.max(stored, currentSeason + 1));
  return { ...garden, season, beds, updatedAt: now };
}

// --- seasons list ---------------------------------------------------------------------

export interface SeasonCrop {
  plantId: string;
  /** Cells it held (summed over its blocks that season). */
  cells: number;
  /** Free beds: the area it held, m² (set only while every block of it was free-layout; the list shows it instead of cells). */
  areaM2?: number;
}

export interface SeasonBed {
  bedId: string;
  name: string;
  /** Read from an archive (a bed whose history never reached plantings, e.g. deleted since). */
  fromArchive: boolean;
  /** The bed still exists in the garden (it can be opened in the planner). */
  live: boolean;
  crops: SeasonCrop[];
}

export interface SeasonEntry {
  season: number;
  beds: SeasonBed[];
  /** Plants over all beds (plantsInPlanting: the cell count in classic beds). */
  plants: number;
  /** Some planting of the season is still a plan. */
  hasPlans: boolean;
  /** The archive of the season (older builds), when there is one. */
  archivedAt?: string;
}

function addCrop(bed: SeasonBed, plantId: string, cells: number, areaM2?: number): void {
  const crop = bed.crops.find((c) => c.plantId === plantId);
  if (!crop) {
    bed.crops.push(areaM2 === undefined ? { plantId, cells } : { plantId, cells, areaM2 });
    return;
  }
  // Mixed layouts (a free and a classic block) fall back to cells.
  if (crop.areaM2 !== undefined && areaM2 !== undefined) crop.areaM2 += areaM2;
  else delete crop.areaM2;
  crop.cells += cells;
}

/**
 * The "Seasons" list of a garden (§4.4): one entry per season that has
 * history, plans or an archive, newest first. Beds come from the plantings'
 * history; beds an archive still holds a copy of (not in `mappedBedIds`, or
 * mapped but deleted since) come from the archive, read-only, in the same entry. A season is never
 * listed twice. Skipped plans are left out. Plantings of both layers count
 * (design intercropping §4): an intercrop adds its crop, cells and plants.
 */
export function gardenSeasonsList(garden: Garden, archives: SeasonArchive[], ctx: OccupancyCtx, gridCellSizeCm = DEFAULT_METRIC_GRID_CM): SeasonEntry[] {
  const entries = new Map<number, SeasonEntry>();
  const entry = (season: number) => {
    let e = entries.get(season);
    if (!e) {
      e = { season, beds: [], plants: 0, hasPlans: false };
      entries.set(season, e);
    }
    return e;
  };
  for (const bed of garden.beds) {
    for (const { planting: p } of layeredPlantings(bed)) {
      if (isSkippedPlan(p)) continue;
      const season = plantingSeason(p, ctx);
      if (season === null) continue;
      const e = entry(season);
      let sb = e.beds.find((b) => b.bedId === bed.id && !b.fromArchive);
      if (!sb) {
        sb = { bedId: bed.id, name: bed.name, fromArchive: false, live: true, crops: [] };
        e.beds.push(sb);
      }
      const cm = bedCellCm(bed, gridCellSizeCm);
      addCrop(sb, p.plantId, p.cells.length, plantingLayout(p, bed) === "free" ? (p.cells.length * cm * cm) / 10_000 : undefined);
      e.plants += plantsInPlanting(p, ctx.plantMap.get(p.plantId), bed, gridCellSizeCm);
      if (p.status === "planned") e.hasPlans = true;
    }
  }
  const liveIds = new Set(garden.beds.map((b) => b.id));
  for (const a of archives) {
    if (a.gardenId !== garden.id || typeof a.season !== "string" || !SEASON_RE.test(a.season)) continue;
    const e = entry(Number(a.season));
    if (typeof a.archivedAt === "string") e.archivedAt = a.archivedAt;
    const mapped = new Set(Array.isArray(a.mappedBedIds) ? a.mappedBedIds : []);
    for (const ab of Array.isArray(a.beds) ? a.beds : []) {
      // A mapped bed's history lives in its plantings; once the bed is deleted the archive copy is all that is left.
      if (!ab || typeof ab !== "object" || (mapped.has(ab.id) && liveIds.has(ab.id)) || e.beds.some((b) => b.bedId === ab.id && b.fromArchive)) continue;
      const sb: SeasonBed = { bedId: ab.id, name: typeof ab.name === "string" ? ab.name : "", fromArchive: true, live: liveIds.has(ab.id), crops: [] };
      // The copy's cells grouped per planting (per crop in copies without ids), counted like the live
      // path: per key in classic beds, the layout's default in square and free beds, area in free beds.
      const seen = new Set<string>();
      const groups = new Map<string, Planting>();
      for (const c of Array.isArray(ab.cells) ? ab.cells : []) {
        if (!c || typeof c.plantId !== "string") continue;
        const key = cellKey(c.cellX, c.cellY);
        if (seen.has(key)) continue;
        seen.add(key);
        const id = `${typeof c.plantingId === "string" ? c.plantingId : ""}|${c.plantId}`;
        const group = groups.get(id);
        if (group) group.cells.push(key);
        else groups.set(id, { id, plantId: c.plantId, cells: [key], status: "growing", updatedAt: "" });
      }
      const free = bedLayout(ab) === "free";
      const cm = bedCellCm(ab, gridCellSizeCm);
      for (const g of groups.values()) {
        addCrop(sb, g.plantId, g.cells.length, free ? (g.cells.length * cm * cm) / 10_000 : undefined);
        e.plants += plantsInPlanting(g, ctx.plantMap.get(g.plantId), ab, gridCellSizeCm);
      }
      e.beds.push(sb);
    }
  }
  // Beds in the garden's order (archived ones after them), crops by size.
  const order = new Map(garden.beds.map((b, i) => [b.id, i]));
  for (const e of entries.values()) {
    e.beds.sort((x, y) => Number(x.fromArchive) - Number(y.fromArchive) || (order.get(x.bedId) ?? Infinity) - (order.get(y.bedId) ?? Infinity));
    for (const b of e.beds) b.crops.sort((x, y) => y.cells - x.cells || x.plantId.localeCompare(y.plantId));
  }
  return [...entries.values()].sort((a, b) => b.season - a.season);
}

/**
 * The month the planner opens a season at from the Seasons list: the middle
 * of a past season (July, January south of the equator), otherwise null (the
 * caller uses the time bar's opening month).
 */
export function seasonMiddleMonth(season: number, ctx: Pick<OccupancyCtx, "today" | "locationLat">): Date | null {
  if (season >= seasonOf(ctx.today, ctx.locationLat)) return null;
  return typeof ctx.locationLat === "number" && ctx.locationLat < 0 ? new Date(season + 1, 0, 1) : new Date(season, 6, 1);
}

// --- plans due --------------------------------------------------------------------------

export interface DuePlan {
  gardenId: string;
  gardenName: string;
  bed: Bed;
  planting: Planting;
  /** Planned before today and still a plan. */
  overdue: boolean;
}

/**
 * Plans of both layers that go into the ground by `until` (inclusive), across
 * all gardens, including overdue ones that are still plans; earliest first.
 */
export function plansDueBy(gardens: Garden[], today: Date, until: Date): DuePlan[] {
  const todayIso = isoDay(startOfDay(today));
  const untilIso = isoDay(until);
  const out: DuePlan[] = [];
  for (const g of gardens) {
    for (const bed of g.beds) {
      for (const { planting: p } of layeredPlantings(bed)) {
        if (p.status !== "planned" || !p.plannedDate || p.plannedDate > untilIso) continue;
        out.push({ gardenId: g.id, gardenName: g.name, bed, planting: p, overdue: p.plannedDate < todayIso });
      }
    }
  }
  return out.sort((a, b) => a.planting.plannedDate!.localeCompare(b.planting.plannedDate!) || a.planting.id.localeCompare(b.planting.id));
}

/** The last day of the week of `today` (weeks start on Monday). */
export function endOfThisWeek(today: Date): Date {
  const d = startOfDay(today);
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  return addDays(d, 6 - dow);
}

/** A valid ISO day not after today: what a planted/cleared date may be. */
export function clampToToday(date: string | undefined, today: string): string {
  if (!isIsoDay(date)) return today;
  return date > today ? today : date;
}

/**
 * How many seasons of history a bed holds (cleared crops of both layers,
 * skipped plans excluded), for the delete confirmation. Rows whose season cannot be told
 * (no dates, no season, no garden creation date) are not counted.
 */
export function historySeasonCount(bed: Bed, ctx: OccupancyCtx): number {
  const seasons = new Set<number>();
  for (const { planting: p } of layeredPlantings(bed)) {
    if (p.status !== "cleared" || isSkippedPlan(p)) continue;
    const season = plantingSeason(p, ctx);
    if (season !== null) seasons.add(season);
  }
  return seasons.size;
}
