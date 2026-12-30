/**
 * The time view of a bed's plantings: when a planting occupies its cells,
 * what stands in a bed during a month, and the advice rules for plans
 * (overlap, season fit, crop rotation).
 * Design: docs/design/seasonal-planning.md §2.2 and §3.
 *
 * Everything here is pure: `today` comes in through the context (useToday()
 * in components), never from `new Date()`. Planting dates are ISO days and
 * are read as local midnight, like every other date in the app.
 */
import { addDays, addMonths, addWeeks, differenceInCalendarDays, endOfMonth, format, startOfDay, startOfMonth } from "date-fns";
import type { Plant } from "@/types/plant";
import type { Bed, CellKey, CellPlanting, Planting, PlantingStatus } from "@/types/garden";
import { getFrostProtectionWeeks } from "@/types/garden";
import { familyOf, rotationBreakYears, rotationGroups, type PlantFamily } from "@/data/plantFamilies";
import {
  estimateFirstFrost,
  getPhaseWindows,
  harvestOpenUntil,
  harvestTiming,
  isFrostSensitive,
  isHarvested,
  isPerennial,
  MIN_FROST_WINDOW_DAYS,
  plantedHarvestWindow,
  seasonFrost,
} from "@/lib/season";
import { autumnPhaseWindows } from "@/lib/advisor";
import { toDate } from "@/lib/format";
import { hashCells, parseKey } from "@/lib/plantings";
import { findPlanting, intercropSet, layeredPlantings, type Layer } from "@/lib/layers";
import type { ValidationSeverity } from "@/lib/placementValidation";

export interface OccupancyCtx {
  lastFrostDate: string;
  /** From useToday() in components, never new Date() in render. */
  today: Date;
  plantMap: Map<string, Plant>;
  locationLat: number | null;
  /** For undated rows without `season` (§2.2 table). */
  gardenCreatedAt: string;
}

export interface HarvestRange {
  start: Date;
  end: Date;
  frostCut: boolean;
}

export interface Occupancy {
  /** First day in the bed; null only when no date can be found at all. */
  start: Date | null;
  /** Day the cells are free again (a handover on this day is fine); null = until cleared. */
  end: Date | null;
  /** End of the late-harvest grace; null = until cleared. */
  slackEnd: Date | null;
  harvest: HarvestRange | null;
}

// --- seasons -------------------------------------------------------------------

function south(locationLat: number | null): boolean {
  return typeof locationLat === "number" && locationLat < 0;
}

/**
 * Season of a day: its year north of the equator; south of it the season runs
 * from July to June, so it is the year of the day six months earlier (the same
 * six-month shift as location.ts estimateLastFrost).
 */
export function seasonOf(date: Date, locationLat: number | null): number {
  return south(locationLat) ? addMonths(date, -6).getFullYear() : date.getFullYear();
}

/** First day of a season: 1 Jan, or 1 Jul south of the equator. The inverse of seasonOf. */
export function seasonStart(season: number | string, locationLat: number | null): Date {
  const year = Number(season);
  return south(locationLat) ? new Date(year, 6, 1) : new Date(year, 0, 1);
}

// --- small helpers ------------------------------------------------------------------

function day(iso: string | undefined): Date | null {
  if (!iso) return null;
  const d = toDate(iso);
  return d ? startOfDay(d) : null;
}

function isoDay(d: Date): string {
  return format(d, "yyyy-MM-dd");
}

function maxDate(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b;
}

const time = (d: Date | null, ifNull: number) => (d ? d.getTime() : ifNull);

/** A plan that never went into the ground: cleared, planned for a day, never planted. */
export function isSkippedPlan(p: Planting): boolean {
  return p.status === "cleared" && !p.plantedDate && !!p.plannedDate;
}

/** Perennials and crops without a harvest window stand until cleared. */
function isOpenEnded(plant: Plant): boolean {
  return isPerennial(plant) || !harvestTiming(plant);
}

/** Start of an undated row: its stored season, else the garden's creation day. */
function undatedStart(p: Planting, ctx: OccupancyCtx): Date | null {
  if (p.season && /^\d{4}$/.test(p.season)) return seasonStart(p.season, ctx.locationLat);
  const created = new Date(ctx.gardenCreatedAt);
  return Number.isNaN(created.getTime()) ? null : startOfDay(created);
}

/** The day whose year picks the frost for a planting on `date` (seasonStart of its season). */
function frostDayFor(date: Date, ctx: OccupancyCtx): Date {
  return seasonStart(seasonOf(date, ctx.locationLat), ctx.locationLat);
}

/** The harvest window of a planting on `date`: plantedHarvestWindow with the frost of its season. */
function datedHarvest(plant: Plant, iso: string, date: Date, bed: Bed, ctx: OccupancyCtx): HarvestRange | null {
  return plantedHarvestWindow(plant, [iso], {
    lastFrostDate: ctx.lastFrostDate,
    now: ctx.today,
    protectionWeeks: getFrostProtectionWeeks(bed),
    frostDay: frostDayFor(date, ctx),
  });
}

/**
 * The harvest of the current season for a crop without a date: the same
 * fallback as BedCropList (spring window, or the autumn one once spring has
 * ended), with the frost of today's season.
 */
function fallbackHarvest(plant: Plant, bed: Bed, ctx: OccupancyCtx, today: Date): HarvestRange | null {
  const frost = seasonFrost(ctx.lastFrostDate, frostDayFor(today, ctx));
  const frostProtectionWeeks = getFrostProtectionWeeks(bed);
  const spring = getPhaseWindows(plant, frost, { frostProtectionWeeks }).find((w) => w.phase === "harvest") ?? null;
  const autumn = autumnPhaseWindows(plant.id, frost.getFullYear(), frostProtectionWeeks, bed.environmentType, plant).find((w) => w.phase === "harvest") ?? null;
  if (autumn && (!spring || spring.end < today)) return { start: autumn.start, end: autumn.end, frostCut: false };
  return spring ? { start: spring.start, end: spring.end, frostCut: !!spring.frostCut } : null;
}

// --- occupancy ------------------------------------------------------------------------

/**
 * When a planting occupies its cells (§2.2 table):
 *  - cleared: from its date (planted, else planned, else its season) to clearedDate;
 *  - planned: plannedDate to the expected harvest end, grace to harvestOpenUntil;
 *  - growing: from plantedDate (undated: season start, else the garden's creation
 *    day) to max(expected end, today): a crop in the ground never ends in the past;
 *  - perennials and crops without a harvest window (or unknown crops) that are
 *    not cleared: open-ended (end and slackEnd null).
 */
export function occupancy(p: Planting, bed: Bed, ctx: OccupancyCtx): Occupancy {
  const today = startOfDay(ctx.today);
  const plant = ctx.plantMap.get(p.plantId);
  const iso = p.plantedDate ?? p.plannedDate;
  const dated = day(iso);
  const start = dated ?? undatedStart(p, ctx);

  if (p.status === "cleared") {
    const end = day(p.clearedDate);
    const harvest = plant && dated && iso && !isOpenEnded(plant) ? datedHarvest(plant, iso, dated, bed, ctx) : null;
    return { start, end, slackEnd: end, harvest };
  }
  // A crop the catalog no longer knows (deleted custom plant) is open-ended too.
  if (!plant || isOpenEnded(plant)) return { start, end: null, slackEnd: null, harvest: null };

  const harvest = dated && iso ? datedHarvest(plant, iso, dated, bed, ctx) : fallbackHarvest(plant, bed, ctx, today);
  if (p.status === "planned") {
    if (!harvest) return { start, end: start, slackEnd: start, harvest: null };
    return { start, end: harvest.end, slackEnd: harvestOpenUntil(harvest), harvest };
  }
  // Growing: at least through today.
  if (!harvest) {
    const end = start ? maxDate(start, today) : today;
    return { start, end, slackEnd: end, harvest: null };
  }
  return { start, end: maxDate(harvest.end, today), slackEnd: maxDate(harvestOpenUntil(harvest), today), harvest };
}

/**
 * How the month views get a planting's occupancy: `occupancy` itself, or a
 * cache of it (lib/analytics.ts) when many views of one garden are taken.
 */
export type OccupancyOf = (p: Planting, bed: Bed, ctx: OccupancyCtx) => Occupancy;

/**
 * An OccupancyOf that computes each planting's occupancy once. The cache key is
 * the planting object alone, which is sound because:
 *  - one cache serves one context (`ctx`, including today): make a new cache
 *    when the context changes;
 *  - of the bed, occupancy() reads only its frost protection (environment and
 *    greenhouse / cold frame config), so a view of the same bed with fewer
 *    plantings (lib/analytics.ts timeNeighbours) gives the same result;
 *  - planting objects are immutable (store updates replace them), and one
 *    object lives in one bed.
 */
export function cachedOccupancy(cache: Map<Planting, Occupancy> = new Map()): OccupancyOf {
  return (p, bed, ctx) => {
    let occ = cache.get(p);
    if (!occ) {
      occ = occupancy(p, bed, ctx);
      cache.set(p, occ);
    }
    return occ;
  };
}

// --- month views -------------------------------------------------------------------------

/** A cell key as stored: "x-y" with non-negative integers. */
const CELL_KEY = /^\d+-\d+$/;

/**
 * The usable cells of a bed as it is now: in bounds (width/height floored) and
 * not a path. `count` is their number (paths outside the bed are not
 * subtracted); `has` tells whether a key is one of them. History may hold keys
 * outside today's bed or on today's paths: they never count. The one rule for
 * the month views, the forecast and the season analytics.
 */
export function usableCells(bed: Pick<Bed, "width" | "height" | "paths">): { count: number; has: (key: CellKey) => boolean } {
  const width = Math.max(0, Math.floor(Number(bed.width) || 0));
  const height = Math.max(0, Math.floor(Number(bed.height) || 0));
  // Keys are "x-y" with non-negative integers (CellKey); anything else ("", "-1-0", "1.5-0") is no cell.
  const inBounds = (key: string) => {
    if (!CELL_KEY.test(key)) return false;
    const [x, y] = parseKey(key);
    return x < width && y < height;
  };
  const paths = new Set((bed.paths ?? []).filter(inBounds));
  return {
    count: width * height - paths.size,
    has: (key) => !paths.has(key) && inBounds(key),
  };
}

export interface PlantingAt {
  key: CellKey;
  planting: Planting;
  /** Share of [from, to] the planting occupies the cell in calendar days, 0 < share ≤ 1. */
  share: number;
  /** occupancy(planting).start, so callers need not compute it again. */
  start: Date | null;
}

/**
 * What occupies each cell of the bed between `from` and `to` (whole days,
 * both included): one entry per planting and in-bounds, non-path key, with
 * the share of the range in calendar days (a daylight-saving change does not
 * tilt it). Skipped plans never occupy anything. `only` limits the entries to
 * these keys (a forecast reads its own keys only, design plant-counts §10).
 */
export function plantingsAt(bed: Bed, from: Date, to: Date, ctx: OccupancyCtx, occOf: OccupancyOf = occupancy, only?: ReadonlySet<CellKey>): PlantingAt[] {
  const lo = startOfDay(from);
  const hi = addDays(startOfDay(to), 1);
  const span = differenceInCalendarDays(hi, lo);
  if (span <= 0) return [];
  const usable = usableCells(bed).has;
  const out: PlantingAt[] = [];
  for (const p of bed.plantings) {
    if (isSkippedPlan(p)) continue;
    const occ = occOf(p, bed, ctx);
    // Cheap reject before the calendar-day count: entirely before or after the range.
    if ((occ.end && occ.end <= lo) || (occ.start && occ.start >= hi)) continue;
    const begin = occ.start && occ.start > lo ? occ.start : lo;
    const end = occ.end && occ.end < hi ? occ.end : hi;
    const days = differenceInCalendarDays(end, begin);
    if (days <= 0) continue;
    const share = Math.min(1, days / span);
    for (const key of p.cells) if ((!only || only.has(key)) && usable(key)) out.push({ key, planting: p, share, start: occ.start });
  }
  return out;
}

export type CellStatus = PlantingStatus | "overdue";

/**
 * The bed as it stands between `from` and `to`: an ordinary Bed whose `cells`
 * hold, per key, the planting with the largest share of the range (growing,
 * planned or cleared), so validatePlacement, bedPlantAreas, BedGrid … work on
 * any month unchanged. A planned row carries its plannedDate as plantedDate
 * (the day it goes into the bed). `status` marks plans whose day has passed
 * as "overdue"; `extra` lists the other plantings of a key in the range
 * (handovers), in start order.
 *
 * The view bed is for display and checks only: never write it back to the
 * store (its `cells` are not the derived current view, and slice actions
 * would hand them over as an edit).
 */
export function bedAt(bed: Bed, from: Date, to: Date, ctx: OccupancyCtx, occOf: OccupancyOf = occupancy): { bed: Bed; status: Map<CellKey, CellStatus>; extra: Map<CellKey, Planting[]> } {
  const today = startOfDay(ctx.today);
  const entries = plantingsAt(bed, from, to, ctx, occOf);
  const byKey = new Map<CellKey, PlantingAt[]>();
  for (const e of entries) {
    const list = byKey.get(e.key);
    if (list) list.push(e); else byKey.set(e.key, [e]);
  }
  const winner = new Map<CellKey, Planting>();
  const extra = new Map<CellKey, Planting[]>();
  for (const [key, list] of byKey) {
    // Largest share; ties go to the later start (the crop that takes over), then the larger id.
    const best = list.reduce((a, b) => {
      if (b.share !== a.share) return b.share > a.share ? b : a;
      const sa = time(a.start, -Infinity);
      const sb = time(b.start, -Infinity);
      if (sa !== sb) return sb > sa ? b : a;
      return b.planting.id > a.planting.id ? b : a;
    });
    winner.set(key, best.planting);
    const others = list
      .filter((e) => e !== best)
      .sort((a, b) => time(a.start, -Infinity) - time(b.start, -Infinity) || a.planting.id.localeCompare(b.planting.id))
      .map((e) => e.planting);
    if (others.length > 0) extra.set(key, others);
  }

  // Rows in planting order and each planting's key order, like deriveCells.
  const cells: CellPlanting[] = [];
  const status = new Map<CellKey, CellStatus>();
  for (const p of bed.plantings) {
    let cellStatus: CellStatus | null = null;
    for (const key of p.cells) {
      if (winner.get(key) !== p || status.has(key)) continue;
      const [cellX, cellY] = parseKey(key);
      const row: CellPlanting = { cellX, cellY, plantId: p.plantId };
      if (p.variety !== undefined) row.variety = p.variety;
      const date = p.plantedDate ?? p.plannedDate;
      if (date !== undefined) row.plantedDate = date;
      if (p.notes !== undefined) row.notes = p.notes;
      row.plantingId = p.id;
      cells.push(row);
      if (cellStatus === null) {
        const planned = day(p.plannedDate);
        cellStatus = p.status === "planned" && planned && planned < today ? "overdue" : p.status;
      }
      status.set(key, cellStatus);
    }
  }
  return { bed: { ...bed, cells, cellsSig: hashCells(cells) }, status, extra };
}

// --- issues -----------------------------------------------------------------------------------

export type PlantingIssueType =
  | "overlap"
  | "tight"
  | "occupied"
  | "clearOverdue"
  | "tooLate"
  | "tooEarly"
  | "shortWindow"
  | "rotationSameFamily"
  | "rotationBreak"
  | "rotationOrder"
  | "sameSeasonFamily"
  | "intercropSameCrop"
  | "intercropAntagonist";

/**
 * One piece of advice, shaped like PlacementIssue: show it with
 * `t(messageKey, params)` after resolving the params below.
 *
 * `messageParams` (every key optional, depending on the rule):
 *  - `plant`: plant id of the checked planting; `other`: plant id of the other
 *    planting of a pairwise rule (rotation, overlap, the intercrop rules);
 *    `occupant`: plant id of the open-ended crop that holds the cells (occupied). All three are plant IDS: resolve them to
 *    names (usePlantName / getPlantName) before passing them to t().
 *  - `count`: drives the plural form (`_one`/`_other` …): overlap days
 *    (overlap), harvest days left (shortWindow), seasons ago (rotationBreak).
 *  - `date`: an ISO day ("2026-07-11"); format it with useFormat().formatDate.
 *  - `cells`: number of the checked planting's cells the pairwise rule
 *    concerns (not in the message text; for a second, pluralised line).
 *  - `years`: the family's rotation break in years (rotationBreak).
 *  - `family`: the PlantFamily id (rotation rules), for a family label.
 *  - `level`: "cell" | "bed" (rotationSameFamily): whether the predecessor
 *    shared a cell or only stood in the same bed; the "bed" case uses the
 *    message key `validation.rotationSameFamily_bed`.
 */
export interface PlantingIssue {
  severity: ValidationSeverity;
  type: PlantingIssueType;
  messageKey: string;
  messageParams?: Record<string, string | number>;
  /** The other planting of a pairwise rule (overlap, tight, occupied, rotation, intercrop rules). */
  otherId?: string;
  /** Keys of the checked planting the issue concerns (pairwise rules). */
  cells?: CellKey[];
}

/** The crop-rotation rules of §3.2 (the rest are occupancy and season fit). */
export const ROTATION_ISSUE_TYPES: ReadonlySet<PlantingIssueType> = new Set<PlantingIssueType>(["rotationSameFamily", "rotationBreak", "rotationOrder", "sameSeasonFamily"]);

/** Rotation group of a family: index into rotationGroups (0 heavy … 3 soil improvers), -1 for none. */
export function groupIndex(family: PlantFamily): number {
  return rotationGroups.findIndex((g) => g.families.includes(family));
}

/** Season of a planting: from its start day, else its stored season, else the garden's creation day. */
export function plantingSeason(p: Planting, ctx: OccupancyCtx): number | null {
  const dated = day(p.plantedDate ?? p.plannedDate);
  if (dated) return seasonOf(dated, ctx.locationLat);
  if (p.season && /^\d{4}$/.test(p.season)) return Number(p.season);
  const created = new Date(ctx.gardenCreatedAt);
  return Number.isNaN(created.getTime()) ? null : seasonOf(created, ctx.locationLat);
}

interface Meta {
  plant: Plant | undefined;
  family: PlantFamily;
  season: number | null;
  perennial: boolean;
}

/**
 * Per-bed caches for the issue rules: occupancy is computed lazily, only for
 * plantings that share a key with the one checked (or to order a same-season
 * rotation pair); rotation needs season and family only. Indexes by key and
 * by season are built once and shared by every planting checked with it.
 * Both layers are rows (design intercropping §7): every layer counts for
 * rotation, and the same-key rules know which plantings are intercrops.
 * `history`: the beds this bed replaces (lib/bedReplaces.ts
 * rotationPredecessors). Their plantings only join the season index, so they
 * count for the bed-level rotation rules (same family last season in the bed,
 * heavy after heavy feeders) and never for the per-cell rules: the keys of
 * another grid mean other ground (design plant-counts Q9).
 */
class BedIssueCache {
  private occ = new Map<Planting, Occupancy>();
  private meta = new Map<Planting, Meta>();
  private keyIndex: Map<CellKey, Planting[]> | null = null;
  private seasonIndex: Map<number, Planting[]> | null = null;
  /** Non-skipped plantings of both layers, main layer first, each in bed order. */
  readonly rows: Planting[];
  private order = new Map<Planting, number>();
  /** The intercrops layeredPlantings counts (planting objects). */
  private readonly intercrops: ReadonlySet<Planting>;

  constructor(readonly bed: Bed, readonly ctx: OccupancyCtx, private readonly history: readonly Bed[] = []) {
    this.rows = layeredPlantings(bed).flatMap((e) => (isSkippedPlan(e.planting) ? [] : [e.planting]));
    this.rows.forEach((p, i) => this.order.set(p, i));
    this.intercrops = intercropSet(bed);
  }

  /** Whether a stored planting of the bed is a counted intercrop. */
  isIntercrop(p: Planting): boolean {
    return this.intercrops.size > 0 && this.intercrops.has(p);
  }

  occupancy(p: Planting): Occupancy {
    let o = this.occ.get(p);
    if (!o) {
      o = occupancy(p, this.bed, this.ctx);
      this.occ.set(p, o);
    }
    return o;
  }

  info(p: Planting): Meta {
    let m = this.meta.get(p);
    if (!m) {
      const plant = this.ctx.plantMap.get(p.plantId);
      m = { plant, family: familyOf(p.plantId, plant), season: plantingSeason(p, this.ctx), perennial: !!plant && isPerennial(plant) };
      this.meta.set(p, m);
    }
    return m;
  }

  /** Other plantings (by id) that share at least one key with `p`, in bed order. */
  sharing(p: Planting): Planting[] {
    if (!this.keyIndex) {
      this.keyIndex = new Map();
      for (const r of this.rows) {
        for (const k of r.cells) {
          const list = this.keyIndex.get(k);
          if (list) list.push(r); else this.keyIndex.set(k, [r]);
        }
      }
    }
    const found = new Set<Planting>();
    for (const k of p.cells) for (const r of this.keyIndex.get(k) ?? []) if (r.id !== p.id) found.add(r);
    return [...found].sort((a, b) => this.order.get(a)! - this.order.get(b)!);
  }

  /** Other plantings of one season, in bed order. */
  inSeason(season: number, p: Planting): Planting[] {
    if (!this.seasonIndex) {
      this.seasonIndex = new Map();
      const older = this.history.flatMap((b) => layeredPlantings(b).flatMap((e) => (isSkippedPlan(e.planting) ? [] : [e.planting])));
      for (const r of older.length > 0 ? [...this.rows, ...older] : this.rows) {
        const s = this.info(r).season;
        if (s === null) continue;
        const list = this.seasonIndex.get(s);
        if (list) list.push(r); else this.seasonIndex.set(s, [r]);
      }
    }
    return (this.seasonIndex.get(season) ?? []).filter((r) => r.id !== p.id);
  }
}

function sharedKeys(a: Planting, b: Planting): CellKey[] {
  const other = new Set(b.cells);
  return a.cells.filter((k) => other.has(k));
}

/**
 * Advice for one planting of a bed (§3). `planting` may be in either layer of
 * the bed or a prospective plan that is not stored yet; a stored copy with the
 * same id is ignored. `layer` is the planting's layer: by default the layer
 * that stores its id (findPlanting), else the main layer; pass "intercrop" for
 * a prospective intercrop. All rules are advice: nothing here refuses a placement.
 * `history`: the beds this bed replaces, for the rotation rules (rotationPredecessors).
 * To check many plantings of one bed use bedIssues, which shares the caches.
 */
export function plantingIssues(bed: Bed, planting: Planting, ctx: OccupancyCtx, layer?: Layer, history?: readonly Bed[]): PlantingIssue[] {
  const own = layer ?? findPlanting(bed, planting.id)?.layer ?? "main";
  return issuesFor(new BedIssueCache(bed, ctx, history), planting, own === "intercrop");
}

/**
 * Issues of every current (growing or planned) planting of a bed, both layers,
 * keyed by planting id, with one occupancy cache for the whole bed. Plantings without
 * issues are left out. `include` picks other plantings to check instead
 * (crop rotation also looks at this season's cleared crops); skipped plans
 * never have issues. `history`: the beds this bed replaces, for the rotation
 * rules (rotationPredecessors); their plantings are never checked themselves.
 */
export function bedIssues(bed: Bed, ctx: OccupancyCtx, include: (p: Planting) => boolean = (p) => p.status !== "cleared", history?: readonly Bed[]): Map<string, PlantingIssue[]> {
  const cache = new BedIssueCache(bed, ctx, history);
  const out = new Map<string, PlantingIssue[]>();
  for (const { planting: p, layer } of layeredPlantings(bed)) {
    if (!include(p)) continue;
    const issues = issuesFor(cache, p, layer === "intercrop");
    if (issues.length > 0) out.set(p.id, issues);
  }
  return out;
}

/** Whether two occupancies share at least one day ([start, end), open ends unbounded). */
function sharesTime(a: Occupancy, b: Occupancy): boolean {
  return time(a.start, -Infinity) < time(b.end, Infinity) && time(b.start, -Infinity) < time(a.end, Infinity);
}

/**
 * The same-key rules for a pair in which at least one planting is an
 * intercrop (design intercropping §7): the overlap is deliberate, so no
 * occupied / overlap / tight. Current plantings that share keys and time get
 * a warning when they are the same crop (the yield would count twice) or
 * antagonists (checked both ways); companions and neutral pairs get nothing.
 */
function intercropPairIssue(cache: BedIssueCache, planting: Planting, selfOcc: Occupancy, other: Planting): PlantingIssue | null {
  if (planting.status === "cleared" || other.status === "cleared") return null;
  if (!sharesTime(selfOcc, cache.occupancy(other))) return null;
  const cells = sharedKeys(planting, other);
  const base = { otherId: other.id, cells, messageParams: { plant: planting.plantId, other: other.plantId, cells: cells.length } };
  if (other.plantId === planting.plantId) {
    return { severity: "warning", type: "intercropSameCrop", messageKey: "validation.intercropSameCrop", ...base };
  }
  const a = cache.info(planting).plant;
  const b = cache.info(other).plant;
  if (a?.antagonists?.includes(other.plantId) || b?.antagonists?.includes(planting.plantId)) {
    return { severity: "warning", type: "intercropAntagonist", messageKey: "validation.intercropAntagonist", ...base };
  }
  return null;
}

function issuesFor(cache: BedIssueCache, planting: Planting, intercrop = false): PlantingIssue[] {
  if (isSkippedPlan(planting)) return [];
  const { bed, ctx } = cache;
  const today = startOfDay(ctx.today);
  const issues: PlantingIssue[] = [];
  const selfOcc = cache.occupancy(planting);

  // §3.1 same cell, time overlap.
  for (const other of cache.sharing(planting)) {
    if (intercrop || cache.isIntercrop(other)) {
      const issue = intercropPairIssue(cache, planting, selfOcc, other);
      if (issue) issues.push(issue);
      continue;
    }
    if (planting.status === "cleared" && other.status === "cleared") continue;
    const otherOcc = cache.occupancy(other);
    const selfFirst = time(selfOcc.start, -Infinity) < time(otherOcc.start, -Infinity);
    const [a, aOcc, b, bOcc] = selfFirst ? [planting, selfOcc, other, otherOcc] : [other, otherOcc, planting, selfOcc];
    // A later crop that is already cleared while the earlier one still stands
    // (lettuce under strawberries): history, nothing to act on.
    if (b.status === "cleared" && a.status !== "cleared") continue;
    const cells = sharedKeys(planting, other);
    const base = { otherId: other.id, cells };
    const params = { plant: planting.plantId, other: other.plantId, cells: cells.length };
    if (a.status !== "cleared" && aOcc.end === null) {
      issues.push({ severity: "warning", type: "occupied", messageKey: "validation.occupied", messageParams: { ...params, occupant: a.plantId }, ...base });
      continue;
    }
    if (!aOcc.end) continue;
    const startB = time(bOcc.start, -Infinity);
    if (startB < aOcc.end.getTime()) {
      const days = bOcc.start ? differenceInCalendarDays(aOcc.end, bOcc.start) : 0;
      issues.push({ severity: "warning", type: "overlap", messageKey: "validation.overlap", messageParams: { ...params, count: days }, ...base });
    } else if (aOcc.slackEnd && startB < aOcc.slackEnd.getTime()) {
      issues.push({ severity: "info", type: "tight", messageKey: "validation.tight", messageParams: params, ...base });
    }
  }

  const plant = cache.info(planting).plant;
  const protection = getFrostProtectionWeeks(bed);

  // §2.2 a growing crop past its late grace.
  if (planting.status === "growing" && plant && !isOpenEnded(plant) && selfOcc.harvest) {
    const until = harvestOpenUntil(selfOcc.harvest);
    if (today > until) {
      issues.push({ severity: "info", type: "clearOverdue", messageKey: "validation.clearOverdue", messageParams: { plant: planting.plantId, date: isoDay(until) } });
    }
  }

  // §3.1 season fit of a plan, with the frost of its own season.
  const planned = day(planting.plannedDate);
  if (planting.status === "planned" && planned && plant && isFrostSensitive(plant)) {
    const lastFrost = seasonFrost(ctx.lastFrostDate, frostDayFor(planned, ctx));
    const earliest = addWeeks(lastFrost, -protection);
    const frostLimit = addWeeks(estimateFirstFrost(lastFrost), protection);
    if (planned < earliest) {
      issues.push({ severity: "warning", type: "tooEarly", messageKey: "validation.tooEarly", messageParams: { plant: planting.plantId, date: isoDay(earliest) } });
    }
    const harvest = selfOcc.harvest;
    if (harvest && harvest.start >= frostLimit) {
      // A bedding flower is never harvested (lib/season isHarvested): it would only flower too late.
      issues.push({ severity: "warning", type: "tooLate", messageKey: isHarvested(plant) ? "validation.tooLate" : "validation.tooLateBloom", messageParams: { plant: planting.plantId, date: isoDay(frostLimit) } });
    } else if (harvest && harvest.frostCut && isHarvested(plant)) {
      // Only a window the frost shortened: a crop with naturally few harvest days is fine.
      const days = differenceInCalendarDays(harvest.end, harvest.start);
      if (days < MIN_FROST_WINDOW_DAYS) {
        issues.push({ severity: "info", type: "shortWindow", messageKey: "validation.shortWindow", messageParams: { plant: planting.plantId, count: days } });
      }
    }
  }

  // §3.2 crop rotation.
  issues.push(...rotationIssues(cache, planting, intercrop));
  return issues;
}

/**
 * Whether crop rotation applies to a bed at all: pots and windowsills renew
 * their soil instead (§3.2). Perennials are exempt per planting, not per bed.
 */
export function bedRotates(bed: { environmentType?: Bed["environmentType"] }): boolean {
  const env = bed.environmentType ?? "outdoor_bed";
  return env !== "container" && env !== "windowsill";
}

function rotationIssues(cache: BedIssueCache, p: Planting, intercrop = false): PlantingIssue[] {
  if (!bedRotates(cache.bed)) return [];
  const self = cache.info(p);
  if (self.family === "other" || self.perennial || self.season === null) return [];
  const year = self.season;
  const rotating = (list: Planting[]) => list.filter((o) => !cache.info(o).perennial);
  const sharing = new Set(rotating(cache.sharing(p)));
  const issues: PlantingIssue[] = [];

  // Predecessors: last season's plantings in the same cells, else the whole bed's
  // (with the beds it replaces, which have no cells in common with it).
  const lastSeason = rotating(cache.inSeason(year - 1, p));
  const inCells = lastSeason.filter((o) => sharing.has(o));
  const cellLevel = inCells.length > 0;
  const preds = cellLevel ? inCells : lastSeason;
  const sameFamily = preds.find((o) => cache.info(o).family === self.family);
  if (sameFamily) {
    issues.push({
      severity: "warning",
      type: "rotationSameFamily",
      messageKey: cellLevel ? "validation.rotationSameFamily" : "validation.rotationSameFamily_bed",
      messageParams: { plant: p.plantId, other: sameFamily.plantId, family: self.family, level: cellLevel ? "cell" : "bed" },
      otherId: sameFamily.id,
      cells: cellLevel ? sharedKeys(p, sameFamily) : undefined,
    });
  }
  // The family's break: same family in these cells 2 … break−1 seasons ago.
  // A bed-level same-family hint says nothing about these cells, so it does not replace this.
  if (!(sameFamily && cellLevel)) {
    const years = rotationBreakYears(self.family);
    for (let ago = 2; ago < years; ago++) {
      const hit = cache.inSeason(year - ago, p).find((o) => sharing.has(o) && cache.info(o).family === self.family);
      if (!hit) continue;
      issues.push({
        severity: "warning",
        type: "rotationBreak",
        messageKey: "validation.rotationBreak",
        messageParams: { plant: p.plantId, other: hit.plantId, family: self.family, count: ago, years },
        otherId: hit.id,
        cells: sharedKeys(p, hit),
      });
      break;
    }
  }

  // Heavy feeder after heavy feeders (the message names the next group, medium feeders).
  if (!sameFamily && preds.length > 0 && groupIndex(self.family) === 0) {
    const counts = new Map<PlantFamily, number>();
    for (const o of preds) {
      const f = cache.info(o).family;
      counts.set(f, (counts.get(f) ?? 0) + o.cells.length);
    }
    const dominant = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    if (groupIndex(dominant) === 0) {
      issues.push({ severity: "info", type: "rotationOrder", messageKey: "validation.rotationOrder", messageParams: { plant: p.plantId } });
    }
  }

  // Same family earlier this season in the same cells (brassica after brassica: clubroot).
  // A deliberate intercrop pair that stands at the same time is no succession: the
  // same-key intercrop rules speak for it (design intercropping §7).
  const selfOcc = cache.occupancy(p);
  const selfStart = time(selfOcc.start, -Infinity);
  const earlier = cache.inSeason(year, p).find((o) =>
    sharing.has(o) && cache.info(o).family === self.family && time(cache.occupancy(o).start, -Infinity) < selfStart
    && !((intercrop || cache.isIntercrop(o)) && sharesTime(selfOcc, cache.occupancy(o))));
  if (earlier) {
    issues.push({
      severity: "info",
      type: "sameSeasonFamily",
      messageKey: "validation.sameSeasonFamily",
      messageParams: { plant: p.plantId, other: earlier.plantId, family: self.family },
      otherId: earlier.id,
      cells: sharedKeys(p, earlier),
    });
  }
  return issues;
}

// --- suggestions --------------------------------------------------------------------------------

/**
 * Day for a new plan of `plantId` on `keys`, dropped into the month of `month`
 * (§4.2), the first of:
 *  1. the latest end of what occupies those keys (expected end, or the real
 *     clearing day), when it falls in the month;
 *  2. the earliest start of the plant's planting-out or direct-sowing window
 *     (spring or autumn) inside the month;
 *  3. the 1st of the month.
 * A crop that occupies the keys past the month does not move the plan out of
 * the month the user chose: plantingIssues reports the overlap instead.
 */
export function suggestPlannedDate(bed: Bed, plantId: string, keys: CellKey[], month: Date, ctx: OccupancyCtx): string {
  const first = startOfMonth(month);
  const last = startOfDay(endOfMonth(month));
  const inMonth = (d: Date) => d >= first && d <= last;
  const wanted = new Set(keys);

  let predecessorEnd: Date | null = null;
  for (const p of bed.plantings) {
    if (isSkippedPlan(p) || !p.cells.some((k) => wanted.has(k))) continue;
    const { start, end } = occupancy(p, bed, ctx);
    if (!end || !inMonth(end) || (start && start > last)) continue;
    if (!predecessorEnd || end > predecessorEnd) predecessorEnd = end;
  }
  if (predecessorEnd) return isoDay(predecessorEnd);

  const plant = ctx.plantMap.get(plantId);
  if (plant) {
    const frost = seasonFrost(ctx.lastFrostDate, frostDayFor(first, ctx));
    const protection = getFrostProtectionWeeks(bed);
    const starts = [
      ...getPhaseWindows(plant, frost, { frostProtectionWeeks: protection }).filter((w) => w.phase === "transplant" || w.phase === "sowOutdoors"),
      ...autumnPhaseWindows(plant.id, frost.getFullYear(), protection, bed.environmentType, plant).filter((w) => w.phase !== "harvest"),
    ]
      .map((w) => startOfDay(w.start))
      .filter(inMonth)
      .sort((a, b) => a.getTime() - b.getTime());
    if (starts.length > 0) return isoDay(starts[0]);
  }
  return isoDay(first);
}
