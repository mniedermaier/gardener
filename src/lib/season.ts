import { addDays, addWeeks, addYears, isAfter, isBefore, startOfDay } from "date-fns";
import type { Plant } from "@/types/plant";
import type { CellPlanting, EnvironmentType, Garden } from "@/types/garden";
import { getFrostProtectionWeeks } from "@/types/garden";
import { toDate } from "@/lib/format";
import { DEFAULT_METRIC_GRID_CM, intercropPlants, plantsByCrop } from "@/lib/plantCounts";
import { layeredPlantings } from "@/lib/layers";
import { PERENNIAL_IDS } from "@/lib/seedViability";

/**
 * One source of truth for a crop's season: the phase windows (Kalender,
 * Pflanzendetail), "what is harvestable now" (Dashboard) and which crops suit
 * which bed type (Palette "Jetzt"). Everything is relative to the user's last
 * spring frost; protected beds (greenhouse, cold frame …) shift spring dates
 * earlier AND keep the season open longer in autumn.
 */

export type Phase = "sowIndoors" | "sowOutdoors" | "transplant" | "harvest";
export const PHASES: Phase[] = ["sowIndoors", "sowOutdoors", "transplant", "harvest"];

export interface PhaseWindow {
  phase: Phase;
  start: Date;
  end: Date;
  /** Harvest only: the estimated autumn frost set the end, so only a short late grace follows (see harvestOpenUntil). */
  frostCut?: boolean;
}

/** Window lengths in weeks (shared by every view). */
const PHASE_WEEKS = { sowIndoors: 3, sowOutdoors: 4, transplant: 3 } as const;

/** Typical gap between last spring and first autumn frost in Central Europe (~5 months). */
export const FROST_FREE_DAYS = 150;

/** The frost day of the stored date, moved into `now`'s year (a stale year must not shift every window). */
export function seasonFrost(lastFrostDate: string, now: Date = new Date()): Date {
  const stored = toDate(lastFrostDate) ?? new Date(now.getFullYear(), 4, 15);
  return new Date(now.getFullYear(), stored.getMonth(), stored.getDate());
}

/** Estimated first autumn frost for a last spring frost. */
export function estimateFirstFrost(lastFrost: Date): Date {
  return addDays(lastFrost, FROST_FREE_DAYS);
}

/** Crops that keep bearing until the autumn frost once they have started. */
const CONTINUOUS = new Set([
  "tomato", "pepper", "eggplant", "cucumber", "zucchini", "chard", "kale", "leek",
  "basil", "parsley", "chives", "mint", "thyme", "rosemary", "pumpkin", "squash", "celery", "endive",
  // Flowers that keep blooming until the autumn frost (bedding ones too: see NOT_HARVESTED).
  "alyssum", "calendula", "celosia", "cosmos", "dahlia", "french_marigold", "impatiens", "nasturtium",
  "ornamental_salvia", "pansy", "petunia", "signet_marigold", "snapdragon", "statice", "strawflower", "zinnia",
]);

/**
 * Bedding flowers and green manure: nothing is cut or picked. Their window is
 * only their time in the bed (occupancy and the clear task). Nothing shows a
 * harvest for them: no harvest task, bar, status, "ready to harvest" item, log
 * action or harvest wording ("Flowers after" instead of "Ready to harvest after").
 */
const NOT_HARVESTED = new Set(["alyssum", "crimson_clover", "french_marigold", "impatiens", "ornamental_salvia", "pansy", "petunia"]);

/** Whether the crop is ever harvested (cut, picked): false for bedding flowers and green manure. */
export function isHarvested(plant: Pick<Plant, "id">): boolean {
  return !NOT_HARVESTED.has(plant.id);
}
/** Shrubs: no windowsill, raised bed or vertical bed. Perennials: PERENNIAL_IDS (lib/seedViability). */
const WOODY = new Set(["raspberry", "blueberry", "currant", "gooseberry", "rosemary", "lavender"]);

export function isContinuousCropper(plant: Plant): boolean {
  return CONTINUOUS.has(plant.id);
}

/**
 * Continuous croppers that stand a light frost: the frost estimate is only a
 * guess for them (see harvestEnd). Every other continuous cropper is frost-tender.
 * Must match isFrostSensitive for the catalog (a test pins it); a separate id
 * set because a crop's hardiness is not its planting offset.
 */
export const FROST_HARDY: ReadonlySet<string> = new Set([
  "celery", "chard", "chives", "endive", "kale", "leek", "mint", "parsley", "rosemary", "thyme",
  "alyssum", "calendula", "pansy", "snapdragon", "statice",
]);

/** Tender crops sown straight into the bed after the last frost. */
const TENDER_DIRECT_SOWN = new Set(["bean", "corn", "sunflower", "nasturtium", "zinnia", "cosmos", "french_marigold", "signet_marigold"]);

/**
 * Frost-tender = set out only *after* the last frost (transplantWeeks > 0) or a
 * tender direct sowing (bean, maize, sunflower, nasturtium, zinnia, cosmos, marigolds). Hardy crops planted at the
 * frost date (chard, leek, celery: transplantWeeks 0), winter vegetables and
 * perennial herbs stand a few degrees below zero; rosemary is borderline
 * but survives a light frost. Used by the frost alert and the planting advice.
 */
export function isFrostSensitive(plant: Pick<Plant, "id" | "harvestDaysMin" | "harvestDaysMax" | "transplantWeeks">): boolean {
  return (harvestTiming(plant)?.max ?? 0) < 365 && plant.id !== "rosemary" && ((plant.transplantWeeks ?? -1) > 0 || TENDER_DIRECT_SOWN.has(plant.id));
}

/**
 * A frost estimate that leaves less than this much harvest time is ignored for
 * frost-hardy continuous croppers, unless it comes after their own end: their
 * own days apply instead. Without it a window opening on the frost day would
 * shrink to a single day, while one opening a day later kept its full length.
 */
export const MIN_FROST_WINDOW_DAYS = 14;

/**
 * End of a harvest window: `ownEnd` (planting + max days), or the autumn frost
 * (`seasonEnd`) for a continuous cropper. A frost-tender one (tomato, pumpkin …)
 * always ends at the frost, never later: planted too late, its window collapses
 * to its start day rather than running into winter. For a frost-hardy one the
 * frost date is only a rough estimate; when it falls before the crop's own end
 * and leaves less than MIN_FROST_WINDOW_DAYS of harvest, the crop's own days
 * win. Either way a window never ends before it starts. `frostCut` tells
 * whether the frost set the end.
 */
function harvestEnd(plant: Plant, start: Date, ownEnd: Date, seasonEnd: Date): { end: Date; frostCut: boolean } {
  if (!isContinuousCropper(plant)) return { end: ownEnd, frostCut: false };
  if (!FROST_HARDY.has(plant.id)) return { end: seasonEnd < start ? start : seasonEnd, frostCut: true };
  // Never shorter than the crop's own days; a frost after them always counts.
  if (seasonEnd >= ownEnd || seasonEnd >= addDays(start, MIN_FROST_WINDOW_DAYS)) return { end: seasonEnd, frostCut: true };
  return { end: ownEnd, frostCut: false };
}

export function isPerennial(plant: Plant): boolean {
  return PERENNIAL_IDS.has(plant.id) || (harvestTiming(plant)?.max ?? 0) >= 365;
}

export function isWoody(plant: Plant): boolean {
  return WOODY.has(plant.id) || (plant.category === "berry" && (harvestTiming(plant)?.max ?? 0) >= 365);
}

const PROTECTED: EnvironmentType[] = ["greenhouse", "polytunnel", "cold_frame"];

/**
 * Does the crop belong in this kind of bed? Protected structures are for
 * annual crops (no shrubs, nothing that blocks the space for 9 months like
 * garlic); windowsills take herbs and small leafy crops; containers nothing
 * that sprawls over 60 cm; raised and vertical beds no shrubs.
 */
export function suitsEnvironment(plant: Plant, env: EnvironmentType = "outdoor_bed"): boolean {
  if (PROTECTED.includes(env)) return !isPerennial(plant) && (harvestTiming(plant)?.max ?? 0) < 200;
  if (env === "windowsill") return !isWoody(plant) && (plant.category === "herb" || plant.spacingCm <= 20);
  if (env === "container") return plant.spacingCm <= 60;
  // Raised and vertical beds are vegetable beds: shrubs belong in the ground.
  if (env === "raised_bed" || env === "vertical") return !isWoody(plant);
  return true;
}

/** Use the supplied day for both ends if only one is known. */
export function harvestTiming(plant: Pick<Plant, "harvestDaysMin" | "harvestDaysMax">): { min: number; max: number } | null {
  const { harvestDaysMin: min, harvestDaysMax: max } = plant;
  if (min > 0) return { min, max: max > 0 ? max : min };
  return max > 0 ? { min: max, max } : null;
}

/**
 * Phase windows for one crop in one season. `frost` is the (this year's) last
 * frost; `frostProtectionWeeks` shifts spring earlier and extends the harvest
 * of continuous croppers past the autumn frost by the same amount.
 */
export function getPhaseWindows(plant: Plant, frost: Date, opts: { frostProtectionWeeks?: number } = {}): PhaseWindow[] {
  const protection = opts.frostProtectionWeeks ?? 0;
  const effective = addWeeks(frost, -protection);
  const at = (weeks: number | null) => (weeks === null ? null : addWeeks(effective, weeks));
  const windows: PhaseWindow[] = [];
  const indoors = at(plant.sowIndoorsWeeks);
  const outdoors = at(plant.sowOutdoorsWeeks);
  const transplant = at(plant.transplantWeeks);
  if (indoors) windows.push({ phase: "sowIndoors", start: indoors, end: addWeeks(indoors, PHASE_WEEKS.sowIndoors) });
  if (outdoors) windows.push({ phase: "sowOutdoors", start: outdoors, end: addWeeks(outdoors, PHASE_WEEKS.sowOutdoors) });
  if (transplant) windows.push({ phase: "transplant", start: transplant, end: addWeeks(transplant, PHASE_WEEKS.transplant) });
  // Harvest counts from planting out (or direct sowing). Long-lived crops get no window.
  const base = transplant ?? outdoors;
  const timing = harvestTiming(plant);
  if (base && timing && timing.max < 200) {
    const start = addDays(base, timing.min);
    const ownEnd = addDays(addWeeks(base, transplant ? PHASE_WEEKS.transplant : PHASE_WEEKS.sowOutdoors), timing.max);
    // Continuous croppers bear until the autumn frost — not shorter, and not
    // longer either (rosemary's 180 days would otherwise outlast its bed mates).
    const { end, frostCut } = harvestEnd(plant, start, ownEnd, addWeeks(estimateFirstFrost(frost), protection));
    windows.push({ phase: "harvest", start, end, frostCut });
  }
  return windows;
}

// --- Harvest ready -------------------------------------------------------------

export interface HarvestReadyItem {
  key: string;
  plantId: string;
  bedId: string;
  gardenId: string;
  bedName: string;
  /**
   * Plants of that crop in the bed whose window is open (lib/plantCounts.ts
   * plantsByCrop, plus intercropPlants of its growing intercrops): one per
   * cell in classic beds. The name predates plant counts.
   */
  cells: number;
  /** Past the expected window: harvest soon or it gets woody. */
  late: boolean;
  /** Earliest end of the window among the cells (sort key: what closes first). */
  end: Date;
}

/** Days a harvest stays listed after its window closed (then marked late). */
export const HARVEST_GRACE_DAYS = 21;

/**
 * Late grace after a window the estimated autumn frost ended. The estimate
 * (last frost + FROST_FREE_DAYS) is rough, so the crop should not vanish the
 * day after it; a week as late is enough to clear it — a real frost is the
 * frost alert's job, which keeps tender crops at risk until end + HARVEST_GRACE_DAYS.
 */
export const FROST_CUT_GRACE_DAYS = 7;

/**
 * Last day a harvest window is still listed ("Heute", the calendar's "Jetzt
 * dran", the bed list): its end plus HARVEST_GRACE_DAYS as late, or
 * FROST_CUT_GRACE_DAYS when the estimated frost ended it.
 */
export function harvestOpenUntil(window: { end: Date; frostCut?: boolean }): Date {
  return addDays(window.end, window.frostCut ? FROST_CUT_GRACE_DAYS : HARVEST_GRACE_DAYS);
}

export type HarvestStatus = "open" | "late" | "over";

/**
 * Where a harvest window stands on `day` (bed list label): open until its end
 * (also before it starts), then late until harvestOpenUntil, then over — the
 * same cut-offs as "Heute" and the calendar's "Jetzt dran".
 */
export function harvestStatus(window: { end: Date; frostCut?: boolean }, day: Date): HarvestStatus {
  if (harvestOpenUntil(window) < day) return "over";
  return window.end < day ? "late" : "open";
}

/** A window moved into next season (the calendar's "later" preview), keeping its flags. */
export function nextSeasonRange<T extends { start: Date; end: Date }>(range: T): T {
  return { ...range, start: addYears(range.start, 1), end: addYears(range.end, 1) };
}

/**
 * Harvest window from real planting dates: earliest planting + min days to
 * the latest + max days. Continuous croppers (tomato, chard …) stay open
 * until the autumn frost, shifted by the bed's frost protection (see
 * harvestEnd) — getHarvestReady reads this window, so "Heute", calendar and
 * bed list agree. The frost is the one of the latest planting's year: a
 * tomato from last year ended with last year's frost, next year's plan ends
 * with next year's. Only perennials (thyme, chives …) planted in an earlier
 * year bear again until this year's frost. Null without dates or for
 * perennials harvested after a year or more — callers then fall back to the
 * season windows from the frost date.
 */
export function plantedHarvestWindow(
  plant: Plant,
  plantedDates: string[],
  season?: {
    lastFrostDate: string;
    now: Date;
    protectionWeeks: number;
    /**
     * A day of the season whose frost applies (default: the latest planting).
     * South of the equator a season runs from July to June, so a planting in
     * March belongs to the season that started the July before: occupancy.ts
     * passes seasonStart(seasonOf(date)) here. North of it the year is the same.
     */
    frostDay?: Date;
  },
): { start: Date; end: Date; frostCut: boolean } | null {
  const timing = harvestTiming(plant);
  if (!timing || timing.max >= 365) return null;
  const times = plantedDates.flatMap((d) => toDate(d)?.getTime() ?? []);
  if (times.length === 0) return null;
  const start = addDays(Math.min(...times), timing.min);
  const ownEnd = addDays(Math.max(...times), timing.max);
  if (!season) return { start, end: ownEnd, frostCut: false };
  const latest = new Date(Math.max(...times));
  const day = isPerennial(plant) && latest.getFullYear() < season.now.getFullYear() ? season.now : (season.frostDay ?? latest);
  // Same rule as getPhaseWindows.
  return { start, ...harvestEnd(plant, start, ownEnd, addWeeks(estimateFirstFrost(seasonFrost(season.lastFrostDate, day)), season.protectionWeeks)) };
}

/**
 * Plantings whose harvest window (plantedHarvestWindow of the cell) is open
 * on `now`, or closed but still within its late grace (see harvestOpenUntil;
 * then marked late), grouped per bed and crop with their plant number. Only
 * cells with a planting date count. Growing intercrops with a planting date
 * count the same way (design intercropping §4): their plants join the bed's
 * entry for that crop, or make one. `gridCellSizeCm` (the global cell size)
 * only matters for the default counts of square and free beds.
 */
export function getHarvestReady(
  gardens: Garden[],
  plantMap: Map<string, Plant>,
  now: Date,
  lastFrostDate: string,
  gridCellSizeCm = DEFAULT_METRIC_GRID_CM,
): HarvestReadyItem[] {
  const day = startOfDay(now);
  const byKey = new Map<string, HarvestReadyItem>();
  for (const g of gardens) {
    for (const b of g.beds) {
      const season = { lastFrostDate, now, protectionWeeks: getFrostProtectionWeeks(b) };
      const ready: CellPlanting[] = [];
      /** The bed's entry for a crop planted on `date` whose window is open today, or null. */
      const open = (plantId: string, date: string | undefined): HarvestReadyItem | null => {
        const plant = plantMap.get(plantId);
        if (!date || !plant || !isHarvested(plant)) return null;
        const window = plantedHarvestWindow(plant, [date], season);
        if (!window) return null;
        const to = window.end;
        if (isBefore(day, window.start) || isAfter(day, harvestOpenUntil(window))) return null;
        const key = `${b.id}:${plantId}`;
        const entry = byKey.get(key) ?? { key, plantId, bedId: b.id, gardenId: g.id, bedName: b.name, cells: 0, late: false, end: to };
        if (to < entry.end) entry.end = to;
        entry.late = entry.late || isAfter(day, to);
        byKey.set(key, entry);
        return entry;
      };
      for (const c of b.cells) if (open(c.plantId, c.plantedDate)) ready.push(c);
      for (const [plantId, plants] of plantsByCrop(b, ready, plantMap, gridCellSizeCm)) {
        const entry = byKey.get(`${b.id}:${plantId}`);
        if (entry) entry.cells += plants;
      }
      for (const { planting: p, layer } of layeredPlantings(b)) {
        const plants = layer === "intercrop" && p.status === "growing" ? intercropPlants(p, plantMap.get(p.plantId), b, gridCellSizeCm) : 0;
        const entry = plants > 0 ? open(p.plantId, p.plantedDate) : null;
        if (entry) entry.cells += plants;
      }
    }
  }
  // Late first, then what closes first — the same order as the calendar's "Jetzt dran".
  return Array.from(byKey.values()).sort((a, b) => Number(b.late) - Number(a.late) || a.end.getTime() - b.end.getTime() || a.plantId.localeCompare(b.plantId));
}
