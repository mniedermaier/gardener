import type { Plant, PreservationMethod } from "@/types/plant";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { Animal } from "@/types/animal";
import type { PantryItem } from "@/types/pantry";
import { PRODUCT_NUTRITION } from "@/types/animal";
import { bedCropAreas, bedPlantAreas, capToConsumption, DAILY_KCAL_PER_PERSON, getForecastProductKg, intercropAreas, plantAreaM2, PRODUCT_TYPES } from "@/lib/metrics";
import { addWeeks, addDays, parseISO, getMonth } from "date-fns";
import { bedAt, cachedOccupancy, isSkippedPlan, occupancy, plantingsAt, seasonOf, usableCells, type OccupancyCtx, type OccupancyOf } from "@/lib/occupancy";
import { getFrostProtectionWeeks } from "@/types/garden";
import { getPhaseWindows, harvestTiming, plantedHarvestWindow } from "@/lib/season";
import { bedCellCm, intercropAreaM2, plantingKeyAreaM2, plantingLayout } from "@/lib/plantCounts";
import { findPlanting, layeredPlantings, type Layer } from "@/lib/layers";

// --- Types ---

export interface PlantYieldEstimate {
  plantId: string;
  areaM2: number;
  estimatedKg: number;
  calories: number;
  proteinG: number;
  vitaminCMg: number;
  fiberG: number;
  harvestMonths: number[]; // 0-11
  preservable: boolean;
}

export interface MonthlyFood {
  month: number; // 0-11
  /** Garden produce eaten fresh in its harvest months (preserved surplus excluded). */
  freshKg: number;
  /** Eggs, honey, meat — kept apart so the garden kg match the yield forecast. */
  animalKg: number;
  storedKg: number;
  totalKg: number;
  calories: number;
  /**
   * Calories of a typical year: fresh produce plus the simulated preserved
   * surplus, without today's real pantry stock — the basis of the annual
   * forecast, so the month strip averages to the headline figure.
   */
  typicalCalories: number;
  caloriesNeeded: number;
  coveragePercent: number;
  /** Planned, not yet planted crops harvested in this month of the year of `now` (plannedKgByMonth); not in totalKg. */
  plannedKg: number;
}

export interface StorageRequirement {
  plantId: string;
  method: PreservationMethod;
  quantityKg: number;
  shelfLifeMonths: number;
  label: string;
}

export interface NutritionCoverage {
  calories: { produced: number; needed: number; percent: number };
  protein: { produced: number; needed: number; percent: number };
  vitaminC: { produced: number; needed: number; percent: number };
  fiber: { produced: number; needed: number; percent: number };
}

export interface NutritionGap {
  nutrient: "calories" | "protein" | "vitaminC" | "fiber";
  percent: number;
  suggestion: string;
}

/**
 * Months that have to be bridged from storage in a central-European climate
 * (no meaningful fresh harvest): November–April. Only these count towards
 * the *winter* gap; low months in summer are a planning gap, not a storage one.
 */
export const STORAGE_MONTHS = [10, 11, 0, 1, 2, 3];

/** Below this monthly calorie coverage a month counts as a gap. */
export const LOW_COVERAGE_PERCENT = 25;

export interface WinterGap {
  months: number[]; // storage-period months (Nov–Apr) with <25% coverage
  storedCaloriesNeeded: number;
  storedKgNeeded: number;
}

export interface AnimalYieldEstimate {
  animalType: string;
  productType: string;
  quantityKg: number;
  calories: number;
  proteinG: number;
}

/** A calendar month: `month` 0-11 of `year`. */
export interface YearMonth {
  year: number;
  month: number;
}

/** Expected yield of one planting (forecastPlanting). */
export interface PlantingForecast {
  plantingId: string;
  plantId: string;
  /** Season of the planting's first day in the bed (occupancy.ts seasonOf). */
  season: number | null;
  /** Credited growing area in m² (see forecastPlanting). */
  areaM2: number;
  kg: number;
  /** occupancy().harvest; null for perennials and crops without a window. */
  harvest: { start: Date; end: Date } | null;
  /** Calendar months of the harvest window (windowYearMonths), in order; empty without a window. */
  harvestMonths: YearMonth[];
}

/**
 * Planned plantings of one season that are not planted yet: kept apart from
 * the current crops, so the headline never counts a plan as a harvest.
 */
export interface PlannedForecast {
  season: number;
  totalKg: number;
  /** Per crop: kg and credited m² of its plans. */
  byPlant: Record<string, { kg: number; areaM2: number }>;
}

export interface SufficiencyResult {
  plantYields: PlantYieldEstimate[];
  animalYields: AnimalYieldEstimate[];
  totalYieldKg: number;
  nutrition: NutritionCoverage;
  gaps: NutritionGap[];
  monthlyFood: MonthlyFood[];
  storageRequirements: StorageRequirement[];
  winterGap: WinterGap | null;
  /** All months (0–11) below LOW_COVERAGE_PERCENT, summer included. */
  lowMonths: number[];
  annualCoveragePercent: number;
  /** Planned, not yet planted crops of the chosen season; not part of any figure above. */
  planned: PlannedForecast;
}

// --- Constants ---

/**
 * Daily reference intake per adult (DGE reference values, rounded):
 * 2000 kcal (same as metrics.ts), protein 0.8 g/kg × ~65 kg ≈ 50 g,
 * vitamin C 95–110 mg → 100 mg, fibre ≥ 30 g.
 */
const DAILY_NEEDS = {
  calories: DAILY_KCAL_PER_PERSON,
  proteinG: 50,
  vitaminCMg: 100,
  fiberG: 30,
};

// How long each preservation method extends shelf life (months)
const PRESERVATION_SHELF_LIFE: Record<PreservationMethod, number> = {
  freezing: 12,
  canning: 24,
  fermenting: 6,
  drying: 12,
  root_cellar: 6,
};

// Average calories per kg for preservation loss factor
const PRESERVATION_LOSS: Record<PreservationMethod, number> = {
  freezing: 0.9,   // 10% nutrient loss
  canning: 0.8,    // 20% loss
  fermenting: 0.85,
  drying: 0.7,     // concentrated but some loss
  root_cellar: 0.95,
};

const SUGGESTIONS: Record<string, string> = {
  calories: "potato,corn,bean,pumpkin,squash",
  protein: "bean,pea,kale,spinach,broccoli",
  vitaminC: "pepper,kale,broccoli,parsley,strawberry",
  fiber: "pea,bean,kale,raspberry,beetroot",
};

// --- Core Functions ---

/** Credited growing area of one crop over all beds, both layers (lib/metrics bedCropAreas; one cell per plant without `plants`). */
export function estimatePlantArea(
  gardens: Garden[],
  plantId: string,
  gridCellSizeCm: number,
  plants?: Map<string, Plant>,
): number {
  let area = 0;
  for (const g of gardens) for (const b of g.beds) {
    for (const r of bedCropAreas(b, plants ?? null, gridCellSizeCm)) if (r.plantId === plantId) area += r.areaM2;
  }
  return area;
}

export function calculatePlantYield(
  plant: Plant,
  areaM2: number,
): PlantYieldEstimate {
  const yieldKg = areaM2 * (plant.expectedYieldKgPerM2 ?? 0);
  const yieldG = yieldKg * 1000;
  const portions = yieldG / 100;

  return {
    plantId: plant.id,
    areaM2,
    estimatedKg: Math.round(yieldKg * 10) / 10,
    calories: Math.round(portions * (plant.caloriesPer100g ?? 0)),
    proteinG: Math.round(portions * (plant.proteinPer100g ?? 0) * 10) / 10,
    vitaminCMg: Math.round(portions * (plant.vitaminCPer100g ?? 0)),
    fiberG: Math.round(portions * (plant.fiberPer100g ?? 0) * 10) / 10,
    harvestMonths: [],
    preservable: (plant.preservationMethods ?? []).length > 0,
  };
}

/** Calendar months a [start, end] window touches, sampled like windowMonths, in order. */
export function windowYearMonths(start: Date, end: Date): YearMonth[] {
  const seen = new Set<number>();
  for (let d = start; d <= end; d = addDays(d, 15)) seen.add(d.getFullYear() * 12 + d.getMonth());
  seen.add(end.getFullYear() * 12 + end.getMonth());
  return [...seen].sort((a, b) => a - b).map((k) => ({ year: Math.floor(k / 12), month: k % 12 }));
}

/** Months (0-11) a [start, end] window touches, sampled every 15 days plus the end. */
export function windowMonths(start: Date, end: Date): number[] {
  const months = new Set<number>();
  for (let d = start; d <= end; d = addDays(d, 15)) months.add(getMonth(d));
  months.add(getMonth(end));
  return Array.from(months).sort((a, b) => a - b);
}

/**
 * Months (0-11) of the season's harvest window: the calendar's harvest phase
 * (getPhaseWindows), so continuous croppers end at the autumn frost here too.
 * Crops the calendar gives no harvest window (garlic, nothing to sow or plant
 * out) count from the frost-date planting + harvest days; perennials get none.
 */
function getHarvestMonths(
  plant: Plant,
  lastFrostDate: string,
  frostProtectionWeeks: number,
): number[] {
  const timing = harvestTiming(plant);
  if (!timing || timing.max >= 365) return [];
  const frostDate = parseISO(lastFrostDate);
  const harvest = getPhaseWindows(plant, frostDate, { frostProtectionWeeks }).find((w) => w.phase === "harvest");
  if (harvest) return windowMonths(harvest.start, harvest.end);

  const effectiveFrost = addWeeks(frostDate, -frostProtectionWeeks);
  const base = plant.transplantWeeks !== null
    ? addWeeks(effectiveFrost, plant.transplantWeeks)
    : plant.sowOutdoorsWeeks !== null
      ? addWeeks(effectiveFrost, plant.sowOutdoorsWeeks)
      : effectiveFrost;
  return windowMonths(addDays(base, timing.min), addDays(base, timing.max));
}

/** Months (0-11) of the harvest window from real planting dates (see plantedHarvestWindow). */
function getPlantedHarvestMonths(plant: Plant, plantedDates: string[], season: { lastFrostDate: string; now: Date; protectionWeeks: number }): number[] {
  const window = plantedHarvestWindow(plant, plantedDates, season);
  return window ? windowMonths(window.start, window.end) : [];
}

/** OccupancyCtx plus the planner's cell size (plantAreaM2). */
export type ForecastCtx = OccupancyCtx & { gridCellSizeCm: number };

/**
 * The bed's plantings that are not read in the classic layout (square or free
 * bed, or history frozen in one), by id; null when there is none, as in every
 * classic bed without such history. Beds are immutable, so one lookup per bed.
 */
const nonGridCache = new WeakMap<Bed, Map<string, Planting> | null>();
function nonGridPlantings(bed: Bed): Map<string, Planting> | null {
  let found = nonGridCache.get(bed);
  if (found === undefined) {
    const list = bed.plantings.filter((o) => plantingLayout(o, bed) !== "grid");
    found = list.length > 0 ? new Map(list.map((o) => [o.id, o])) : null;
    nonGridCache.set(bed, found);
  }
  return found;
}

/**
 * Area per key of a classic-layout planting: plantAreaM2 at the bed's cell
 * size, scaled down when the bed as it stands in [from, to] (bedAt, with this
 * planting on its keys) is planted denser than its `usableCount` cells allow.
 * Rows of square- or free-layout plantings in that view count with their own
 * key area.
 */
function classicKeyArea(p: Planting, plant: Plant, bed: Bed, usableCount: number, from: Date, to: Date, keys: string[], ctx: ForecastCtx, occOf: OccupancyOf): number {
  const cm = bedCellCm(bed, ctx.gridCellSizeCm);
  const nonGrid = nonGridPlantings(bed);
  const areaOf = (plantId: string, owner: Planting | undefined) =>
    owner && owner.plantId === plantId && plantingLayout(owner, bed) !== "grid"
      ? plantingKeyAreaM2(owner, ctx.plantMap.get(plantId), bed, ctx.gridCellSizeCm)
      : plantAreaM2(ctx.plantMap.get(plantId), cm);
  // Density: the bed as it stands in that time, with this planting on its cells.
  const crop = new Map<string, { plantId: string; owner: Planting | undefined }>();
  for (const c of bedAt(bed, from, to, ctx, occOf).bed.cells) {
    const owner = nonGrid && c.plantingId !== undefined ? nonGrid.get(c.plantingId) : undefined;
    crop.set(`${c.cellX}-${c.cellY}`, { plantId: c.plantId, owner });
  }
  for (const k of keys) crop.set(k, { plantId: p.plantId, owner: p });
  const usable = Math.max(1, usableCount) * (cm / 100) ** 2;
  let sum = 0;
  for (const { plantId, owner } of crop.values()) sum += areaOf(plantId, owner);
  const factor = sum > usable ? usable / sum : 1;
  return plantAreaM2(plant, cm) * factor;
}

/**
 * Expected yield of one planting (design docs/design/seasonal-planning.md §6.1).
 * Pure: every date comes from `ctx` (today) and the planting itself.
 *
 *  - Area: plantAreaM2 for each of the planting's usable cells, scaled down
 *    like bedPlantAreas when the bed is planted denser than its usable area
 *    allows, measured on the bedAt view of the planting's own time in the bed
 *    (its cells counted as its crop). This is a conservative approximation:
 *    the view holds one crop per cell for the whole window (the one with the
 *    largest share), so a bed that is only briefly crowded, or crowded by a
 *    crop that leaves early in the window, still scales the plan down as if
 *    the crowding lasted the whole time. Current crops are scaled the same way
 *    on today's bed, so a plan never yields more per m² than they do.
 *    Square- and free-layout plantings (lib/plantCounts.ts plantingLayout)
 *    take plantingAreaM2 per key instead and skip the density pass: their
 *    footprint caps them already (design plant-counts §3.5).
 *  - A cell another planting also occupies in that time (an overlap) is
 *    credited by the planting's share of the cell's occupied days, so
 *    two crops in one cell never both yield from all of it.
 *  - kg = area × expectedYieldKgPerM2, harvested in the calendar months of
 *    occupancy().harvest (windowYearMonths: the sampling of windowMonths, with
 *    the year, so a harvest next year is never drawn in this year's months).
 *    Perennials and crops without a window keep their kg but get no months.
 *
 *  - Intercrops (design intercropping §6): intercropAreaM2 in every layout,
 *    no density pass and no overlap share, so they neither take area from the
 *    main layer nor from each other; harvest months as above. Main-layer
 *    forecasts never look at intercrops (plantingsAt and bedAt are main-only).
 *
 * Null for crops the catalog does not know and for skipped plans.
 * `occOf` lets a caller that forecasts many plantings of one bed share one
 * occupancy cache (lib/analytics.ts); the result is the same. `layer` is the
 * planting's layer when the caller knows it; otherwise it is looked up
 * (findPlanting; a planting that is not stored counts as main).
 */
export function forecastPlanting(p: Planting, bed: Bed, ctx: ForecastCtx, occOf: OccupancyOf = occupancy, layer?: Layer): PlantingForecast | null {
  const plant = ctx.plantMap.get(p.plantId);
  if (!plant || isSkippedPlan(p)) return null;
  const occ = occOf(p, bed, ctx);
  const result = (areaM2: number): PlantingForecast => ({
    plantingId: p.id,
    plantId: p.plantId,
    season: occ.start ? seasonOf(occ.start, ctx.locationLat) : null,
    areaM2,
    kg: areaM2 * (plant.expectedYieldKgPerM2 ?? 0),
    harvest: occ.harvest ? { start: occ.harvest.start, end: occ.harvest.end } : null,
    harvestMonths: occ.harvest ? windowYearMonths(occ.harvest.start, occ.harvest.end) : [],
  });
  const intercrop = layer !== undefined
    ? layer === "intercrop"
    : Array.isArray(bed.intercrops) && bed.intercrops.length > 0 && findPlanting(bed, p.id)?.layer === "intercrop";
  if (intercrop) return result(intercropAreaM2(p, plant, bed, ctx.gridCellSizeCm));

  const from = occ.start ?? new Date(ctx.today.getFullYear(), ctx.today.getMonth(), ctx.today.getDate());
  // occ.end is the day the cells are free again: the last day in the bed is the one before.
  const lastDay = occ.end ? addDays(occ.end, -1) : addDays(from, 364);
  const to = lastDay < from ? from : lastDay;

  const cells = usableCells(bed);
  const keys = [...new Set(p.cells)].filter(cells.has);

  // Overlaps: the planting's share of each cell's occupied days in its window.
  const own = new Map<string, number>();
  const total = new Map<string, number>();
  // Only this planting's keys are read: on a full 2,000-cell bed that saves the work for every other key (§10).
  for (const e of plantingsAt(bed, from, to, ctx, occOf, new Set(keys))) {
    total.set(e.key, (total.get(e.key) ?? 0) + e.share);
    if (e.planting.id === p.id) own.set(e.key, e.share);
  }

  const perPlant = plantingLayout(p, bed) === "grid"
    ? classicKeyArea(p, plant, bed, cells.count, from, to, keys, ctx, occOf)
    // Square and free layouts: the footprint caps every planting, so footprints never
    // overlap and the density factor would always be 1 (design plant-counts §3.5).
    : plantingKeyAreaM2(p, plant, bed, ctx.gridCellSizeCm);
  let areaM2 = 0;
  for (const k of keys) {
    const mine = own.get(k) ?? 0;
    const all = total.get(k) ?? 0;
    areaM2 += perPlant * (mine > 0 && all > 0 ? mine / all : 1);
  }
  return result(areaM2);
}

/**
 * Forecasts of every planned planting of both layers (status "planned": not in the ground
 * yet), computed once and then summed per season (summarizePlanned) or per
 * month (plannedKgByMonth). Growing crops are the current forecast and cleared
 * ones are history, so no planting is ever counted twice. An overdue plan
 * whose harvest window has already ended before today will not yield any more
 * and is left out; plans without a window (perennials) stay.
 */
export function plannedPlantingForecasts(gardens: Garden[], ctx: Omit<ForecastCtx, "gardenCreatedAt">): PlantingForecast[] {
  const today = new Date(ctx.today.getFullYear(), ctx.today.getMonth(), ctx.today.getDate());
  const out: PlantingForecast[] = [];
  // One occupancy per planting for the whole call: every plan of a bed reads the bed's other
  // plantings (plantingsAt), so without it a bed of P plantings costs P² occupancies (§10).
  // Each planting belongs to one garden, so its context never changes within the call.
  const occOf = cachedOccupancy();
  for (const g of gardens) {
    const gctx: ForecastCtx = { ...ctx, gardenCreatedAt: g.createdAt };
    for (const b of g.beds) {
      for (const { planting: p, layer } of layeredPlantings(b)) {
        if (p.status !== "planned") continue;
        const fc = forecastPlanting(p, b, gctx, occOf, layer);
        if (!fc || fc.areaM2 <= 0 || (fc.harvest && fc.harvest.end < today)) continue;
        out.push(fc);
      }
    }
  }
  return out;
}

/** The planned forecasts whose first day in the bed falls into `season`, per crop. */
export function summarizePlanned(forecasts: PlantingForecast[], season: number): PlannedForecast {
  const byPlant: PlannedForecast["byPlant"] = {};
  let totalKg = 0;
  for (const fc of forecasts) {
    if (fc.season !== season) continue;
    const row = byPlant[fc.plantId] ?? { kg: 0, areaM2: 0 };
    row.kg += fc.kg;
    row.areaM2 += fc.areaM2;
    byPlant[fc.plantId] = row;
    totalKg += fc.kg;
  }
  return { season, totalKg, byPlant };
}

/**
 * Planned kg per month (0-11) of calendar year `year`, whatever season the
 * plans belong to: each plan's kg spread evenly over its harvest months, and
 * only the months that lie in `year` counted.
 */
export function plannedKgByMonth(forecasts: PlantingForecast[], year: number): number[] {
  const out: number[] = Array.from({ length: 12 }, () => 0);
  for (const fc of forecasts) {
    for (const ym of fc.harvestMonths) if (ym.year === year) out[ym.month] += fc.kg / fc.harvestMonths.length;
  }
  return out;
}

/** Whether any bed holds a plan (either layer) that is not planted yet. */
export function hasPlannedPlantings(gardens: Garden[]): boolean {
  return gardens.some((g) => g.beds.some((b) => layeredPlantings(b).some((e) => e.planting.status === "planned")));
}

export function calculateSufficiency(
  gardens: Garden[],
  plants: Plant[],
  familySize: number,
  gridCellSizeCm: number,
  lastFrostDate: string = "2026-05-15",
  animals: Animal[] = [],
  pantryItems: PantryItem[] = [],
  now: Date = new Date(),
  opts: {
    locationLat?: number | null;
    /** Season of `planned`: default the season of `now` (seasonOf, with `locationLat`). */
    season?: number;
    /** plannedPlantingForecasts, when the caller already has them (usePlannedForecasts); computed here otherwise. */
    planned?: PlantingForecast[];
  } = {},
): SufficiencyResult {
  const plantMap = new Map(plants.map((p) => [p.id, p]));

  // Calculate yields with harvest months
  const plantYields: PlantYieldEstimate[] = [];
  // Aggregate by plant
  const plantAreas = new Map<string, { area: number; protections: number[]; planted: Set<string> }>();
  for (const g of gardens) {
    for (const b of g.beds) {
      const protection = getFrostProtectionWeeks(b);
      // bedPlantAreas keeps the cell order, so index i is bed.cells[i].
      bedPlantAreas(b, plantMap, gridCellSizeCm).forEach((r, i) => {
        const existing = plantAreas.get(r.plantId) ?? { area: 0, protections: [], planted: new Set<string>() };
        existing.area += r.areaM2;
        if (!existing.protections.includes(protection)) existing.protections.push(protection);
        const plantedDate = b.cells[i]?.plantedDate;
        if (plantedDate) existing.planted.add(plantedDate);
        plantAreas.set(r.plantId, existing);
      });
      // Growing intercrops (design intercropping §6): their own area, no share with the main layer.
      for (const r of intercropAreas(b, plantMap, gridCellSizeCm)) {
        const existing = plantAreas.get(r.plantId) ?? { area: 0, protections: [], planted: new Set<string>() };
        existing.area += r.areaM2;
        if (!existing.protections.includes(protection)) existing.protections.push(protection);
        if (r.plantedDate) existing.planted.add(r.plantedDate);
        plantAreas.set(r.plantId, existing);
      }
    }
  }

  for (const [plantId, { area, protections, planted }] of plantAreas) {
    const plant = plantMap.get(plantId);
    if (!plant || area <= 0) continue;
    const yield_ = calculatePlantYield(plant, area);
    // Real planting dates win (an autumn sowing of lamb's lettuce is harvested
    // in winter, as the calendar shows); otherwise the spring sowing from the
    // frost date, with the bed's best frost protection.
    yield_.harvestMonths = planted.size > 0
      ? getPlantedHarvestMonths(plant, [...planted], { lastFrostDate, now, protectionWeeks: Math.max(...protections) })
      : getHarvestMonths(plant, lastFrostDate, Math.max(...protections));
    plantYields.push(yield_);
  }

  // --- Animal yields ---
  // Typical herd output (metrics.ts), counted only up to the household's
  // typical consumption — the same rule as the headline self-sufficiency, so
  // the nutrition card and the headline never disagree. Non-food products
  // (wax, wool) are left out.
  const herd = capToConsumption(getForecastProductKg(animals), familySize);
  const animalYields: AnimalYieldEstimate[] = [];
  for (const productType of PRODUCT_TYPES) {
    const kg = herd.counted[productType];
    const nutrition = PRODUCT_NUTRITION[productType];
    if (kg <= 0 || nutrition.caloriesPer100g <= 0) continue;
    animalYields.push({
      animalType: "herd",
      productType,
      quantityKg: Math.round(kg * 10) / 10,
      calories: kg * 10 * nutrition.caloriesPer100g,
      proteinG: Math.round(kg * 10 * nutrition.proteinPer100g * 10) / 10,
    });
  }

  const totalAnimalKg = animalYields.reduce((s, y) => s + y.quantityKg, 0);
  const totalYieldKg = plantYields.reduce((s, y) => s + y.estimatedKg, 0) + totalAnimalKg;

  // --- Monthly food availability ---
  const monthlyCalories = Array.from({ length: 12 }, () => 0);
  const monthlyKg = Array.from({ length: 12 }, () => 0);
  const animalKg = Array.from({ length: 12 }, () => 0);

  // Distribute animal production across months
  // Eggs: year-round (all 12 months), honey: May-Sep, meat: spread across year
  for (const ay of animalYields) {
    const months = ay.productType === "honey"
      ? [4, 5, 6, 7, 8] // May-Sep
      : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]; // year-round
    const kgPerMonth = ay.quantityKg / months.length;
    const calPerMonth = ay.calories / months.length;
    for (const m of months) {
      animalKg[m] += kgPerMonth;
      monthlyCalories[m] += calPerMonth;
    }
  }

  // Distribute fresh production across harvest months
  for (const y of plantYields) {
    if (y.harvestMonths.length === 0) continue;
    const kgPerMonth = y.estimatedKg / y.harvestMonths.length;
    const calPerMonth = y.calories / y.harvestMonths.length;
    for (const m of y.harvestMonths) {
      monthlyKg[m] += kgPerMonth;
      monthlyCalories[m] += calPerMonth;
    }
  }

  // Calculate storage: surplus from harvest months extends to winter months
  const storedKg = Array.from({ length: 12 }, () => 0);
  const storedCalories = Array.from({ length: 12 }, () => 0);

  // Preserve surplus: if a month produces > 50% more than monthly need, preserve the rest
  const monthlyCalNeed = (DAILY_NEEDS.calories * familySize * 30.5);
  const storageRequirements: StorageRequirement[] = [];

  for (const y of plantYields) {
    if (!y.preservable || y.harvestMonths.length === 0) continue;
    const plant = plantMap.get(y.plantId);
    if (!plant) continue;

    const methods = plant.preservationMethods ?? [];
    if (methods.length === 0) continue;
    const bestMethod = methods[0]; // use first method as primary
    const shelfLife = PRESERVATION_SHELF_LIFE[bestMethod];
    const lossFactor = PRESERVATION_LOSS[bestMethod];

    // Calculate surplus beyond fresh eating
    const totalHarvestCal = y.calories;
    const freshUseCal = Math.min(totalHarvestCal, monthlyCalNeed * y.harvestMonths.length * 0.5);
    const surplusCal = totalHarvestCal - freshUseCal;

    if (surplusCal > 0 && shelfLife > 0) {
      const surplusKg = y.estimatedKg * (surplusCal / totalHarvestCal);
      const preservedCal = surplusCal * lossFactor;
      const preservedKg = surplusKg * lossFactor;

      // Spread preserved food across following months
      const lastHarvestMonth = Math.max(...y.harvestMonths);
      const storageMonths: number[] = [];
      for (let i = 1; i <= shelfLife && i <= 12; i++) {
        const m = (lastHarvestMonth + i) % 12;
        if (!y.harvestMonths.includes(m)) {
          storageMonths.push(m);
        }
      }

      if (storageMonths.length > 0) {
        const calPerStorageMonth = preservedCal / storageMonths.length;
        const kgPerStorageMonth = preservedKg / storageMonths.length;
        for (const m of storageMonths) {
          storedCalories[m] += calPerStorageMonth;
          storedKg[m] += kgPerStorageMonth;
        }
        // The preserved part is no longer eaten fresh: move it out of the
        // harvest months, so no kilogram is counted twice.
        for (const m of y.harvestMonths) {
          monthlyKg[m] -= surplusKg / y.harvestMonths.length;
          monthlyCalories[m] -= surplusCal / y.harvestMonths.length;
        }

        storageRequirements.push({
          plantId: y.plantId,
          method: bestMethod,
          quantityKg: Math.round(surplusKg * 10) / 10,
          shelfLifeMonths: shelfLife,
          label: bestMethod,
        });
      }
    }
  }

  // Real stock from the pantry (not yet consumed): spread evenly from this
  // month until it expires (at most a year). Per month the larger of the
  // simulated preservation and the real stock counts — the stock usually *is*
  // this season's preserved surplus, so adding both would count it twice.
  // The annual coverage below stays a pure forecast.
  const pantryKg = Array.from({ length: 12 }, () => 0);
  const pantryCalories = Array.from({ length: 12 }, () => 0);
  const nowMonth = now.getFullYear() * 12 + now.getMonth();
  for (const item of pantryItems) {
    if (item.consumed || !(item.quantityKg > 0)) continue;
    const exp = parseISO(item.expiresDate);
    const expMonth = Number.isNaN(exp.getTime()) ? nowMonth + 11 : exp.getFullYear() * 12 + exp.getMonth();
    const span = Math.max(1, Math.min(12, expMonth - nowMonth + 1));
    const kcalPerKg = (plantMap.get(item.plantId)?.caloriesPer100g ?? 0) * 10;
    for (let i = 0; i < span; i++) {
      const m = (now.getMonth() + i) % 12;
      pantryKg[m] += item.quantityKg / span;
      pantryCalories[m] += (item.quantityKg * kcalPerKg) / span;
    }
  }
  const simulatedStoredCal = storedCalories.slice();
  for (let m = 0; m < 12; m++) {
    if (pantryKg[m] > storedKg[m]) {
      storedKg[m] = pantryKg[m];
      storedCalories[m] = pantryCalories[m];
    }
  }

  // Planned crops: their own series, never in the figures above.
  const locationLat = opts.locationLat ?? null;
  const plannedList = opts.planned ?? plannedPlantingForecasts(gardens, { lastFrostDate, today: now, plantMap, locationLat, gridCellSizeCm });
  const planned = summarizePlanned(plannedList, opts.season ?? seasonOf(now, locationLat));
  const plannedMonthly = plannedKgByMonth(plannedList, now.getFullYear());

  // Build monthly food array
  const monthlyFood: MonthlyFood[] = Array.from({ length: 12 }, (_, month) => {
    const freshCal = monthlyCalories[month];
    const storedCal = storedCalories[month];
    return {
      month,
      freshKg: Math.round(Math.max(0, monthlyKg[month]) * 10) / 10,
      animalKg: Math.round(animalKg[month] * 10) / 10,
      storedKg: Math.round(storedKg[month] * 10) / 10,
      totalKg: Math.round((Math.max(0, monthlyKg[month]) + animalKg[month] + storedKg[month]) * 10) / 10,
      calories: Math.round(freshCal + storedCal),
      typicalCalories: Math.round(freshCal + simulatedStoredCal[month]),
      caloriesNeeded: Math.round(monthlyCalNeed),
      coveragePercent: Math.min(100, Math.round(((freshCal + storedCal) / monthlyCalNeed) * 100)),
      plannedKg: Math.round(plannedMonthly[month] * 10) / 10,
    };
  });

  // Winter gap: only the storage period counts (see STORAGE_MONTHS)
  const lowMonths = monthlyFood.filter((m) => m.coveragePercent < LOW_COVERAGE_PERCENT).map((m) => m.month);
  const gapMonths = lowMonths.filter((m) => STORAGE_MONTHS.includes(m)).sort((a, b) => STORAGE_MONTHS.indexOf(a) - STORAGE_MONTHS.indexOf(b));
  const winterGap: WinterGap | null = gapMonths.length > 0
    ? {
        months: gapMonths,
        storedCaloriesNeeded: gapMonths.reduce((s, m) => s + monthlyFood[m].caloriesNeeded - monthlyFood[m].calories, 0),
        storedKgNeeded: Math.round(gapMonths.reduce((s, m) => s + monthlyFood[m].caloriesNeeded - monthlyFood[m].calories, 0) / 500), // ~500 cal/kg avg
      }
    : null;

  // Annual coverage
  const totalProducedCal = monthlyCalories.reduce((s, c, m) => s + c + simulatedStoredCal[m], 0);
  const totalNeededCal = monthlyFood.reduce((s, m) => s + m.caloriesNeeded, 0);
  const annualCoveragePercent = Math.min(100, Math.round((totalProducedCal / totalNeededCal) * 100));

  // Overall nutrition (annual) - plants + animals
  const animalCalories = animalYields.reduce((s, y) => s + y.calories, 0);
  const animalProtein = animalYields.reduce((s, y) => s + y.proteinG, 0);
  const totalCalories = plantYields.reduce((s, y) => s + y.calories, 0) + animalCalories;
  const totalProtein = plantYields.reduce((s, y) => s + y.proteinG, 0) + animalProtein;
  const totalVitC = plantYields.reduce((s, y) => s + y.vitaminCMg, 0);
  const totalFiber = plantYields.reduce((s, y) => s + y.fiberG, 0);

  const annualNeeds = {
    calories: DAILY_NEEDS.calories * 365 * familySize,
    protein: DAILY_NEEDS.proteinG * 365 * familySize,
    vitaminC: DAILY_NEEDS.vitaminCMg * 365 * familySize,
    fiber: DAILY_NEEDS.fiberG * 365 * familySize,
  };

  const nutrition: NutritionCoverage = {
    calories: {
      produced: totalCalories,
      needed: annualNeeds.calories,
      percent: Math.min(100, Math.round((totalCalories / annualNeeds.calories) * 1000) / 10),
    },
    protein: {
      produced: Math.round(totalProtein),
      needed: annualNeeds.protein,
      percent: Math.min(100, Math.round((totalProtein / annualNeeds.protein) * 1000) / 10),
    },
    vitaminC: {
      produced: totalVitC,
      needed: annualNeeds.vitaminC,
      percent: Math.min(100, Math.round((totalVitC / annualNeeds.vitaminC) * 1000) / 10),
    },
    fiber: {
      produced: Math.round(totalFiber),
      needed: annualNeeds.fiber,
      percent: Math.min(100, Math.round((totalFiber / annualNeeds.fiber) * 1000) / 10),
    },
  };

  const gaps: NutritionGap[] = [];
  for (const [nutrient, data] of Object.entries(nutrition)) {
    if (data.percent < 50) {
      gaps.push({
        nutrient: nutrient as NutritionGap["nutrient"],
        percent: data.percent,
        suggestion: SUGGESTIONS[nutrient] ?? "",
      });
    }
  }
  gaps.sort((a, b) => a.percent - b.percent);

  return {
    plantYields,
    animalYields,
    totalYieldKg,
    nutrition,
    gaps,
    monthlyFood,
    storageRequirements,
    winterGap,
    lowMonths,
    annualCoveragePercent,
    planned,
  };
}

/**
 * Logged harvest per calendar month of `year`, in kg (index 0 = January).
 * The monthly chart shows these for months that are over or running, so past
 * months never contradict the harvest log; the forecast covers the rest.
 */
export function loggedKgByMonth(harvests: { date: string; weightGrams?: number }[], year: number): number[] {
  const out: number[] = Array.from({ length: 12 }, () => 0);
  for (const h of harvests) {
    if (!h.weightGrams || Number(h.date.slice(0, 4)) !== year) continue;
    const m = Number(h.date.slice(5, 7)) - 1;
    if (m >= 0 && m < 12) out[m] += h.weightGrams / 1000;
  }
  return out;
}
