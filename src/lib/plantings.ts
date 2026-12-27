/**
 * Plantings: the bed timeline that is the source of truth for what grows in a
 * bed, and the derived `cells` projection every consumer still reads.
 * Design: docs/design/seasonal-planning.md (§1, §2.1, §5.1).
 *
 * Everything here is pure and deterministic. The normaliser (`normalizeGardens`
 * and everything it calls) never draws random ids: every id it creates is a
 * content hash or a dedupe suffix, so two devices normalising the same state
 * agree. `newPlantingId` is only for user actions in the store.
 */
import { format } from "date-fns";
import type { Bed, CellKey, CellPlanting, Garden, PlantCount, Planting, PlantingStatus, SeasonArchive } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { cyrb53 } from "./hash";
import { sanitizeReplaces } from "./bedReplaces";
import { mergeSanitizedSites, sanitizeSite, sanitizeSiteRemovedAt } from "./site";
import {
  bedCellCm, bedCellCount, bedLayout, DEFAULT_METRIC_GRID_CM, effectiveCount, GRID_LIMITS, isBedLayout, isGrownAs, isRowDirection, isSquareFootprint, isTrellisEdge, overlapKeys, plantsInPlanting, sameDensity,
  sanitizeCellSize, sanitizeCount,
} from "./plantCounts";

/** `updatedAt` of rows created by migration, archive conversion or reconcile: any real edit wins over them. */
export const EPOCH = "1970-01-01T00:00:00.000Z";

const KEY_RE = /^\d+-\d+$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEASON_RE = /^\d{4}$/;
const STATUSES: readonly PlantingStatus[] = ["planned", "growing", "cleared"];
const ORIGINS = ["migrated", "archive", "reconciled", "template"] as const;
const METHODS = ["direct", "transplant"] as const;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Limits for untrusted input (§5.1 sanitizePlantings). */
export const LIMITS = {
  plantId: 64,
  id: 128,
  /** Input limits (CellInspector maxLength), as in the design. */
  variety: 100,
  notes: 2000,
  /**
   * Hard caps for stored data: longer strings are truncated, never dropped.
   * Higher than the input limits so legacy data written before any limit
   * (e.g. a long note from a v4 state) survives the migration intact.
   */
  varietyMax: 1000,
  notesMax: 20000,
  /** Keys per history (cleared) planting. */
  historyKeys: 1024,
  /** History may keep keys outside today's bed (it was larger once), but not absurd ones. */
  historyCoord: 1000,
  plantingsPerBed: 5000,
  /** Bed.intercrops (design intercropping §10): the oldest history goes first. */
  intercropsPerBed: 500,
  /** Growing intercrops on one key, checked at action time only (addIntercrop); a merge may exceed it. */
  intercropsPerKey: 3,
  cellsSig: 16,
  /** Tombstones of deleted plan tasks per planting (Planting.dismissedTasks). */
  dismissedTasks: 64,
  /** Cell sizes, bed sizes, free beds and counts (design plant-counts §9). */
  ...GRID_LIMITS,
} as const;

/** A plan task tombstone: "<kind>:<n>" (lib/planTasks.ts). */
const DISMISSED_RE = /^[a-z_]{1,32}:\d{1,3}$/;

// --- hashing -----------------------------------------------------------------

/** Content hash over `|`-joined fields (empty string for absent ones), base36. */
export function h(...parts: Array<string | undefined | null>): string {
  return cyrb53(parts.map((p) => p ?? "").join("|")).toString(36);
}

// --- small helpers -------------------------------------------------------------

export function cellKey(x: number, y: number): CellKey {
  return `${x}-${y}`;
}

export function parseKey(key: CellKey): [number, number] {
  const i = key.indexOf("-");
  return [Number(key.slice(0, i)), Number(key.slice(i + 1))];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** A real calendar day in ISO form (rejects 2026-02-30; years 0000–0099 included). */
export function isIsoDay(v: unknown): v is string {
  if (typeof v !== "string" || !DAY_RE.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  // setUTCFullYear, not Date.UTC: Date.UTC maps years 0–99 to 1900–1999.
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** A string cut to `max` characters (truncated, never dropped); undefined for non-strings. */
function clip(v: unknown, max: number): string | undefined {
  return typeof v === "string" ? (v.length > max ? v.slice(0, max) : v) : undefined;
}

/** "x-y" in canonical form ("01-1" → "1-1"), or null when it is not a cell key. */
export function canonicalKey(k: unknown): CellKey | null {
  if (typeof k !== "string" || k.length > 9 || !KEY_RE.test(k)) return null;
  const [x, y] = parseKey(k);
  return cellKey(x, y);
}

function isIsoTimestamp(v: unknown): v is string {
  return typeof v === "string" && v.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(v) && !Number.isNaN(Date.parse(v));
}

const DAY_MS = 86_400_000;

/** An ISO timestamp from untrusted input clamped to at most `now` + 1 day (a far-future stamp would win every merge), else undefined. */
function clampedStamp(v: unknown, now: number): string | undefined {
  if (!isIsoTimestamp(v)) return undefined;
  return Date.parse(v) > now + DAY_MS ? new Date(now + DAY_MS).toISOString() : v;
}

/**
 * Planting `p` on fewer keys (`keys`, a subset): a part of one plant's rectangle is no longer one plant, so the
 * `onePlant` flag goes (design plant-counts §7.2) while the count, a density, stays as for any split.
 */
export function withFewerKeys(p: Planting, keys: CellKey[], updatedAt = p.updatedAt): Planting {
  const out: Planting = { ...p, cells: keys, updatedAt };
  if (p.onePlant && keys.length < p.cells.length) delete out.onePlant;
  return out;
}

function maxStamp(a: string, b: string): string {
  return a >= b ? a : b;
}

/** Bed dimensions as non-negative integers, whatever the input holds. */
function dims(bed: Pick<Bed, "width" | "height">): { width: number; height: number } {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  return { width: n(bed.width), height: n(bed.height) };
}

function pathSet(bed: Pick<Bed, "paths">): Set<string> {
  return new Set(Array.isArray(bed.paths) ? bed.paths.filter((p): p is string => typeof p === "string") : []);
}

function usableKey(key: CellKey, width: number, height: number, paths: Set<string>): boolean {
  const [x, y] = parseKey(key);
  return x < width && y < height && !paths.has(key);
}

/** The fields that make a cell row or planting "the same crop": (plantId, variety, plantedDate, notes). */
export type CropFields = Pick<CellPlanting, "plantId" | "variety" | "plantedDate" | "notes">;
type Fields = CropFields;

function fieldsHash(f: Fields): string {
  return h(f.plantId, f.variety, f.plantedDate, f.notes);
}

/** Absent and "" compare equal, matching the content hash. */
export function sameFields(a: Fields, b: Fields): boolean {
  return a.plantId === b.plantId && (a.variety ?? "") === (b.variety ?? "") &&
    (a.plantedDate ?? "") === (b.plantedDate ?? "") && (a.notes ?? "") === (b.notes ?? "");
}

function fieldsTuple(f: Fields): string {
  return JSON.stringify([f.plantId, f.variety ?? "", f.plantedDate ?? "", f.notes ?? ""]);
}

function startOf(p: Planting): string | undefined {
  return p.plantedDate ?? p.plannedDate;
}

/** Copies the optional crop fields that are set. */
export function cropFields(f: Fields): Pick<Planting, "plantId" | "variety" | "notes" | "plantedDate"> {
  const out: Pick<Planting, "plantId" | "variety" | "notes" | "plantedDate"> = { plantId: f.plantId };
  if (f.variety !== undefined) out.variety = f.variety;
  if (f.notes !== undefined) out.notes = f.notes;
  if (f.plantedDate !== undefined) out.plantedDate = f.plantedDate;
  return out;
}

/** A growing planting built from cell rows that share their fields. */
function growingFromFields(id: string, f: Fields, keys: CellKey[], season: string, origin: Planting["origin"], updatedAt: string): Planting {
  const p: Planting = { id, ...cropFields(f), cells: keys, status: "growing", updatedAt };
  if (f.plantedDate) p.plannedDate = f.plantedDate;
  else if (SEASON_RE.test(season)) p.season = season;
  if (origin) p.origin = origin;
  return p;
}

/** `base`, or `base~2`, `base~3` … until it is not in `taken`. */
function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const id = `${base}~${n}`;
    if (!taken.has(id)) return id;
  }
}

// --- cells ------------------------------------------------------------------------

/**
 * Cell rows from untrusted input with the same limits as plantings, so a bed
 * grouped from them passes sanitizePlantings unchanged (idempotence).
 */
export function sanitizeCells(cells: unknown): CellPlanting[] {
  if (!Array.isArray(cells)) return [];
  const out: CellPlanting[] = [];
  for (const raw of cells) {
    if (!isRecord(raw)) continue;
    const { cellX, cellY, plantId } = raw;
    if (!Number.isInteger(cellX) || !Number.isInteger(cellY) || (cellX as number) < 0 || (cellY as number) < 0) continue;
    if ((cellX as number) >= LIMITS.historyCoord || (cellY as number) >= LIMITS.historyCoord) continue;
    if (typeof plantId !== "string" || !plantId || plantId.length > LIMITS.plantId) continue;
    const row: CellPlanting = { cellX: cellX as number, cellY: cellY as number, plantId };
    const variety = clip(raw.variety, LIMITS.varietyMax);
    if (variety !== undefined) row.variety = variety;
    if (isIsoDay(raw.plantedDate)) row.plantedDate = raw.plantedDate;
    const notes = clip(raw.notes, LIMITS.notesMax);
    if (notes !== undefined) row.notes = notes;
    if (typeof raw.plantingId === "string" && raw.plantingId.length <= LIMITS.id) row.plantingId = raw.plantingId;
    out.push(row);
  }
  return out;
}

/**
 * The derived current view: growing plantings only, one row per key that is in
 * bounds and not a path. Walks `plantings` in array order and each planting's
 * keys in stored order; the first claim of a key wins (last-resort guard).
 */
export function deriveCells(bed: Pick<Bed, "width" | "height" | "paths">, plantings: Planting[]): CellPlanting[] {
  const { width, height } = dims(bed);
  const paths = pathSet(bed);
  const seen = new Set<string>();
  const out: CellPlanting[] = [];
  for (const p of plantings) {
    if (p.status !== "growing") continue;
    for (const key of p.cells) {
      if (seen.has(key) || !usableKey(key, width, height, paths)) continue;
      seen.add(key);
      const [cellX, cellY] = parseKey(key);
      const row: CellPlanting = { cellX, cellY, plantId: p.plantId };
      if (p.variety !== undefined) row.variety = p.variety;
      if (p.plantedDate !== undefined) row.plantedDate = p.plantedDate;
      if (p.notes !== undefined) row.notes = p.notes;
      row.plantingId = p.id;
      out.push(row);
    }
  }
  return out;
}

/** Order-insensitive signature of cell rows; `plantingId` is excluded. */
export function hashCells(cells: CellPlanting[]): string {
  const rows = cells.map((c) => [c.cellX, c.cellY, c.plantId, c.variety ?? "", c.plantedDate ?? "", c.notes ?? ""].join("|"));
  rows.sort();
  return cyrb53(rows.join("\n")).toString(36);
}

/**
 * `grownAs` belongs to cleared plantings only (design plant-counts §3.3): a
 * stray value on a growing or planned planting (hostile input, an older build)
 * is removed, so it can never take effect when that planting is cleared later.
 */
function withoutStrayGrownAs(plantings: Planting[]): Planting[] {
  if (!plantings.some((p) => p.status !== "cleared" && p.grownAs !== undefined)) return plantings;
  return plantings.map((p) => {
    if (p.status === "cleared" || p.grownAs === undefined) return p;
    const { grownAs: _g, ...rest } = p;
    void _g;
    return rest;
  });
}

/** The bed with these plantings, a freshly derived `cells` and its signature. */
export function withPlantings(bed: Bed, plantings: Planting[]): Bed {
  const clean = withoutStrayGrownAs(plantings);
  const cells = deriveCells(bed, clean);
  return { ...bed, plantings: clean, cells, cellsSig: hashCells(cells) };
}

/** The empty intercrop layer: one frozen array, so "no intercrops" compares equal by identity. */
const NO_INTERCROPS = Object.freeze([]) as unknown as Planting[];

/** The bed's intercrop layer: `bed.intercrops` when it is an array, else none (lib/layers.ts re-exports it). */
export function bedIntercrops(bed: Pick<Bed, "intercrops">): Planting[] {
  return Array.isArray(bed.intercrops) ? bed.intercrops : NO_INTERCROPS;
}

/**
 * The bed with this intercrop layer (design intercropping §4): keys of growing
 * and planned intercrops fitted to the bed (outside or on a path: dropped, with
 * `stamp` as for fitToBed), stray `grownAs` removed, at most
 * LIMITS.intercropsPerBed (oldest history first), the field deleted when
 * nothing is left. Never resolves claims: intercrops may overlap anything.
 * Never touches `plantings`, `cells` or `cellsSig`. Returns `bed` itself when
 * nothing changes. Lives here beside withPlantings so the normaliser and the
 * merge use it without an import cycle; lib/layers.ts re-exports it.
 */
export function withIntercrops(bed: Bed, list: Planting[], stamp?: string): Bed {
  const fitted = capPlantings(withoutStrayGrownAs(fitToBed(bed, list, stamp)), LIMITS.intercropsPerBed);
  if (fitted.length === 0) {
    if (!("intercrops" in bed)) return bed;
    const { intercrops: _i, ...rest } = bed;
    void _i;
    return rest;
  }
  if (bed.intercrops === list && fitted.length === list.length && fitted.every((p, i) => p === list[i])) return bed;
  return { ...bed, intercrops: fitted };
}

/** Drops keys of growing and planned plantings outside the bed or on a path (history keeps them); a trimmed footprint loses `onePlant`. */
export function fitToBed(bed: Pick<Bed, "width" | "height" | "paths">, plantings: Planting[], stamp?: string): Planting[] {
  const { width, height } = dims(bed);
  const paths = pathSet(bed);
  const out: Planting[] = [];
  for (const p of plantings) {
    if (p.status === "cleared") { out.push(p); continue; }
    const keys = p.cells.filter((k) => usableKey(k, width, height, paths));
    if (keys.length === p.cells.length) { out.push(p); continue; }
    if (keys.length > 0) out.push(withFewerKeys(p, keys, stamp ? maxStamp(p.updatedAt, stamp) : p.updatedAt));
  }
  return out;
}

// --- migration grouping -------------------------------------------------------------

type GardenRef = Pick<Garden, "id" | "season">;

/** Groups cell rows by fields into blocks: blocks in the order of their first cell, keys in original order. */
function groupRows(rows: CellPlanting[]): Array<{ fields: Fields; keys: CellKey[] }> {
  const groups = new Map<string, { fields: Fields; keys: CellKey[] }>();
  const seen = new Set<string>();
  for (const row of rows) {
    const key = cellKey(row.cellX, row.cellY);
    if (seen.has(key)) continue;
    seen.add(key);
    const tuple = fieldsTuple(row);
    const group = groups.get(tuple);
    if (group) group.keys.push(key);
    else groups.set(tuple, { fields: row, keys: [key] });
  }
  return [...groups.values()];
}

/**
 * Today's cells as growing plantings, one per (plantId, variety, plantedDate,
 * notes). Ids are content hashes, independent of array order. Rows outside the
 * bed are dropped (deriveCells would hide them anyway).
 */
export function groupCellsToPlantings(garden: GardenRef, bed: Pick<Bed, "id" | "cells" | "width" | "height">): Planting[] {
  const taken = new Set<string>();
  const { width, height } = dims(bed as Pick<Bed, "width" | "height">);
  const rows = sanitizeCells(bed.cells).filter((r) => r.cellX < width && r.cellY < height);
  return groupRows(rows).map(({ fields, keys }) => {
    const id = uniqueId(`pl-m-${garden.id}-${bed.id}-${fieldsHash(fields)}`, taken);
    taken.add(id);
    return growingFromFields(id, fields, keys, garden.season, "migrated", EPOCH);
  });
}

// --- sanitising -------------------------------------------------------------------

/** One planting from untrusted input, or null when it cannot be repaired. */
function sanitizePlanting(raw: unknown, gardenId: string, bed: Pick<Bed, "id" | "width" | "height">): Planting | null {
  if (!isRecord(raw)) return null;
  const { plantId } = raw;
  if (typeof plantId !== "string" || !plantId || plantId.length > LIMITS.plantId) return null;

  const out: Record<string, unknown> = {};
  // Unknown extra fields are kept (a newer build may add some), prototype keys never.
  for (const [k, v] of Object.entries(raw)) {
    if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
  }
  out.plantId = plantId;

  for (const k of ["plannedDate", "plantedDate", "clearedDate"] as const) {
    if (!isIsoDay(raw[k])) delete out[k];
  }
  if (!isIsoTimestamp(raw.updatedAt)) out.updatedAt = EPOCH;
  const variety = clip(raw.variety, LIMITS.varietyMax);
  if (variety === undefined) delete out.variety; else out.variety = variety;
  const notes = clip(raw.notes, LIMITS.notesMax);
  if (notes === undefined) delete out.notes; else out.notes = notes;
  if (!(typeof raw.season === "string" && SEASON_RE.test(raw.season))) delete out.season;
  if (!ORIGINS.includes(raw.origin as (typeof ORIGINS)[number])) delete out.origin;
  if (!METHODS.includes(raw.method as (typeof METHODS)[number])) delete out.method;
  if (!(typeof raw.successionOf === "string" && raw.successionOf.length <= LIMITS.id)) delete out.successionOf;
  if (Array.isArray(raw.dismissedTasks)) {
    const kept = [...new Set(raw.dismissedTasks.filter((k): k is string => typeof k === "string" && DISMISSED_RE.test(k)))].slice(0, LIMITS.dismissedTasks);
    if (kept.length > 0) out.dismissedTasks = kept; else delete out.dismissedTasks;
  } else {
    delete out.dismissedTasks;
  }

  // Status from the dates when it is unknown or contradicts them.
  const status = raw.status as PlantingStatus;
  const valid =
    STATUSES.includes(status) &&
    (status === "planned" ? !!out.plannedDate && !out.plantedDate && !out.clearedDate
      : status === "growing" ? !out.clearedDate
        : !!out.clearedDate);
  if (!valid) {
    out.status = out.clearedDate ? "cleared" : out.plannedDate && !out.plantedDate ? "planned" : "growing";
  } else {
    out.status = status;
  }

  // Keys: "x-y" only, unique; growing/planned inside the bed, history within limits.
  const { width, height } = dims(bed);
  const history = out.status === "cleared";
  const keys: CellKey[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.cells)) {
    for (const rawKey of raw.cells as unknown[]) {
      const k = canonicalKey(rawKey);
      if (k === null || seen.has(k)) continue;
      const [x, y] = parseKey(k);
      if (history ? x >= LIMITS.historyCoord || y >= LIMITS.historyCoord : x >= width || y >= height) continue;
      seen.add(k);
      keys.push(k);
      if (history && keys.length >= LIMITS.historyKeys) break;
      if (!history && keys.length >= width * height) break;
    }
  }
  if (keys.length === 0) return null;
  out.cells = keys;

  // Plant count (a density for this crop) and the layout of history (cleared only), design plant-counts §9.
  const count = sanitizeCount(raw.count, plantId);
  if (count) out.count = count; else delete out.count;
  if (!isRowDirection(raw.rowDirection)) delete out.rowDirection;
  if (raw.onePlant !== true) delete out.onePlant;
  if (!(history && isGrownAs(raw.grownAs))) delete out.grownAs;

  if (!(typeof raw.id === "string" && raw.id && raw.id.length <= LIMITS.id)) {
    const p = out as unknown as Planting;
    out.id = `pl-r-${gardenId}-${bed.id}-${h(fieldsHash(p), p.status, p.plannedDate, p.clearedDate, keys.join(","))}`;
  }
  return out as unknown as Planting;
}

type GridFields = Partial<Pick<Bed, "id" | "width" | "height" | "cellSizeCm" | "layout" | "gridUpdatedAt" | "replaces" | "trellis">>;

/**
 * A bed's size and grid fields from untrusted input (design plant-counts §9);
 * the bed step of normalizeGardens, also used by addBed and the template import:
 *  - `cellSizeCm` finite and in [10, 100], rounded to two decimals, else deleted;
 *  - `layout` in the set and with a valid `cellSizeCm`, else deleted (a classic bed);
 *  - `gridUpdatedAt` an ISO timestamp with a valid `cellSizeCm`, clamped to at most `now` + 1 day, else deleted;
 *  - `width`/`height` floored, at least 0 and at most `bedSide` (not a finite
 *    number: 0, as the projection already reads it); when
 *    width × height exceeds `bedCells` the height is reduced to fit (keys
 *    outside are dropped like after any resize; history keeps them);
 *  - a free bed above `freeBedCells` loses `layout`: a classic bed of the same cells;
 *  - `replaces` a string of at most 64 characters other than the bed's own id
 *    (sanitizeReplaces), else deleted;
 *  - `trellis` rebuilt as a fresh `{ edge, updatedAt }` (an edge or null, an ISO
 *    timestamp clamped like `gridUpdatedAt`; extra properties dropped), else deleted (sanitizeTrellis).
 * Never applies the free-bed byte budget, so no path deletes data for size.
 * Returns `bed` itself when nothing changes.
 */
export function sanitizeBedGrid<T extends GridFields>(bed: T, now = Date.now()): T {
  let out: T | null = null;
  const edit = (): T => (out ??= { ...bed });
  const size = sanitizeCellSize(bed.cellSizeCm);
  if ("cellSizeCm" in bed && (size === undefined || size !== bed.cellSizeCm)) {
    if (size === undefined) delete edit().cellSizeCm;
    else edit().cellSizeCm = size;
  }
  if ("layout" in bed && !(isBedLayout(bed.layout) && size !== undefined)) delete edit().layout;
  if ("gridUpdatedAt" in bed) {
    const stamp = size !== undefined ? clampedStamp(bed.gridUpdatedAt, now) : undefined;
    if (stamp === undefined) delete edit().gridUpdatedAt;
    else if (stamp !== bed.gridUpdatedAt) edit().gridUpdatedAt = stamp;
  }
  if ("replaces" in bed && sanitizeReplaces(bed.replaces, bed.id) === undefined) delete edit().replaces;
  if ("trellis" in bed) {
    const trellis = sanitizeTrellis(bed.trellis, now);
    if (trellis) edit().trellis = trellis;
    else delete edit().trellis;
  }
  const side = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.min(LIMITS.bedSide, Math.max(0, Math.floor(v))) : 0);
  for (const k of ["width", "height"] as const) {
    if (k in bed && side(bed[k]) !== bed[k]) edit()[k] = side(bed[k]);
  }
  const cur = out ?? bed;
  if (typeof cur.width === "number" && typeof cur.height === "number" && cur.width * cur.height > LIMITS.bedCells) {
    edit().height = Math.floor(LIMITS.bedCells / cur.width);
  }
  const fin = out ?? bed;
  if (fin.layout === "free" && bedCellCount(fin as Pick<Bed, "width" | "height">) > LIMITS.freeBedCells) delete edit().layout;
  return out ?? bed;
}

/** At most `limit` plantings (default LIMITS.plantingsPerBed): the oldest history goes first. */
function capPlantings(plantings: Planting[], limit: number = LIMITS.plantingsPerBed): Planting[] {
  if (plantings.length <= limit) return plantings;
  const excess = plantings.length - limit;
  const drop = new Set(
    plantings
      .filter((p) => p.status === "cleared")
      .sort((a, b) => (a.clearedDate ?? "").localeCompare(b.clearedDate ?? ""))
      .slice(0, excess),
  );
  return plantings.filter((p) => !drop.has(p)).slice(0, limit);
}

/**
 * The bed's plantings from untrusted input (imports, sync, templates, older
 * builds): invalid ones dropped, repairable ones repaired, at most
 * LIMITS.plantingsPerBed (oldest history dropped first). A bad `cellsSig` is
 * removed, which selects reconcile's safe cells-wins branch.
 */
export function sanitizePlantings(gardenId: string, bed: Bed): Bed {
  const raw = (bed as { plantings?: unknown }).plantings;
  const plantings = (Array.isArray(raw) ? raw : [])
    .map((p) => sanitizePlanting(p, gardenId, bed))
    .filter((p): p is Planting => p !== null);
  const out: Bed = { ...bed, plantings: capPlantings(plantings) };
  if (!(typeof bed.cellsSig === "string" && bed.cellsSig.length <= LIMITS.cellsSig)) delete out.cellsSig;
  return out;
}

/**
 * The bed's intercrops from untrusted input (design intercropping §10), the
 * bed step of normalizeGardens after the main plantings: not an array → the
 * field is deleted; each element through sanitizePlanting with the bed's size;
 * then withIntercrops (keys off paths, at most LIMITS.intercropsPerBed, stray
 * `grownAs` removed, empty → deleted). Ids that collide with the main layer are
 * renamed by dedupeIds' second pass. Returns `bed` itself when it has no such field.
 */
export function sanitizeIntercrops(gardenId: string, bed: Bed): Bed {
  if (!("intercrops" in bed)) return bed;
  const raw: unknown = bed.intercrops;
  const list = (Array.isArray(raw) ? raw : [])
    .map((p) => sanitizePlanting(p, gardenId, bed))
    .filter((p): p is Planting => p !== null);
  const { intercrops: _i, ...rest } = bed;
  void _i;
  return withIntercrops(rest, list);
}

// --- double claims -------------------------------------------------------------------

/** Positive when `a` wins the key over `b` (§5.1 ranking). */
function compareClaims(a: Planting, b: Planting, prefer?: ReadonlySet<string>): number {
  const realA = a.updatedAt !== EPOCH;
  const realB = b.updatedAt !== EPOCH;
  if (realA !== realB) return realA ? 1 : -1;
  const startA = startOf(a) ?? "";
  const startB = startOf(b) ?? "";
  if (realA) {
    if (startA !== startB) return startA > startB ? 1 : -1;
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? 1 : -1;
  } else {
    const prefA = !!prefer?.has(a.id);
    const prefB = !!prefer?.has(b.id);
    if (prefA !== prefB) return prefA ? 1 : -1;
    if (startA !== startB) return startA > startB ? 1 : -1;
  }
  return a.id === b.id ? 0 : a.id > b.id ? 1 : -1;
}

/**
 * Resolves keys claimed by several growing plantings. The winner keeps the
 * key; a loser that started strictly earlier hands it into one cleared block
 * per (loser, winner) with the deterministic id `${loserId}~c-${h(winnerId|winnerStart)}`;
 * otherwise the key is just removed. Plantings left without keys are deleted.
 */
export function resolveDoubleClaims(plantings: Planting[], preferIds?: Iterable<string>): Planting[] {
  const claims = new Map<string, Planting[]>();
  for (const p of plantings) {
    if (p.status !== "growing") continue;
    for (const key of p.cells) {
      const list = claims.get(key);
      if (list) { if (!list.includes(p)) list.push(p); } else claims.set(key, [p]);
    }
  }
  const prefer = preferIds ? new Set(preferIds) : undefined;
  const lost = new Map<Planting, Set<string>>();
  // Per loser: the cleared blocks it hands keys into, keyed by winner, in first-seen order.
  const handed = new Map<Planting, Map<Planting, CellKey[]>>();
  for (const [key, list] of claims) {
    if (list.length < 2) continue;
    let winner = list[0];
    for (const p of list) if (compareClaims(p, winner, prefer) > 0) winner = p;
    const winnerStart = startOf(winner);
    for (const loser of list) {
      if (loser === winner) continue;
      if (!lost.has(loser)) lost.set(loser, new Set());
      lost.get(loser)!.add(key);
      const loserStart = startOf(loser);
      if (winnerStart && (loserStart === undefined || loserStart < winnerStart)) {
        if (!handed.has(loser)) handed.set(loser, new Map());
        const byWinner = handed.get(loser)!;
        if (!byWinner.has(winner)) byWinner.set(winner, []);
        byWinner.get(winner)!.push(key);
      }
    }
  }
  if (lost.size === 0) return plantings;

  const taken = new Set(plantings.map((p) => p.id));
  const byId = new Map(plantings.map((p) => [p.id, p]));
  const extraKeys = new Map<string, CellKey[]>(); // keys added to existing cleared blocks
  const out: Planting[] = [];
  for (const p of plantings) {
    const gone = lost.get(p);
    if (!gone) { out.push(p); continue; }
    const keys = p.cells.filter((k) => !gone.has(k));
    if (keys.length > 0) out.push(withFewerKeys(p, keys));
    for (const [winner, wkeys] of handed.get(p) ?? []) {
      const winnerStart = startOf(winner)!;
      const base = `${p.id}~c-${h(winner.id, winnerStart)}`;
      const existing = byId.get(base);
      if (existing && existing.status === "cleared" && existing.grownAs === undefined) {
        // The same handover happened before (e.g. a merge brought the loser back): extend it.
        // Not a block frozen in an older layout (grownAs): the handed keys come from a
        // growing planting, which is always in the bed's layout (design plant-counts §6.3).
        extraKeys.set(base, [...(extraKeys.get(base) ?? []), ...wkeys]);
        continue;
      }
      const id = uniqueId(base, taken);
      taken.add(id);
      // The handed block is part of the loser's keys: never one plant across squares (onePlant). Like any part of a
      // sparse density it counts at least one plant of its own (plant-counts §3.2, §7.2).
      const { cells: _c, status: _s, id: _i, grownAs: _g, onePlant: _o, ...rest } = p;
      void _c; void _s; void _i; void _g; void _o;
      out.push({ ...rest, id, cells: wkeys, status: "cleared", clearedDate: winnerStart, updatedAt: p.updatedAt });
    }
  }
  if (extraKeys.size === 0) return out;
  return out.map((p) => {
    const add = extraKeys.get(p.id);
    if (!add) return p;
    const keys = [...p.cells];
    for (const k of add) if (!keys.includes(k)) keys.push(k);
    return { ...p, cells: keys };
  });
}

/** True when no key is claimed by two growing plantings. */
export function hasNoDoubleClaims(plantings: Planting[]): boolean {
  const seen = new Set<string>();
  for (const p of plantings) {
    if (p.status !== "growing") continue;
    for (const k of p.cells) {
      if (seen.has(k)) return false;
      seen.add(k);
    }
  }
  return true;
}

// --- reconcile ------------------------------------------------------------------------

/**
 * The growing planting with these fields and the most keys (ties: smaller id),
 * where equal cells join instead of fragmenting the bed. `preferId` wins when it qualifies.
 * Only plantings with the same plant density as `count` qualify (design
 * plant-counts §3.4): without a count, only plantings without one. A count
 * that is not valid for its crop counts as absent on both sides. A row (`rowDirection`)
 * takes no new cell, only one of its own back (`preferId`): its shape is its count.
 * A one-plant footprint (isSquareFootprint in `bed`; without a bed, any planting with `onePlant`) takes none at all.
 */
export function joinTarget(plantings: Planting[], fields: Fields, preferId?: string, count?: PlantCount, bed?: Pick<Bed, "layout" | "cellSizeCm">): Planting | undefined {
  let target: Planting | undefined;
  const wanted = effectiveCount({ count, plantId: fields.plantId });
  for (const p of plantings) {
    if (p.status !== "growing" || !sameFields(p, fields) || !sameDensity(effectiveCount(p), wanted)) continue;
    // One plant across a rectangle never takes another key (plant-counts §7.2). Without the bed, any flagged planting.
    if (bed ? isSquareFootprint(bed, p) : p.onePlant) continue;
    if (preferId !== undefined && p.id === preferId) return p;
    if (p.rowDirection !== undefined) continue;
    if (!target || p.cells.length > target.cells.length || (p.cells.length === target.cells.length && p.id < target.id)) target = p;
  }
  return target;
}

/**
 * Cells win for the growing layer (§5.1): compares `cells` with the growing
 * plantings key by key, by fields. Planned and cleared plantings are never
 * touched. New rows get `updatedAt: stamp`; changed rows max(updatedAt, stamp).
 */
export function applyCellsWins(garden: GardenRef, bed: Bed, plantings: Planting[], cellsInput: unknown, stamp: string): Planting[] {
  const { width, height } = dims(bed);
  const paths = pathSet(bed);
  const rows = sanitizeCells(cellsInput).filter((r) => r.cellX < width && r.cellY < height && !paths.has(cellKey(r.cellX, r.cellY)));
  const rowAt = new Map<string, CellPlanting>();
  for (const r of rows) {
    const k = cellKey(r.cellX, r.cellY);
    if (!rowAt.has(k)) rowAt.set(k, r);
  }
  const covered = new Set<string>();
  let working = plantings.map((p) => {
    if (p.status !== "growing") return p;
    let changed = false;
    const keys = p.cells.filter((k) => {
      if (!usableKey(k, width, height, paths)) return true; // not this rule's business
      const row = rowAt.get(k);
      if (row && sameFields(p, row)) { covered.add(k); return true; }
      changed = true;
      return false;
    });
    return changed ? withFewerKeys(p, keys, maxStamp(p.updatedAt, stamp)) : p;
  });

  // Uncovered rows, in cells order, grouped by fields.
  const uncovered = groupRows([...rowAt.entries()].filter(([k]) => !covered.has(k)).map(([, r]) => r));
  const taken = new Set(working.map((p) => p.id));
  const appended: Planting[] = [];
  for (const { fields, keys } of uncovered) {
    const target = joinTarget(working, fields, undefined, undefined, bed);
    if (target) {
      const t = target;
      working = working.map((p) => (p === t ? { ...p, cells: [...p.cells, ...keys], updatedAt: maxStamp(p.updatedAt, stamp) } : p));
      continue;
    }
    const id = uniqueId(`pl-r-${garden.id}-${bed.id}-${fieldsHash(fields)}`, taken);
    taken.add(id);
    appended.push(growingFromFields(id, fields, keys, garden.season, "reconciled", stamp));
  }
  return [...working.filter((p) => p.cells.length > 0), ...appended];
}

/**
 * The new code hands over cells (PR 1's raw `updateBed({cells})` call sites):
 * always the cells-wins branch, whatever cellsSig says, with `stamp` = now.
 */
export function handOverCells(garden: GardenRef, bed: Bed, cells: unknown, stamp: string): Bed {
  const plantings = Array.isArray((bed as { plantings?: unknown }).plantings) ? bed.plantings : [];
  return withPlantings(bed, resolveDoubleClaims(applyCellsWins(garden, bed, plantings, cells, stamp)));
}

/**
 * Brings one bed into a consistent state (idempotent), §5.1 decision table:
 *  - `plantings` missing or not an array → grouped from cells;
 *  - `hashCells(cells) === cellsSig` → plantings authoritative;
 *  - otherwise an older writer touched cells → cells win for the growing layer.
 * Then double claims are resolved and cells/cellsSig re-derived.
 * `stamp` is EPOCH for foreign or older-build data.
 */
export function reconcileBed(garden: GardenRef, bed: Bed, stamp: string): Bed {
  const raw = (bed as { plantings?: unknown }).plantings;
  let plantings: Planting[];
  if (!Array.isArray(raw)) {
    plantings = groupCellsToPlantings(garden, bed);
  } else if (typeof bed.cellsSig === "string" && hashCells(sanitizeCells(bed.cells)) === bed.cellsSig) {
    plantings = raw as Planting[];
  } else {
    plantings = applyCellsWins(garden, bed, raw as Planting[], bed.cells, stamp);
  }
  return withPlantings(bed, resolveDoubleClaims(plantings));
}

// --- archives -----------------------------------------------------------------------------

/** The user's local calendar day of an ISO timestamp, or null when it is not one. */
export function localDay(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : format(d, "yyyy-MM-dd");
}

/**
 * Converts an archive (made by an older build, or before plantings existed)
 * into cleared history in the garden's live beds (§5.1). Idempotent: mapped
 * beds are skipped, existing ids are not created twice.
 */
export function archiveToHistory(archive: SeasonArchive, garden: Garden): { archive: SeasonArchive; garden: Garden } {
  if (archive.inHistory) return { archive, garden };
  const archiveDay = typeof archive.archivedAt === "string" ? localDay(archive.archivedAt) : null;
  if (!archiveDay) return { archive, garden };
  const archivedStamp = isIsoTimestamp(archive.archivedAt) ? archive.archivedAt : EPOCH;
  const season = typeof archive.season === "string" && SEASON_RE.test(archive.season) ? archive.season : "";
  const archivedBeds = (Array.isArray(archive.beds) ? archive.beds : []).filter(isRecord) as unknown as Bed[];
  const mapped = new Set(Array.isArray(archive.mappedBedIds) ? archive.mappedBedIds.filter((id) => typeof id === "string") : []);

  const beds = garden.beds.map((live) => {
    if (mapped.has(live.id)) return live;
    const archived = archivedBeds.find((b) => b.id === live.id);
    if (!archived) return live;
    mapped.add(live.id);
    let plantings = Array.isArray(live.plantings) ? [...live.plantings] : [];

    // 1. An older build archived a migrated bed: its growing plantings that are
    //    still growing here were cleared on the archive day.
    const converted: Planting[] = [];
    if (Array.isArray(archived.plantings)) {
      for (const ap of archived.plantings) {
        if (!isRecord(ap) || ap.status !== "growing" || typeof ap.id !== "string") continue;
        const i = plantings.findIndex((p) => p.id === ap.id && p.status === "growing");
        if (i < 0) continue;
        plantings[i] = { ...plantings[i], status: "cleared", clearedDate: archiveDay, updatedAt: archivedStamp };
        converted.push(ap as unknown as Planting);
      }
    }

    // 2. Archived cells not covered by step 1 become cleared blocks.
    const rows = sanitizeCells(archived.cells).filter((r) => {
      const k = cellKey(r.cellX, r.cellY);
      return !converted.some((p) => Array.isArray(p.cells) && p.cells.includes(k) && sameFields(p, r));
    });
    const taken = new Set(plantings.map((p) => p.id));
    for (const { fields, keys } of groupRows(rows)) {
      const base = `pl-a-${garden.id}-${live.id}-${season}-${h(fieldsHash(fields))}`;
      if (taken.has(base)) continue; // 3. idempotent
      const p: Planting = { id: base, ...cropFields(fields), cells: keys, status: "cleared", clearedDate: archiveDay, origin: "archive", updatedAt: EPOCH };
      if (fields.plantedDate) p.plannedDate = fields.plantedDate;
      else if (season) p.season = season;
      taken.add(base);
      plantings.push(p);
    }
    plantings = capPlantings(plantings);
    // cellsSig is left alone on purpose: reconcile still has to see an older build's cell edits.
    return { ...live, plantings };
  });

  const mappedBedIds = [...mapped];
  const allMapped = archivedBeds.every((b) => mapped.has(b.id));
  const nextArchive: SeasonArchive = { ...archive, mappedBedIds };
  if (allMapped) nextArchive.inHistory = true;
  return { archive: nextArchive, garden: { ...garden, beds } };
}

// --- normaliser ----------------------------------------------------------------------------

/** Untrusted gardens as objects with arrays where arrays belong; other fields are kept. */
function shapeGardens(gardens: unknown): Garden[] {
  if (!Array.isArray(gardens)) return [];
  return gardens.filter(isRecord).map((g) => {
    const beds = (Array.isArray(g.beds) ? g.beds : []).filter(isRecord).map((b) => {
      const bed = { ...b, cells: sanitizeCells(b.cells) } as unknown as Bed;
      if ("plantings" in b && !Array.isArray(b.plantings)) delete (bed as { plantings?: unknown }).plantings;
      return bed;
    });
    return { ...g, id: String(g.id ?? ""), season: typeof g.season === "string" ? g.season : String(g.season ?? ""), beds } as unknown as Garden;
  });
}

function shapeArchives(archives: unknown): SeasonArchive[] {
  if (!Array.isArray(archives)) return [];
  return archives.filter(isRecord).map((a) => ({ ...a, beds: Array.isArray(a.beds) ? a.beds : [] }) as unknown as SeasonArchive);
}

/**
 * Global planting id dedupe over both layers (design intercropping §3.3):
 * later occurrences become `${id}~${bedId}` (then ~2, ~3 …). Two passes:
 *  1. every main layer (`plantings`) in array order, exactly as before
 *     intercrops existed, so a main id is never renamed because of an intercrop;
 *  2. every intercrop layer in array order: duplicates of main ids or of each
 *     other are renamed.
 * Deterministic. Beds whose `plantings` is not an array and rows that are not
 * objects are left alone (the normaliser has shaped them; the load-time check
 * may meet raw data).
 * `cells` is not re-derived: normalizeGardens reconciles after it, the load-time
 * check through repairDuplicateIds.
 */
export function dedupeIds(gardens: Garden[]): Garden[] {
  const seen = new Set<string>();
  const unique = (p: Planting, bedId: string): Planting => {
    if (!isRecord(p)) return p;
    if (!seen.has(p.id)) { seen.add(p.id); return p; }
    let base = `${p.id}~${bedId}`;
    if (base.length > LIMITS.id - 4) base = `pl-d-${h(p.id, bedId)}`;
    const id = uniqueId(base, seen);
    seen.add(id);
    return { ...p, id };
  };
  // 1.
  const main = gardens.map((g) => ({
    ...g,
    beds: g.beds.map((b) => {
      if (!isRecord(b) || !Array.isArray(b.plantings)) return b;
      const plantings = b.plantings.map((p) => unique(p, b.id));
      return plantings.some((p, i) => p !== b.plantings[i]) ? { ...b, plantings } : b;
    }),
  }));
  // 2.
  return main.map((g) => {
    let changed = false;
    const beds = g.beds.map((b) => {
      const list = isRecord(b) ? bedIntercrops(b) : [];
      if (list.length === 0) return b;
      const intercrops = list.map((p) => unique(p, b.id));
      if (intercrops.every((p, i) => p === list[i])) return b;
      changed = true;
      return { ...b, intercrops };
    });
    return changed ? { ...g, beds } : g;
  });
}

/** Whether a planting id occurs twice in `gardens` (both layers, all gardens); a linear scan of untrusted data. */
export function hasDuplicatePlantingIds(gardens: unknown): boolean {
  if (!Array.isArray(gardens)) return false;
  const seen = new Set<unknown>();
  for (const g of gardens) {
    if (!isRecord(g) || !Array.isArray(g.beds)) continue;
    for (const b of g.beds) {
      if (!isRecord(b)) continue;
      for (const layer of [b.plantings, b.intercrops]) {
        if (!Array.isArray(layer)) continue;
        for (const p of layer) {
          if (!isRecord(p)) continue;
          if (seen.has(p.id)) return true;
          seen.add(p.id);
        }
      }
    }
  }
  return false;
}

/**
 * The load-time check (design intercropping §5.1): a same-version load is not
 * normalised, so duplicates an older build made (duplicateBed and
 * duplicateGarden copy an unknown `intercrops` field with its ids) would reach
 * plan tasks. Returns the gardens with dedupeIds applied, or null when no id
 * occurs twice. A bed whose main ids changed gets its projection re-derived when
 * it was current (an outdated one is left for the normaliser's reconcile).
 */
export function repairDuplicateIds(gardens: unknown): Garden[] | null {
  if (!hasDuplicatePlantingIds(gardens)) return null;
  // Only gardens with a beds array are deduped; anything else passes through unchanged, in place.
  const input = gardens as unknown[];
  const shaped = input.filter((g): g is Garden => isRecord(g) && Array.isArray(g.beds));
  const fixedOf = new Map(dedupeIds(shaped).map((g, i) => [shaped[i], g]));
  return input.map((raw) => {
    const g = fixedOf.get(raw as Garden);
    if (!g) return raw as Garden;
    const before = (raw as Garden).beds;
    if (!g.beds.some((b, bi) => isRecord(b) && b.plantings !== before[bi].plantings)) return g;
    return {
      ...g,
      beds: g.beds.map((b, bi) => {
        if (!isRecord(b) || b.plantings === before[bi].plantings || !Array.isArray(b.cells)) return b;
        return typeof b.cellsSig === "string" && hashCells(sanitizeCells(b.cells)) === b.cellsSig ? withPlantings(b, b.plantings) : b;
      }),
    };
  });
}

/**
 * An archive without the bed copies whose history lives in bed.plantings
 * (§5.2, PR 4). A copy is dropped only when its bed is mapped (`inHistory`
 * or in `mappedBedIds`) **and** still exists in the archive's garden among
 * `gardens`: that bed carries the history. Copies of beds deleted since (or
 * of a garden that is gone) are kept, as their history lives nowhere else.
 * An archive in history whose beds all live keeps only its header
 * (`beds: []`). Older builds see fewer (or no) beds, an empty season.
 */
export function stripArchive(archive: SeasonArchive, gardens: Garden[]): SeasonArchive {
  const beds = Array.isArray(archive.beds) ? archive.beds : [];
  if (beds.length === 0) return archive;
  const garden = gardens.find((g) => g.id === archive.gardenId);
  if (!garden) return archive;
  const live = new Set(garden.beds.map((b) => b.id));
  const mapped = new Set(Array.isArray(archive.mappedBedIds) ? archive.mappedBedIds : []);
  const kept = beds.filter((b) => !isRecord(b) || !live.has(b.id) || !(archive.inHistory || mapped.has(b.id)));
  return kept.length === beds.length ? archive : { ...archive, beds: kept };
}

/**
 * Normalises gardens and archives from any source (migration, import, sync,
 * templates, restore), §5.1:
 *  1. sanitise the bed's size and grid fields (sanitizeBedGrid), then its
 *     plantings; beds without plantings are grouped from their cells; then its
 *     intercrops (sanitizeIntercrops);
 *  2. global id dedupe over both layers (dedupeIds; repairs older builds'
 *     duplicateGarden/duplicateBed);
 *  3. archives without `inHistory` into history, by `archivedAt` ascending;
 *  4. reconcileBed(…, EPOCH) on every bed, including double claims;
 *  5. archives drop the bed copies whose history lives in a bed (stripArchive), unless
 *     `keepArchiveBeds` (mergeGardenStates' first pass over incoming data,
 *     which may still have to unmap and convert beds);
 *  6. the property map: sanitizeSite (hostile-input caps, placements of missing
 *     beds dropped) and siteRemovedAt (valid ISO, clamped to ≤ now + 1 day),
 *     docs/design/property-map.md §13. `now` (ms) is read once per call.
 * Deterministic, idempotent, never draws random ids. Archives keep their order.
 */
export function normalizeGardens(gardensInput: unknown, archivesInput: unknown, opts: { keepArchiveBeds?: boolean; now?: number } = {}): { gardens: Garden[]; archives: SeasonArchive[] } {
  const now = opts.now ?? Date.now();
  // 1.
  let gardens = shapeGardens(gardensInput).map((g) => ({
    ...g,
    beds: g.beds.map((raw) => {
      const b = sanitizeBedGrid(raw, now);
      return sanitizeIntercrops(g.id, Array.isArray((b as { plantings?: unknown }).plantings)
        ? sanitizePlantings(g.id, b)
        : withPlantings(b, groupCellsToPlantings(g, b)));
    }),
  }));
  // 2.
  gardens = dedupeIds(gardens);
  // 3.
  const archives = shapeArchives(archivesInput);
  const order = archives
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => !a.inHistory)
    .sort((x, y) => String(x.a.archivedAt ?? "").localeCompare(String(y.a.archivedAt ?? "")) || x.i - y.i);
  for (const { a, i } of order) {
    const gi = gardens.findIndex((g) => g.id === a.gardenId);
    if (gi < 0) continue;
    const r = archiveToHistory(a, gardens[gi]);
    archives[i] = r.archive;
    gardens[gi] = r.garden;
  }
  // 4.
  gardens = gardens.map((g) => ({ ...g, beds: g.beds.map((b) => reconcileBed(g, b, EPOCH)) }));
  // 6. (ahead of 5, which builds the result; stripArchive does not read sites)
  gardens = gardens.map((g) => withSanitizedSite(g, now));
  // 5.
  return { gardens, archives: opts.keepArchiveBeds ? archives : archives.map((a) => stripArchive(a, gardens)) };
}

/** Step 6 of normalizeGardens: the garden's site and site tombstone, sanitised (absent keys stay absent). */
function withSanitizedSite(g: Garden, now: number): Garden {
  if (!("site" in g) && !("siteRemovedAt" in g)) return g;
  const next: Garden = { ...g };
  const site = sanitizeSite(g.site, g, now);
  if (site) next.site = site;
  else delete next.site;
  const removedAt = sanitizeSiteRemovedAt(g.siteRemovedAt, now);
  if (removedAt) next.siteRemovedAt = removedAt;
  else delete next.siteRemovedAt;
  return next;
}

// --- runtime helpers for user actions --------------------------------------------------------

/** A random planting id for user actions; never used by the normaliser. */
export function newPlantingId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return `pl-${c.randomUUID()}`;
  // crypto.randomUUID needs a secure context (the Docker image on plain http is not one).
  let rand = "";
  for (let i = 0; i < 8; i++) rand += Math.floor(Math.random() * 36).toString(36);
  return `pl-${Date.now().toString(36)}-${rand}`;
}

/**
 * Splits `keys` off a planting: `kept` holds the remaining keys under the
 * original id (null when none remain), `split` the given keys in the
 * planting's order under `id` (null when none of them belong to it). The new
 * block copies the fields and takes over the original's predecessor.
 */
export function splitPlanting(p: Planting, keys: Iterable<CellKey>, id: string = newPlantingId(), stamp?: string): { kept: Planting | null; split: Planting | null } {
  const take = new Set(keys);
  const moved = p.cells.filter((k) => take.has(k));
  if (moved.length === 0) return { kept: p, split: null };
  const rest = p.cells.filter((k) => !take.has(k));
  const updatedAt = stamp ? maxStamp(p.updatedAt, stamp) : p.updatedAt;
  const split: Planting = { ...withFewerKeys(p, moved, updatedAt), id };
  if (p.successionOf === undefined) delete split.successionOf;
  return { kept: rest.length > 0 ? withFewerKeys(p, rest, updatedAt) : null, split };
}

/**
 * The plantings of a bed from a planner JSON file, for a freshly created bed
 * (`target`): sanitised, reconciled with the file's cells (a v1 file has cells
 * only), then given fresh ids so a re-import never collides with the garden it
 * came from. History and plans survive; `successionOf` follows the new ids.
 */
export function importedBedPlantings(garden: GardenRef, target: Bed, imported: unknown, stamp: string): Planting[] {
  const src = isRecord(imported) ? imported : {};
  let bed = { ...target, cells: sanitizeCells(src.cells), plantings: src.plantings } as Bed;
  if (typeof src.cellsSig === "string") bed.cellsSig = src.cellsSig;
  else delete bed.cellsSig;
  if (Array.isArray(src.plantings)) bed = sanitizePlantings(garden.id, bed);
  else delete (bed as { plantings?: unknown }).plantings;
  return withFreshIds(reconcileBed(garden, bed, stamp).plantings, stamp);
}

/**
 * The intercrops of a bed from a planner JSON file (design intercropping §4),
 * for the freshly created bed `target`: sanitised like any untrusted intercrops
 * (sanitizeIntercrops: the target's size and paths), then fresh ids with
 * `successionOf` following them within the layer. Never reconciled: intercrops
 * have no projection. A file without intercrops gives none.
 */
export function importedBedIntercrops(garden: GardenRef, target: Bed, imported: unknown, stamp: string): Planting[] {
  const src = isRecord(imported) ? imported : {};
  if (!("intercrops" in src)) return [];
  return withFreshIds(bedIntercrops(sanitizeIntercrops(garden.id, { ...target, intercrops: src.intercrops } as Bed)), stamp);
}

/** One layer with fresh ids (`successionOf` follows them, or is dropped) and `updatedAt` at least `stamp`. */
function withFreshIds(plantings: Planting[], stamp: string): Planting[] {
  const ids = new Map(plantings.map((p) => [p.id, newPlantingId()]));
  return plantings.map((p) => {
    const next: Planting = { ...p, id: ids.get(p.id)!, updatedAt: maxStamp(p.updatedAt, stamp) };
    if (p.successionOf !== undefined) {
      const mapped = ids.get(p.successionOf);
      if (mapped) next.successionOf = mapped;
      else delete next.successionOf;
    }
    return next;
  });
}

/**
 * Archives merge keyed by `gardenId-season` (archives have no id): the local
 * copy wins, `mappedBedIds` are unioned.
 */
export function mergeArchives(local: SeasonArchive[], incoming: SeasonArchive[]): SeasonArchive[] {
  const key = (a: SeasonArchive) => `${a.gardenId}-${a.season}`;
  const byKey = new Map(incoming.map((a) => [key(a), a]));
  const merged = local.map((a) => {
    const other = byKey.get(key(a));
    if (!other || !Array.isArray(other.mappedBedIds)) return a;
    const ids = [...new Set([...(a.mappedBedIds ?? []), ...other.mappedBedIds.filter((id) => typeof id === "string")])];
    return ids.length === (a.mappedBedIds?.length ?? 0) ? a : { ...a, mappedBedIds: ids };
  });
  const known = new Set(local.map(key));
  const added: SeasonArchive[] = [];
  for (const a of incoming) {
    if (known.has(key(a))) continue;
    known.add(key(a));
    added.push(a);
  }
  return [...merged, ...added];
}

// --- merge (sync both-changed, merge import) ------------------------------------------------

/**
 * Which copy of a planting on both sides a merge takes: the remote one when its
 * `updatedAt` is newer, the local one otherwise (also on a tie). mergePlantings
 * and the grid rule (mergeBedGrid) both decide with it.
 */
function takesRemote(local: Planting, remote: Planting): boolean {
  return remote.updatedAt > local.updatedAt;
}

/** The winner of a merge with the tombstones of both sides (sorted, capped); the winner itself when the loser adds none. */
function withDismissedUnion(winner: Planting, a: Planting, b: Planting): Planting {
  const union = [...new Set([...(a.dismissedTasks ?? []), ...(b.dismissedTasks ?? [])])].sort().slice(0, LIMITS.dismissedTasks);
  const own = winner.dismissedTasks ?? [];
  // Nothing new from the loser: the winner stays as it is (no needless new object).
  if (union.length === own.length && union.every((k) => own.includes(k))) return winner;
  return { ...winner, dismissedTasks: union };
}

/**
 * Plantings of one bed from two sides (§5.3): union by id; on an id on both
 * sides the newer `updatedAt` wins, the local copy on a tie. Plan task
 * tombstones (dismissedTasks) are unioned whichever side wins: a task deleted
 * on either device stays deleted (sorted, capped at LIMITS.dismissedTasks). Local order
 * first (winners keep the local position), remote-only rows appended in
 * remote order. Double claims are left to resolveDoubleClaims.
 */
export function mergePlantings(local: Planting[], remote: Planting[]): Planting[] {
  const remoteById = new Map(remote.map((p) => [p.id, p]));
  const localIds = new Set(local.map((p) => p.id));
  const merged = local.map((p) => {
    const other = remoteById.get(p.id);
    if (!other) return p;
    return withDismissedUnion(takesRemote(p, other) ? other : p, p, other);
  });
  return [...merged, ...remote.filter((p) => !localIds.has(p.id))];
}

/** The fields that make a bed's grid; the newer `gridUpdatedAt` wins them as one unit in a merge. */
const GRID_UNIT = ["layout", "cellSizeCm", "width", "height", "paths", "gridUpdatedAt"] as const;

/**
 * A bed's trellis from untrusted input: a fresh `{ edge, updatedAt }` (edge null = removed, kept for sync), the
 * stamp clamped to at most `now` + 1 day, or undefined.
 */
function sanitizeTrellis(value: unknown, now: number): Bed["trellis"] {
  if (!isRecord(value) || (value.edge !== null && !isTrellisEdge(value.edge))) return undefined;
  const updatedAt = clampedStamp(value.updatedAt, now);
  return updatedAt === undefined ? undefined : { edge: value.edge, updatedAt };
}

function gridStamp(bed: Bed): string {
  return isIsoTimestamp(bed.gridUpdatedAt) ? bed.gridUpdatedAt : EPOCH;
}

/** The planting with `grownAs` set to `value` (removed when undefined or not cleared). */
function withGrownAs(p: Planting, value: Planting["grownAs"]): Planting {
  if (p.status === "cleared" && value !== undefined) return p.grownAs === value ? p : { ...p, grownAs: value };
  if (p.grownAs === undefined) return p;
  const { grownAs: _g, ...rest } = p;
  void _g;
  return rest;
}

/**
 * The grid rule of a merge (design plant-counts §6.3), for a bed on both sides
 * whose `gridUpdatedAt` differ (absent = EPOCH); null when they are equal, so
 * the global cell size never takes part and beds whose grid never changed merge
 * as before. `merged` is mergePlantings(local, remote).
 *  1. The newer side wins the grid unit (GRID_UNIT); name, type and the other
 *     bed fields stay local.
 *  2. Layouts differ: every planting whose chosen copy came from the older side
 *     takes the winning copy's `grownAs` when the winner has that id, or, when
 *     it is only on the older side and cleared without `grownAs`, the older
 *     bed's layout. `updatedAt` is kept; no keys change, no count is written.
 *  3. Effective cell sizes differ (the size race): every planting whose chosen
 *     copy came from the older side takes the winning copy's keys and count
 *     when the winner has that id (the winner converted it already); otherwise
 *     its keys are converted once by overlap (overlapKeys) and it gets an
 *     explicit count equal to its plant number on the older grid.
 * Steps 2 and 3 run on each layer with that layer's copies (`mergedIntercrops`
 * is mergePlantings over both sides' intercrops, design intercropping §5.2).
 * Deterministic: both devices see the same copies and the same winner.
 */
function mergeBedGrid(
  local: Bed, remote: Bed, merged: Planting[], mergedIntercrops: Planting[], gridCellSizeCm: number, plantMap?: ReadonlyMap<string, Plant>,
): { bed: Bed; plantings: Planting[]; intercrops: Planting[] } | null {
  const localStamp = gridStamp(local);
  const remoteStamp = gridStamp(remote);
  if (localStamp === remoteStamp) return null;
  const winner = remoteStamp > localStamp ? remote : local;
  const older = winner === remote ? local : remote;

  // 1.
  const bed = { ...local } as Record<string, unknown>;
  for (const k of GRID_UNIT) {
    if (winner[k] !== undefined) bed[k] = winner[k];
    else delete bed[k];
  }

  const layoutChanged = bedLayout(winner) !== bedLayout(older);
  const fromCm = bedCellCm(older, gridCellSizeCm);
  const toCm = bedCellCm(winner, gridCellSizeCm);
  const sizeChanged = fromCm !== toCm;
  if (!layoutChanged && !sizeChanged) return { bed: bed as unknown as Bed, plantings: merged, intercrops: mergedIntercrops };

  const olderLayout = bedLayout(older);
  // One layer: `list` merged from `winnerList` and `olderList` (the same layer of each side).
  const convert = (list: Planting[], winnerList: Planting[], olderList: Planting[]): Planting[] => {
    if (list.length === 0) return list;
    const winnerById = new Map(winnerList.map((p) => [p.id, p]));
    const olderById = new Map(olderList.map((p) => [p.id, p]));
    // Whether mergePlantings took the older side's copy (same choice, takesRemote).
    const fromOlder = (id: string): boolean => {
      const o = olderById.get(id);
      if (!o) return false;
      const w = winnerById.get(id);
      if (!w) return true;
      return older === remote ? takesRemote(w, o) : !takesRemote(o, w);
    };
    const plantings = list.map((p) => {
      if (!fromOlder(p.id)) return p;
      const w = winnerById.get(p.id);
      let next = p;
      // 2.
      if (layoutChanged) {
        if (w) next = withGrownAs(next, w.grownAs);
        else if (next.status === "cleared" && next.grownAs === undefined) next = { ...next, grownAs: olderLayout };
      }
      // 3.
      if (sizeChanged) {
        if (w) {
          next = { ...next, cells: [...w.cells] };
          if (w.count !== undefined) next.count = w.count;
          else delete next.count;
          // One plant across squares goes with the winner's keys and count (design plant-counts §7.2).
          if (w.onePlant) next.onePlant = true;
          else delete next.onePlant;
          if (w.rowDirection !== undefined) next.rowDirection = w.rowDirection;
          else delete next.rowDirection;
        } else {
          const keys = overlapKeys(p.cells, fromCm, toCm);
          const plants = plantsInPlanting(p, plantMap?.get(p.plantId), older, gridCellSizeCm);
          next = { ...next, cells: keys };
          if (keys.length > 0) {
            next.count = {
              plants: Math.min(LIMITS.countPlants, Math.max(1, plants)),
              cells: Math.min(LIMITS.countCells, keys.length),
              plantId: p.plantId,
            };
          }
        }
      }
      return next;
    });
    return plantings.filter((p) => p.cells.length > 0);
  };
  return {
    bed: bed as unknown as Bed,
    plantings: convert(merged, winner.plantings, older.plantings),
    intercrops: convert(mergedIntercrops, bedIntercrops(winner), bedIntercrops(older)),
  };
}

/**
 * A garden present on both sides (§5.3), both normalised:
 *  1. garden fields: local wins;
 *  2. beds: union by id; for a bed on both sides the bed fields (name, size,
 *     paths, environment …) are local, beds on one side only are kept — except
 *     the grid (layout, cell size, size, paths) of a bed whose grid changed
 *     since, which the newer `gridUpdatedAt` wins (mergeBedGrid), and the
 *     `trellis`, which the newer `updatedAt` wins (a null edge is a removal
 *     that wins the same way; on a tie the local one stays);
 *  3. plantings of a bed on both sides: mergePlantings (then the grid rule);
 *  4. the bed's size and paths re-filter growing and planned keys (history keeps them);
 *  5. resolveDoubleClaims with the local planting ids preferred, then withPlantings.
 *     Intercrops of a bed on both sides: mergePlantings as in 3 (the grid rule on
 *     their own copies), fitted to the merged bed by withIntercrops; never
 *     claim-resolved (design intercropping §5.2). Older builds keep their local
 *     copy instead; the adopt union in useBackendSync closes that.
 *  6. the property map: mergeSanitizedSites (per object, newer updatedAt, tombstones,
 *     site tombstone; docs/design/property-map.md §15.2) against the merged beds.
 *     Both sites are taken as sanitised (no re-sanitising); the caller normalises
 *     the result, which applies the hostile-input caps (mergeGardenStates does).
 * `gridCellSizeCm` (the device's global cell size) and `plantMap` are only read
 * by the grid rule's size race. Deterministic and never draws random ids.
 * Deletions do not propagate: a bed or plan deleted on one side and present on
 * the other comes back (a union, like mergeById); the normal actions (skip,
 * clear, end season) are status changes and merge correctly by updatedAt.
 */
export function mergeGarden(local: Garden, remote: Garden, now = Date.now(), gridCellSizeCm = DEFAULT_METRIC_GRID_CM, plantMap?: ReadonlyMap<string, Plant>): Garden {
  const remoteBeds = new Map(remote.beds.map((b) => [b.id, b]));
  const localBedIds = new Set(local.beds.map((b) => b.id));
  const beds = local.beds.map((bed) => {
    const other = remoteBeds.get(bed.id);
    if (!other || !Array.isArray(bed.plantings)) return bed;
    const plantings = mergePlantings(bed.plantings, other.plantings);
    const intercrops = mergePlantings(bedIntercrops(bed), bedIntercrops(other));
    const grid = mergeBedGrid(bed, other, plantings, intercrops, gridCellSizeCm, plantMap);
    const trellis = sanitizeTrellis(other.trellis, now);
    const current = grid ? grid.bed : bed;
    const target = trellis && trellis.updatedAt > (sanitizeTrellis(bed.trellis, now)?.updatedAt ?? EPOCH)
      ? { ...current, trellis }
      : current;
    const merged = fitToBed(target, grid ? grid.plantings : plantings);
    const out = withPlantings(target, resolveDoubleClaims(merged, bed.plantings.map((p) => p.id)));
    return withIntercrops(out, grid ? grid.intercrops : intercrops);
  });
  const mergedBeds = [...beds, ...remote.beds.filter((b) => !localBedIds.has(b.id))];
  const merged: Garden = { ...local, beds: mergedBeds };
  if (local.site === undefined && remote.site === undefined && local.siteRemovedAt === undefined && remote.siteRemovedAt === undefined) return merged;
  const side = mergeSanitizedSites(
    { site: local.site, siteRemovedAt: local.siteRemovedAt },
    { site: remote.site, siteRemovedAt: remote.siteRemovedAt },
    new Set(mergedBeds.map((b) => b.id)),
    now,
  );
  if (side.site) merged.site = side.site;
  else delete merged.site;
  if (side.siteRemovedAt) merged.siteRemovedAt = side.siteRemovedAt;
  else delete merged.siteRemovedAt;
  return merged;
}

/**
 * Incoming archives the local side does not have yet, whose history (inHistory
 * or mappedBedIds) lives in incoming beds that will not arrive: a bed that
 * exists locally but is missing from the incoming garden (or the whole garden
 * is missing) is unmapped again, so normalizeGardens converts that bed's
 * archived cells into local history instead of the season vanishing.
 * Beds present on the incoming side bring their history through mergeGarden.
 * `incomingGardens` undefined = the incoming side carries no gardens at all.
 */
export function keepIncomingHistory(
  incomingArchives: SeasonArchive[],
  incomingGardens: Garden[] | undefined,
  local: { gardens: Garden[]; archives: SeasonArchive[] },
): SeasonArchive[] {
  if (!incomingGardens) return incomingArchives;
  const key = (a: SeasonArchive) => `${a.gardenId}-${a.season}`;
  const known = new Set(local.archives.map(key));
  return incomingArchives.map((a) => {
    if (known.has(key(a)) || !Array.isArray(a.mappedBedIds) || a.mappedBedIds.length === 0) return a;
    const localGarden = local.gardens.find((g) => g.id === a.gardenId);
    if (!localGarden) return a;
    const incomingBeds = new Set(incomingGardens.find((g) => g.id === a.gardenId)?.beds.map((b) => b.id) ?? []);
    const localBeds = new Set(localGarden.beds.map((b) => b.id));
    const mapped = a.mappedBedIds.filter((id) => incomingBeds.has(id) || !localBeds.has(id));
    if (mapped.length === a.mappedBedIds.length) return a;
    const { inHistory: _h, ...rest } = a;
    void _h;
    return { ...rest, mappedBedIds: mapped };
  });
}

/**
 * Local gardens and archives merged with incoming ones (sync both-changed,
 * merge import): incoming data is normalised, gardens on both sides go
 * through mergeGarden, new ones are added, archives merge by gardenId-season
 * (mergeArchives) and the result is normalised once more, so archives map
 * into the merged gardens. `incoming.gardens` undefined leaves gardens alone.
 * One merge uses one clock value `now` (ms) for both normalisations and every site merge.
 * `gridCellSizeCm` and `plantMap` are this device's, for mergeGarden's grid rule.
 */
export function mergeGardenStates(
  local: { gardens: Garden[]; archives: SeasonArchive[] },
  incoming: { gardens?: unknown; archives?: unknown },
  now = Date.now(),
  gridCellSizeCm = DEFAULT_METRIC_GRID_CM,
  plantMap?: ReadonlyMap<string, Plant>,
): { gardens: Garden[]; archives: SeasonArchive[] } {
  // Incoming archives are converted into the incoming gardens first: an older
  // build that archived on the other side cleared its crops there, with the
  // archive time as updatedAt, so they win over the local growing rows.
  const normalized = normalizeGardens(incoming.gardens ?? [], incoming.archives ?? [], { keepArchiveBeds: true, now });
  const incomingGardens = incoming.gardens === undefined ? undefined : normalized.gardens;
  const incomingArchives = normalized.archives;
  let gardens = local.gardens;
  if (incomingGardens) {
    const byId = new Map(incomingGardens.map((g) => [g.id, g]));
    const localIds = new Set(local.gardens.map((g) => g.id));
    gardens = [
      ...local.gardens.map((g) => {
        const other = byId.get(g.id);
        return other ? mergeGarden(g, other, now, gridCellSizeCm, plantMap) : g;
      }),
      ...incomingGardens.filter((g) => !localIds.has(g.id)),
    ];
  }
  const archives = mergeArchives(local.archives, keepIncomingHistory(incomingArchives, incomingGardens, local));
  return normalizeGardens(gardens, archives, { now });
}
