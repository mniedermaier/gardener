/**
 * Season analytics (docs/design/seasonal-planning.md §6.3, roadmap Phase 5):
 * planned against actual per planting, bed, crop and season, plan adherence,
 * bed use per month and a productivity ranking across seasons.
 *
 * Everything here is pure: `today` comes in through the context, harvest
 * entries are never changed (the link from a harvest to its planting is
 * computed, `attributeHarvest`), and the per-season results are cached on the
 * object `gardenAnalytics` returns, so a component memoises that object once
 * per change of the garden, the harvests or the context.
 */
import { addMonths } from "date-fns";
import type { Bed, CellKey, Garden, Planting } from "@/types/garden";
import type { HarvestEntry } from "@/types/harvest";
import type { Plant } from "@/types/plant";
import { cachedOccupancy, isSkippedPlan, plantingSeason, seasonOf, seasonStart, usableCells, type Occupancy, type OccupancyOf } from "@/lib/occupancy";
import { harvestOpenUntil, isHarvested } from "@/lib/season";
import { forecastPlanting, type ForecastCtx } from "@/lib/sufficiency";
import { isPerennial } from "@/lib/season";
import { toDate } from "@/lib/format";
import { bedCellCm } from "@/lib/plantCounts";
import { intercropSet, layeredPlantings } from "@/lib/layers";

export type AnalyticsCtx = ForecastCtx;

// --- day numbers --------------------------------------------------------------------

const DAY_MS = 86_400_000;

/** Calendar day number of a local date: its local year/month/day counted in UTC, so DST never shifts it. */
function dayNo(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** Day number of an ISO day ("2026-05-01", also the date part of a timestamp), like toDate reads it (local). */
function isoDayNo(iso: string | undefined): number | null {
  if (!iso) return null;
  const m = ISO_DAY.exec(iso);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const t = Date.UTC(y, mo - 1, d);
    // "2026-02-31" is no day (toDate rejects it too).
    return new Date(t).getUTCDate() === d && mo >= 1 && mo <= 12 ? Math.round(t / DAY_MS) : null;
  }
  const d = toDate(iso);
  return d ? dayNo(d) : null;
}

/** Season (occupancy.ts seasonOf) of an ISO day without building a Date; null when it is no day. */
function seasonOfIso(iso: string, locationLat: number | null): number | null {
  const m = ISO_DAY.exec(iso);
  if (!m) {
    const d = toDate(iso);
    return d ? seasonOf(d, locationLat) : null;
  }
  if (isoDayNo(iso) === null) return null;
  const year = Number(m[1]);
  // South of the equator a season runs from July to June.
  return typeof locationLat === "number" && locationLat < 0 && Number(m[2]) < 7 ? year - 1 : year;
}

/** Perennials, crops without a harvest window and unknown crops stand until cleared (occupancy.ts). */
function isOpenEnded(plant: Plant | undefined): boolean {
  return !plant || isPerennial(plant) || plant.harvestDaysMax >= 365;
}

// --- attribution ------------------------------------------------------------------------

/** A planting as a candidate for harvests: its bed, crop and the days a harvest may be credited to it. */
export interface AttributionCandidate {
  planting: Planting;
  bedId: string;
  /** First day in the bed (day number). */
  start: number;
  /** Last day a harvest is credited (day number, inclusive); Infinity = open-ended. */
  end: number;
}

export interface AttributionIndex {
  /** Candidates by planting id. */
  byId: Map<string, AttributionCandidate>;
  /** `${bedId}\u0000${plantId}` → growing and cleared candidates (no plans), latest start first (ties: larger id first). */
  byBedPlant: Map<string, AttributionCandidate[]>;
}

const bedPlantKey = (bedId: string, plantId: string) => `${bedId}\u0000${plantId}`;

/**
 * The window in which a harvest is credited to a planting:
 *  - from its first day in the bed (occupancy().start);
 *  - to: for a cleared crop its clearedDate (it left the bed then); for a
 *    planned or growing crop with a harvest window the window's end plus the
 *    late grace of season.ts harvestOpenUntil (never extended to today, so a
 *    crop nobody cleared does not take later years' harvests); open-ended for
 *    perennials and crops without a window.
 * Skipped plans and rows without any date get no window.
 */
export function attributionWindow(occ: Occupancy, planting: Planting): { start: number; end: number } | null {
  if (isSkippedPlan(planting) || !occ.start) return null;
  const start = dayNo(occ.start);
  if (planting.status === "cleared") {
    if (!occ.slackEnd) return null;
    const end = dayNo(occ.slackEnd);
    return end < start ? null : { start, end };
  }
  // A crop with a harvest window takes harvests until harvestOpenUntil, even when it was never
  // cleared: a tomato from 2024 still "growing" must not swallow the 2026 tomatoes. Not before its start.
  if (occ.harvest) return { start, end: Math.max(start, dayNo(harvestOpenUntil(occ.harvest))) };
  // Open-ended (perennials, no window, unknown crop) or a growing row without any window: occupancy's end.
  return { start, end: occ.slackEnd ? Math.max(start, dayNo(occ.slackEnd)) : Infinity };
}

/** Builds the attribution index of a garden's beds, both layers (pass a shared cachedOccupancy() to reuse occupancies). */
export function buildAttributionIndex(beds: Bed[], ctx: AnalyticsCtx, occOf: OccupancyOf = cachedOccupancy()): AttributionIndex {
  const byId = new Map<string, AttributionCandidate>();
  const byBedPlant = new Map<string, AttributionCandidate[]>();
  for (const bed of beds) {
    for (const { planting: p } of layeredPlantings(bed)) {
      const occ = occOf(p, bed, ctx);
      const w = attributionWindow(occ, p);
      if (!w) continue;
      const c: AttributionCandidate = { planting: p, bedId: bed.id, start: w.start, end: w.end };
      byId.set(p.id, c);
      // A plan is not in the ground: only an explicit link reaches it, never the window rule
      // (an overdue lettuce plan must not take the harvests of the lettuce that grows instead).
      if (p.status === "planned") continue;
      const key = bedPlantKey(bed.id, p.plantId);
      const list = byBedPlant.get(key);
      if (list) list.push(c); else byBedPlant.set(key, [c]);
    }
  }
  for (const list of byBedPlant.values()) list.sort((a, b) => b.start - a.start || (a.planting.id < b.planting.id ? 1 : a.planting.id > b.planting.id ? -1 : 0));
  return { byId, byBedPlant };
}

/**
 * The planting a harvest belongs to (design §6.3), or null:
 *  1. an explicit `plantingId` wins when that planting still exists in the
 *     same bed with the same crop (an entry whose crop or bed was edited
 *     afterwards falls back to 2);
 *  2. otherwise the growing or cleared plantings (never plans) of the same
 *     bed and crop whose window (attributionWindow) contains the entry's day;
 *     the latest start wins.
 * Never changes the entry.
 */
export function attributeHarvest(entry: Pick<HarvestEntry, "bedId" | "plantId" | "date" | "plantingId">, index: AttributionIndex): string | null {
  if (entry.plantingId) {
    const c = index.byId.get(entry.plantingId);
    if (c && c.bedId === entry.bedId && c.planting.plantId === entry.plantId) return c.planting.id;
  }
  const d = isoDayNo(entry.date);
  if (d === null || !entry.bedId) return null;
  const list = index.byBedPlant.get(bedPlantKey(entry.bedId, entry.plantId));
  if (!list) return null;
  for (const c of list) {
    if (c.start > d) continue;
    if (d <= c.end) return c.planting.id;
  }
  return null;
}

// --- results -----------------------------------------------------------------------------

/** Planned (forecast) against actual (attributed, weighed harvests) for a group of plantings. */
export interface YieldFigures {
  /** Forecast kg (forecastPlanting) of the group's plantings. */
  plannedKg: number;
  /** Recorded kg of the group's harvests in the season. */
  actualKg: number;
  /** Credited m² of the group's plantings (forecastPlanting areaM2). */
  areaM2: number;
  /** actualKg / areaM2; null without area. */
  actualKgPerM2: number | null;
  /** plannedKg / areaM2; null without area. */
  plannedKgPerM2: number | null;
  /** Harvest entries counted (with or without weight). */
  harvests: number;
}

export interface PlantingStats extends YieldFigures {
  plantingId: string;
  bedId: string;
  plantId: string;
}

export interface CropStats extends YieldFigures {
  plantId: string;
}

export interface BedStats extends YieldFigures {
  bedId: string;
  name: string;
}

/** Days a planting may go in before or after its planned day and still count as on time. */
export const ADHERENCE_TOLERANCE_DAYS = 7;

export interface Adherence {
  /** Plans of the season: plantings with a plannedDate (planted, skipped or still planned). */
  plans: number;
  /** Planted within ±ADHERENCE_TOLERANCE_DAYS of the planned day. */
  onTime: number;
  /** Planted more than the tolerance before the planned day. */
  early: number;
  /** Planted more than the tolerance after the planned day. */
  late: number;
  /** Skipped plans: cleared without plantedDate (lib/occupancy.ts isSkippedPlan). */
  skipped: number;
  /** Still a plan, planned day not yet reached. */
  open: number;
  /** Still a plan, planned day passed. */
  overdue: number;
  /** Mean of plantedDate − plannedDate over planted plans, in days (positive = late); null when none was planted. */
  meanDelayDays: number | null;
  /** Plantings of the season that went in without a plan (no plannedDate). */
  unplanned: number;
}

export interface BedUseMonth {
  year: number;
  /** 0-11. */
  month: number;
  /** Cell-days occupied by at least one planting (cells of the global size). */
  used: number;
  /** Usable cell-days (in-bounds, non-path cells × days of the month, cells of the global size). */
  usable: number;
  /** used / usable; 0 without usable cells. */
  ratio: number;
}

export interface SeasonAnalytics {
  season: number;
  /** The season has not ended yet (it is today's season or later): harvests are still to come. */
  inProgress: boolean;
  totals: YieldFigures;
  /** Recorded kg of the season in a live bed but not linked to any planting (no plan or no matching window). */
  unattributedKg: number;
  /** Harvest entries of the season without a weight (counted, but no kg). */
  withoutWeight: number;
  /** Recorded kg of harvests without a bed or from a bed that no longer exists. */
  otherBedsKg: number;
  /** Per crop, by recorded kg then forecast kg. */
  crops: CropStats[];
  /** Per live bed, in garden order; beds without plantings or harvests in the season are left out. */
  beds: BedStats[];
  plantings: PlantingStats[];
  adherence: Adherence;
  /** 12 months from the season's first day (January, or July south of the equator), all beds together. */
  bedUse: BedUseMonth[];
  /** used / usable over the whole season. */
  bedUseRatio: number;
}

export interface RankingRow {
  plantId: string;
  /** kg/m² per counted season, oldest first; `running` marks today's season (harvests still to come). */
  seasons: Array<{ season: number; kgPerM2: number; running: boolean }>;
  /** Mean kg/m² over the finished counted seasons (all counted ones when none is finished). */
  meanKgPerM2: number;
  /** Best finished season (the running one only when no finished season counts). */
  best: { season: number; kgPerM2: number };
  /** Latest minus the previous finished season, kg/m²; null with fewer than two finished seasons. The running season never takes part. */
  change: number | null;
}

export interface Ranking {
  /** Seasons with at least one counted crop (oldest first). */
  seasons: number[];
  /** A ranking needs at least two seasons; below that `rows` is empty and the UI explains why. */
  enoughSeasons: boolean;
  /** Crops with at least two counted seasons, best mean kg/m² first. */
  rows: RankingRow[];
  /** Crops counted in one season only (not ranked). */
  single: string[];
}

export interface GardenAnalytics {
  /** Seasons with plantings, archives or harvests, newest first. */
  seasons: number[];
  /** Today's season. */
  currentSeason: number;
  /** Analytics of one season, computed on first use and cached. */
  season(season: number): SeasonAnalytics;
  /** Productivity ranking across seasons, computed on first use and cached. */
  ranking(): Ranking;
  /** The planting each harvest is attributed to (harvest id → planting id or null). */
  attribution: Map<string, string | null>;
}

// --- helpers --------------------------------------------------------------------------

const emptyFigures = (): YieldFigures => ({ plannedKg: 0, actualKg: 0, areaM2: 0, actualKgPerM2: null, plannedKgPerM2: null, harvests: 0 });

function finish<T extends YieldFigures>(f: T): T {
  f.actualKgPerM2 = f.areaM2 > 0 ? f.actualKg / f.areaM2 : null;
  f.plannedKgPerM2 = f.areaM2 > 0 ? f.plannedKg / f.areaM2 : null;
  return f;
}

/** Months [start, end) of a season as day numbers. */
function seasonMonths(season: number, locationLat: number | null): Array<{ year: number; month: number; from: number; to: number }> {
  const first = seasonStart(season, locationLat);
  return Array.from({ length: 12 }, (_, i) => {
    const m = addMonths(first, i);
    return { year: m.getFullYear(), month: m.getMonth(), from: dayNo(m), to: dayNo(addMonths(m, 1)) };
  });
}

/**
 * Bed use per month (design §6.3): cell-days occupied by any planting of
 * either layer (a cell held by two plantings on one day counts once, so an
 * intercrop on a main crop's cells adds nothing) ÷ usable cell-days.
 * Cell-days are counted in cells of the global size, so a bed with its own
 * cell size (lib/plantCounts.ts bedCellCm) weighs by its area.
 * Paths and keys outside the bed's current size are excluded; the current
 * paths stand for the whole history. Plantings occupy [start, end) as in
 * occupancy(): growing crops to their expected end (at least today), plans by
 * their dates but never before today, open-ended ones (perennials) to the end
 * of the range.
 */
export function bedUseByMonth(beds: Bed[], season: number, ctx: AnalyticsCtx, occOf: OccupancyOf = cachedOccupancy()): BedUseMonth[] {
  const months = seasonMonths(season, ctx.locationLat);
  const lo = months[0].from;
  const hi = months[11].to;
  const used = months.map(() => 0);
  const usable = months.map(() => 0);
  const todayNo = dayNo(ctx.today);
  for (const bed of beds) {
    const { count, has: isUsable } = usableCells(bed);
    if (count === 0) continue;
    // Cell-days weighted by cell area, in cells of the global size: exactly 1 for
    // classic beds, so beds of different cell sizes add up by area (plant-counts §5).
    const cm = bedCellCm(bed, ctx.gridCellSizeCm);
    const weight = cm === ctx.gridCellSizeCm ? 1 : (cm / ctx.gridCellSizeCm) ** 2;
    months.forEach((m, i) => { usable[i] += count * (m.to - m.from) * weight; });
    // Per key: the intervals (clipped to the season) of the plantings that hold it.
    const byKey = new Map<CellKey, Array<[number, number]>>();
    for (const { planting: p } of layeredPlantings(bed)) {
      if (isSkippedPlan(p)) continue;
      const occ = occOf(p, bed, ctx);
      if (!occ.start) continue;
      if (p.status === "cleared" && !occ.end) continue;
      // A plan occupies nothing before today: an overdue plan is not in the ground.
      const from = Math.max(lo, dayNo(occ.start), p.status === "planned" ? todayNo : -Infinity);
      const to = Math.min(hi, occ.end ? dayNo(occ.end) : hi);
      if (to <= from) continue;
      for (const key of new Set(p.cells)) {
        if (!isUsable(key)) continue;
        const list = byKey.get(key);
        if (list) list.push([from, to]); else byKey.set(key, [[from, to]]);
      }
    }
    for (const list of byKey.values()) {
      list.sort((a, b) => a[0] - b[0]);
      // Merge overlapping intervals, then spread each over the months.
      let [cs, ce] = list[0];
      const flush = (s: number, e: number) => {
        months.forEach((m, i) => {
          const d = Math.min(e, m.to) - Math.max(s, m.from);
          if (d > 0) used[i] += d * weight;
        });
      };
      for (let i = 1; i < list.length; i++) {
        const [s, e] = list[i];
        if (s <= ce) ce = Math.max(ce, e);
        else { flush(cs, ce); cs = s; ce = e; }
      }
      flush(cs, ce);
    }
  }
  return months.map((m, i) => ({ year: m.year, month: m.month, used: used[i], usable: usable[i], ratio: usable[i] > 0 ? used[i] / usable[i] : 0 }));
}

/** Plan adherence of a set of plantings (design §6.3; skipped = cleared without plantedDate but with plannedDate). */
export function planAdherence(plantings: Planting[], today: Date): Adherence {
  const todayNo = dayNo(today);
  const out: Adherence = { plans: 0, onTime: 0, early: 0, late: 0, skipped: 0, open: 0, overdue: 0, meanDelayDays: null, unplanned: 0 };
  let delaySum = 0;
  let planted = 0;
  for (const p of plantings) {
    const plannedNo = isoDayNo(p.plannedDate);
    if (plannedNo === null) {
      if (p.status !== "planned") out.unplanned++;
      continue;
    }
    out.plans++;
    if (isSkippedPlan(p)) { out.skipped++; continue; }
    if (p.status === "planned") {
      if (plannedNo < todayNo) out.overdue++; else out.open++;
      continue;
    }
    const plantedNo = isoDayNo(p.plantedDate);
    if (plantedNo === null) {
      // A growing crop from a plan whose planting day is unknown: counts as planted on the planned day.
      out.onTime++;
      planted++;
      continue;
    }
    const delay = plantedNo - plannedNo;
    delaySum += delay;
    planted++;
    if (delay < -ADHERENCE_TOLERANCE_DAYS) out.early++;
    else if (delay > ADHERENCE_TOLERANCE_DAYS) out.late++;
    else out.onTime++;
  }
  out.meanDelayDays = planted > 0 ? delaySum / planted : null;
  return out;
}

/** At most this many seasons for one open-ended planting (a perennial planted decades ago). */
const MAX_OPEN_SEASONS = 30;

/**
 * Seasons a planting counts in: its own season (plantingSeason); a perennial or
 * other open-ended crop counts in every season it stands, from its first to the
 * season it was cleared (or today's season, never a future one beyond its start).
 */
function seasonsOf(p: Planting, occ: Occupancy, plant: Plant | undefined, ctx: AnalyticsCtx, current: number): number[] {
  const first = plantingSeason(p, ctx);
  if (first === null) return [];
  // A plan stands nowhere yet: its own season only.
  if (!isOpenEnded(plant) || !plant || p.status === "planned") return [first];
  const last = p.status === "cleared" && occ.end ? seasonOf(occ.end, ctx.locationLat) : Math.max(first, current);
  const out: number[] = [];
  for (let s = Math.max(first, last - MAX_OPEN_SEASONS + 1); s <= last; s++) out.push(s);
  return out;
}

/**
 * Recorded kg per m² per crop and season → ranking (needs two seasons).
 * A season counts only when the garden has at least one weighed harvest in it
 * (a season nobody weighed anything in says nothing about yields). In such a
 * season a crop with area counts even at 0 kg/m² (it failed), except in the
 * running season, where a crop counts once it has a recorded harvest.
 */
export function rankCrops(seasons: Array<Pick<SeasonAnalytics, "season" | "crops" | "totals">>, currentSeason: number): Ranking {
  const perCrop = new Map<string, RankingRow["seasons"]>();
  const counted = new Set<number>();
  for (const s of [...seasons].sort((a, b) => a.season - b.season)) {
    if (s.season > currentSeason || !(s.totals.actualKg > 0)) continue;
    const running = s.season === currentSeason;
    for (const c of s.crops) {
      if (c.areaM2 <= 0 || c.actualKgPerM2 === null) continue;
      if (running && c.actualKg <= 0) continue;
      const list = perCrop.get(c.plantId) ?? [];
      list.push({ season: s.season, kgPerM2: c.actualKgPerM2, running });
      perCrop.set(c.plantId, list);
      counted.add(s.season);
    }
  }
  const enoughSeasons = counted.size >= 2;
  const rows: RankingRow[] = [];
  const single: string[] = [];
  for (const [plantId, list] of perCrop) {
    if (list.length < 2) { single.push(plantId); continue; }
    const finished = list.filter((x) => !x.running);
    // Finished seasons only when there are any: a running season's partial value would pull the mean down.
    const pool = finished.length > 0 ? finished : list;
    const mean = pool.reduce((a, x) => a + x.kgPerM2, 0) / pool.length;
    const top = pool.reduce((a, x) => (x.kgPerM2 > a.kgPerM2 ? x : a));
    const change = finished.length >= 2 ? finished[finished.length - 1].kgPerM2 - finished[finished.length - 2].kgPerM2 : null;
    rows.push({ plantId, seasons: list, meanKgPerM2: mean, best: { season: top.season, kgPerM2: top.kgPerM2 }, change });
  }
  rows.sort((a, b) => b.meanKgPerM2 - a.meanKgPerM2 || a.plantId.localeCompare(b.plantId));
  single.sort();
  return { seasons: [...counted].sort((a, b) => a - b), enoughSeasons, rows: enoughSeasons ? rows : [], single };
}

// --- the garden ---------------------------------------------------------------------------

/**
 * The bed with only the plantings that can share time with `p` (a generous
 * superset of what forecastPlanting's month views pick: everything that is not
 * over a day before p starts, nor starts two days after its window). The
 * forecast only looks at plantings that overlap the planting's window, so the
 * result is the same; in a bed with ten years of history it saves scanning the
 * whole history twice per planting. Pinned by a test against the full bed.
 */
export function timeNeighbours(bed: Bed, p: Planting, ctx: AnalyticsCtx, occOf: OccupancyOf): Bed {
  const occ = occOf(p, bed, ctx);
  if (!occ.start) return bed;
  const lo = occ.start.getTime() - DAY_MS;
  const hi = (occ.end ? Math.max(occ.end.getTime(), occ.start.getTime()) : occ.start.getTime() + 366 * DAY_MS) + 2 * DAY_MS;
  const plantings = bed.plantings.filter((q) => {
    if (q === p) return true;
    const o = occOf(q, bed, ctx);
    return !(o.end && o.end.getTime() <= lo) && !(o.start && o.start.getTime() >= hi);
  });
  return plantings.length === bed.plantings.length ? bed : { ...bed, plantings };
}

interface HarvestFact {
  entry: HarvestEntry;
  plantingId: string | null;
  season: number;
  kg: number;
}

/**
 * Analytics of one garden. `harvests` may hold every entry of the app: only
 * those of the garden (its id, or one of its beds) are used. `seasonList` are
 * extra seasons to list (e.g. from gardenSeasonsList, which also knows
 * archives of older versions); seasons with plantings or harvests are found here.
 */
export function gardenAnalytics(garden: Garden, harvests: HarvestEntry[], ctx: AnalyticsCtx, seasonList: number[] = []): GardenAnalytics {
  const current = seasonOf(ctx.today, ctx.locationLat);
  const occOf = cachedOccupancy();
  const index = buildAttributionIndex(garden.beds, ctx, occOf);
  const bedIds = new Set(garden.beds.map((b) => b.id));

  const plantingById = new Map<string, { planting: Planting; bed: Bed }>();
  /** season → plantings counted in it. */
  const bySeason = new Map<number, Array<{ planting: Planting; bed: Bed }>>();
  for (const bed of garden.beds) {
    for (const { planting: p } of layeredPlantings(bed)) {
      plantingById.set(p.id, { planting: p, bed });
      const occ = occOf(p, bed, ctx);
      for (const s of seasonsOf(p, occ, ctx.plantMap.get(p.plantId), ctx, current)) {
        const list = bySeason.get(s);
        if (list) list.push({ planting: p, bed }); else bySeason.set(s, [{ planting: p, bed }]);
      }
    }
  }

  // Harvests: attributed once, each to one season.
  const attribution = new Map<string, string | null>();
  const facts = new Map<number, HarvestFact[]>();
  for (const h of harvests) {
    if (h.gardenId !== garden.id && !bedIds.has(h.bedId)) continue;
    const harvestSeason = seasonOfIso(h.date, ctx.locationLat);
    if (harvestSeason === null) continue;
    const plantingId = attributeHarvest(h, index);
    attribution.set(h.id, plantingId);
    const owner = plantingId ? plantingById.get(plantingId) : undefined;
    // Attributed: the planting's season (a late kale harvest in January still belongs to last year's
    // crop); open-ended crops (perennials) and unattributed entries: the season of the harvest day.
    const ownSeason = owner && !isOpenEnded(ctx.plantMap.get(owner.planting.plantId)) ? plantingSeason(owner.planting, ctx) : null;
    const season = ownSeason ?? harvestSeason;
    const fact: HarvestFact = { entry: h, plantingId, season, kg: Math.max(0, Number(h.weightGrams) || 0) / 1000 };
    const list = facts.get(season);
    if (list) list.push(fact); else facts.set(season, [fact]);
  }

  const forecastCache = new Map<Planting, { kg: number; areaM2: number }>();
  const forecastOf = (p: Planting, bed: Bed) => {
    let f = forecastCache.get(p);
    if (!f) {
      // An intercrop's forecast reads no other planting, so it needs no time neighbours.
      const fc = intercropSet(bed).has(p)
        ? forecastPlanting(p, bed, ctx, occOf, "intercrop")
        : forecastPlanting(p, timeNeighbours(bed, p, ctx, occOf), ctx, occOf, "main");
      f = fc ? { kg: fc.kg, areaM2: fc.areaM2 } : { kg: 0, areaM2: 0 };
      forecastCache.set(p, f);
    }
    return f;
  };

  type Figures = Pick<SeasonAnalytics, "season" | "totals" | "unattributedKg" | "withoutWeight" | "otherBedsKg" | "crops" | "beds" | "plantings">;
  const figuresCache = new Map<number, Figures>();
  const liveBeds = new Map(garden.beds.map((b) => [b.id, b]));
  const order = new Map(garden.beds.map((b, i) => [b.id, i]));
  /** Planned vs actual of a season (what the ranking needs; no bed use, no adherence). */
  const figures = (season: number): Figures => {
    const cached = figuresCache.get(season);
    if (cached) return cached;
    const rows = (bySeason.get(season) ?? []).filter((r) => !isSkippedPlan(r.planting));
    const totals = emptyFigures();
    const plantingStats = new Map<string, PlantingStats>();
    const crops = new Map<string, CropStats>();
    const beds = new Map<string, BedStats>();
    const crop = (plantId: string) => {
      let c = crops.get(plantId);
      if (!c) { c = { plantId, ...emptyFigures() }; crops.set(plantId, c); }
      return c;
    };
    const bedRow = (bed: Bed) => {
      let b = beds.get(bed.id);
      if (!b) { b = { bedId: bed.id, name: bed.name, ...emptyFigures() }; beds.set(bed.id, b); }
      return b;
    };
    for (const { planting: p, bed } of rows) {
      const f = forecastOf(p, bed);
      const ps: PlantingStats = { plantingId: p.id, bedId: bed.id, plantId: p.plantId, ...emptyFigures(), plannedKg: f.kg, areaM2: f.areaM2 };
      plantingStats.set(p.id, ps);
      // Every crop's area counts for the garden and the bed, bedding flowers too: whole-garden productivity is intended.
      for (const g of [totals, crop(p.plantId), bedRow(bed)]) {
        g.plannedKg += f.kg;
        g.areaM2 += f.areaM2;
      }
    }
    let unattributedKg = 0;
    let withoutWeight = 0;
    let otherBedsKg = 0;
    for (const fact of facts.get(season) ?? []) {
      const { entry, kg } = fact;
      if (kg <= 0) withoutWeight++;
      const targets: YieldFigures[] = [totals, crop(entry.plantId)];
      const bed = liveBeds.get(entry.bedId);
      const ps = fact.plantingId ? plantingStats.get(fact.plantingId) : undefined;
      if (ps) targets.push(ps);
      if (!bed) otherBedsKg += kg;
      else {
        targets.push(bedRow(bed));
        // Without a live bed there is no planting to match: that is otherBedsKg, not "unattributed".
        if (!ps) unattributedKg += kg;
      }
      for (const g of targets) {
        g.actualKg += kg;
        g.harvests++;
      }
    }
    const out: Figures = {
      season,
      totals: finish(totals),
      unattributedKg,
      withoutWeight,
      otherBedsKg,
      // A bedding flower is never harvested (lib/season isHarvested): no planned-vs-harvested row unless something was logged.
      crops: [...crops.values()].filter((c) => c.harvests > 0 || isHarvested(ctx.plantMap.get(c.plantId) ?? { id: c.plantId })).map(finish).sort((a, b) => b.actualKg - a.actualKg || b.plannedKg - a.plannedKg || a.plantId.localeCompare(b.plantId)),
      beds: [...beds.values()].map(finish).sort((a, b) => (order.get(a.bedId) ?? 0) - (order.get(b.bedId) ?? 0)),
      plantings: [...plantingStats.values()].map(finish),
    };
    figuresCache.set(season, out);
    return out;
  };

  const seasonCache = new Map<number, SeasonAnalytics>();
  const computeSeason = (season: number): SeasonAnalytics => {
    const bedUse = bedUseByMonth(garden.beds, season, ctx, occOf);
    const usedSum = bedUse.reduce((a, m) => a + m.used, 0);
    const usableSum = bedUse.reduce((a, m) => a + m.usable, 0);
    return {
      ...figures(season),
      inProgress: season >= current,
      adherence: planAdherence((bySeason.get(season) ?? []).filter((r) => plantingSeason(r.planting, ctx) === season).map((r) => r.planting), ctx.today),
      bedUse,
      bedUseRatio: usableSum > 0 ? usedSum / usableSum : 0,
    };
  };

  const seasons = [...new Set([...bySeason.keys(), ...facts.keys(), ...seasonList])].sort((a, b) => b - a);
  let ranking: Ranking | null = null;
  const season = (s: number) => {
    let r = seasonCache.get(s);
    if (!r) { r = computeSeason(s); seasonCache.set(s, r); }
    return r;
  };
  return {
    seasons,
    currentSeason: current,
    attribution,
    season,
    ranking: () => (ranking ??= rankCrops(seasons.filter((s) => s <= current).map(figures), current)),
  };
}
