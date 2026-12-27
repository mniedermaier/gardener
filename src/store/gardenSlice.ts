import type { StateCreator } from "zustand";
import { addDays, format } from "date-fns";
import type { Garden, Bed, CellPlanting, GrownAs, Planting, SeasonArchive } from "@/types/garden";
import type { Plant } from "@/types/plant";
import {
  canonicalKey, cellKey, cropFields as fieldsOf, fitToBed, handOverCells, isIsoDay, joinTarget, LIMITS, newPlantingId, normalizeGardens,
  resolveDoubleClaims, sameFields, sanitizeBedGrid, sanitizeCells, splitPlanting, withPlantings, type CropFields,
} from "@/lib/plantings";
import {
  apportion, bedCellCm, bedLayout, centreKeys, countAtRowWidth, effectiveCount, freeBedRefusal, isGrownAs, intercropPlants, isRowDirection, isSquareFootprint, metresToCells, plantsInPlanting, rowShape, usableKeyCount, sanitizeCellSize, withCount, type FreeBedRefusal,
} from "@/lib/plantCounts";
import { plantMapOf } from "@/lib/plantCatalog";
import { FREE_PLANTING_KEYS, isRectangle, splitIntoRects, rectKeys } from "@/lib/freeBeds";
import { emitFreeBedNotice, type FreeBedNotice } from "./freeBedNotices";
import { DEFAULT_METRIC_GRID_CM } from "./settingsSlice";
import { toDate, toISODate } from "@/lib/format";
import { clampToToday, clearBedPlantings, clearInPlantings, endGardenSeason, promoteInPlantings, turnIntoPlanInPlantings } from "@/lib/lifecycle";
import { seasonOf } from "@/lib/occupancy";
import { allPlantings, bedIntercrops, findPlanting, layerOf, refitIntercrops, withIntercrops, withLayer, withLayers } from "@/lib/layers";
import { AISLE_CM, bedFootprintCm, bedObjectId, clampCoord, cloneSite, exceedsLimits } from "@/lib/site";
import type { SiteBedObject, SiteLayer } from "@/types/site";

/** A new plan (status "planned"; promotePlanting puts it into the ground). */
export interface NewPlan {
  plantId: string;
  cells: string[];
  /** ISO day the crop goes into the bed. */
  plannedDate: string;
  variety?: string;
  notes?: string;
  method?: Planting["method"];
  /** The planting this one follows in the same cells. */
  successionOf?: string;
  /** One plant across the requested rectangle in a square bed. */
  onePlant?: true;
}

/**
 * Fields of a planting the planner may edit in place. `count` is the
 * planting's total number of plants (null: the layout's default); it is
 * stored as a density over the current keys (lib/plantCounts.ts withCount).
 */
export type PlantingUpdate = Partial<Pick<Planting, "variety" | "notes" | "plannedDate" | "plantedDate" | "method" | "rowDirection">> & {
  count?: number | null;
  /** null: no longer one plant across its squares ("Count per square"); a count edit does the same. */
  onePlant?: null;
};

/** A growing planting placed as a rectangle. */
export interface NewGrowing {
  plantId: string;
  /** The rectangle's keys: usable, free of growing crops, at most FREE_PLANTING_KEYS. */
  cells: string[];
  /** ISO day it went in (default: none, like a template). */
  plantedDate?: string;
  /** One plant across the requested rectangle in a square bed. */
  onePlant?: true;
}

/** The grid a bed gets from setBedGrid (design plant-counts §3.6). */
export interface BedGridUpdate {
  layout: GrownAs;
  /** Side of one cell in cm, 10..100. */
  cellSizeCm: number;
  /** The bed's size in metres; only read when the cell size changes (an empty bed). */
  widthM: number;
  heightM: number;
}

/**
 * What setBedGrid did: "ok"; "unchanged" (same layout and explicit size);
 * "missing" (no such bed); "invalid" (layout, cell size or metres out of range);
 * "sizeLocked" (a new cell size on a bed with plantings); "tooLarge" / "budget"
 * (a free bed above its cell cap or byte budget). Nothing is written unless "ok".
 */
export type BedGridResult = "ok" | "unchanged" | "missing" | "invalid" | "sizeLocked" | FreeBedRefusal;

/**
 * Bed fields only setBedGrid changes: updateBed drops them. addBed accepts them
 * (garden files carry them) and sanitises them with sanitizeBedGrid.
 */
type GridField = "layout" | "cellSizeCm" | "gridUpdatedAt";

/** What setPlantingKeys did. */
export type PlantingKeysResult = "ok" | "unchanged" | "invalid" | "intercropFull" | FreeBedRefusal;

/**
 * Beds keep their plantings (lib/plantings.ts) as the source of truth; every
 * action below writes through withPlantings, so `cells` is always the derived
 * projection and `cellsSig` its signature. Actions on one planting by id find
 * its layer (lib/layers.ts findPlanting) and run the same rule on it; the
 * intercrop layer is written through withIntercrops and never claim-resolved
 * (docs/design/intercropping.md §4).
 */
export interface GardenSlice {
  gardens: Garden[];
  activeGardenId: string | null;
  addGarden: (name: string) => string;
  deleteGarden: (id: string) => void;
  setActiveGarden: (id: string | null) => void;
  /** Returns the new bed's id, or null when the garden does not exist (nothing is written). */
  addBed: (gardenId: string, bed: Omit<Bed, "id" | "cells" | "plantings" | "cellsSig">) => string | null;
  /**
   * A `cells` key hands the cells over (PR 1 call sites); they are reconciled into plantings.
   * Grid fields (layout, cellSizeCm, gridUpdatedAt) are ignored: setBedGrid owns them.
   * Width and height are capped (sanitizeBedGrid); a free bed resized past its cell cap
   * or byte budget stays unchanged.
   */
  updateBed: (gardenId: string, bedId: string, updates: Partial<Omit<Bed, "id" | "plantings" | "cellsSig" | "replaces" | GridField>>) => void;
  /**
   * Changes a bed's layout and cell size (design plant-counts §3.6):
   *  - a new effective cell size only on a bed without any planting ("sizeLocked"
   *    otherwise); width and height then follow from the metres and paths are
   *    carried over by the centre rule;
   *  - at the same size only the layout changes: keys, width, height and paths
   *    stay, and cleared plantings without `grownAs` keep the old layout's
   *    reading (`grownAs`, `updatedAt` unchanged); growing and planned ones take
   *    the new layout's default;
   *  - always writes an explicit `cellSizeCm` and stamps `gridUpdatedAt = now`.
   */
  setBedGrid: (gardenId: string, bedId: string, grid: BedGridUpdate, now?: string) => BedGridResult;
  /** Also removes the bed's placement on the map (no tombstone: the bed itself is gone). */
  deleteBed: (gardenId: string, bedId: string) => void;
  setCell: (gardenId: string, bedId: string, cell: CellPlanting) => void;
  updateCell: (gardenId: string, bedId: string, cellX: number, cellY: number, updates: Partial<CellPlanting>) => void;
  removeCell: (gardenId: string, bedId: string, cellX: number, cellY: number) => void;
  /**
   * "This square only" (design plant-counts §7.2): the growing planting on the
   * cell gives that key to a new planting with the same fields and plant density.
   * Returns the id of the planting that now holds the key alone (the same id when
   * it already did), or null when no growing planting holds it.
   */
  splitCell: (gardenId: string, bedId: string, cellX: number, cellY: number) => string | null;
  togglePath: (gardenId: string, bedId: string, cellX: number, cellY: number) => void;
  /**
   * Copies a garden (beds with growing and planned crops, and by default its
   * map with the bed placements remapped). `siteCopied` is false when the
   * garden had no map, `withSite` is false, or the copy would cross a map
   * size limit (the copy then has no map, never a partial one). `refused`: nothing
   * was copied, because its free beds would cross their byte budget (§4.2).
   */
  duplicateGarden: (gardenId: string, opts?: { withSite?: boolean }) => { id: string; siteCopied: boolean; refused?: FreeBedNotice };
  /**
   * The copy is placed beside the original on the map when the original is placed.
   * False when nothing was copied: no such bed, or a free-bed copy over the byte
   * budget (design plant-counts §4.2; a notice tells the user).
   */
  duplicateBed: (gardenId: string, bedId: string) => boolean;
  /**
   * Undo for deleteBed: puts the bed (same id) back at its old position, and
   * its map placement (captured before the delete) when the bed has none.
   * Insert-only, so it stays unguarded.
   */
  restoreBed: (gardenId: string, bed: Bed, index: number, placement?: SiteBedObject) => void;
  /** Undo for deleteGarden: puts the garden (same id) back and selects it. */
  restoreGarden: (garden: Garden, index: number) => void;
  /**
   * Replaces a bed's plantings (undo snapshots, garden files); cells are re-derived.
   * `intercrops` replaces the intercrop layer too (fitted, never claim-resolved);
   * undefined leaves it as it is.
   */
  setBedPlantings: (gardenId: string, bedId: string, plantings: Planting[], intercrops?: Planting[]) => void;
  /** Replaces a garden by id (garden-level undo snapshots); every bed is re-derived. */
  replaceGarden: (garden: Garden) => void;
  /**
   * Adds a plan (status "planned") with a fresh id and returns that id, or null
   * when nothing could be planned (unknown bed, no usable key, invalid date).
   * `extend`: the id of the plan the previous tap created; when it is still a
   * plan of the same crop, variety and day, the keys join that block instead.
   * Never touches growing plantings, so `cells` stays unchanged.
   */
  addPlanting: (gardenId: string, bedId: string, plan: NewPlan, opts?: { extend?: string }) => string | null;
  /**
   * A new intercrop (design intercropping §4): a plan (`plannedDate`) or a growing
   * crop (NewGrowing, optional `plantedDate`) on the usable keys of `cells`, which may
   * overlap anything. Returns its id, or null when nothing was written: no usable key,
   * an invalid crop or day, more than FREE_PLANTING_KEYS keys in a free bed, a key
   * that would carry more than LIMITS.intercropsPerKey growing intercrops, a full
   * layer (LIMITS.intercropsPerBed), or the free-bed byte budget.
   */
  addIntercrop: (gardenId: string, bedId: string, plan: NewPlan | NewGrowing) => string | null;
  /**
   * "Remove from this cell" on an intercrop (design intercropping §8.1): the key is
   * split off the growing or planned intercrop and removed; an intercrop left without
   * keys is deleted like deletePlanting. Main plantings are never touched.
   */
  removeIntercropKey: (gardenId: string, bedId: string, id: string, key: string) => void;
  /**
   * "This square only" on an intercrop (design plant-counts §7.2, intercropping §8.1):
   * the key is split off the growing or planned intercrop into a new intercrop of
   * its own, like splitCell does for main crops. Returns the id of the planting now
   * on the key (the intercrop itself when the key was its only one), or null.
   */
  splitIntercropKey: (gardenId: string, bedId: string, id: string, key: string) => string | null;
  /**
   * Edits a planting's fields; plannedDate only on plans, plantedDate only on growing
   * plantings (the free-bed inspector edits whole plantings). undefined clears
   * variety/notes/method/plantedDate.
   */
  updatePlanting: (gardenId: string, bedId: string, id: string, updates: PlantingUpdate) => void;
  /**
   * A new growing planting on exactly these keys,
   * never joined to another planting. Returns its id, or null when nothing was written
   * (a key outside the bed, on a path or under a growing crop, more than
   * FREE_PLANTING_KEYS keys, an invalid day, or the bed's byte budget).
   */
  placePlanting: (gardenId: string, bedId: string, planting: NewGrowing) => string | null;
  /**
   * Free beds (design plant-counts §7.3, the editor): moves or resizes a growing or
   * planned planting to exactly these keys, keeping its id, fields and count density
   * (so the plants follow the area, §3.2; in a row its length). `turned`: a rotation by
   * 90°, which turns the row direction with the keys. Every key must be usable and, for a growing
   * planting, free of other growing crops; at most FREE_PLANTING_KEYS keys. An
   * intercrop (design intercropping §8.2) may overlap anything, but a growing one is
   * refused with "intercropFull" where a key already holds LIMITS.intercropsPerKey other
   * growing intercrops. Returns "ok", "unchanged", "invalid" (nothing written),
   * "intercropFull", or the free-bed refusal ("budget", "tooLarge"; the store's notice toasts it).
   */
  setPlantingKeys: (gardenId: string, bedId: string, id: string, keys: string[], opts?: { turned?: boolean }) => PlantingKeysResult;
  /**
   * Free beds: a planting that is not one rectangle split into rectangles
   * (splitIntoRects), each a planting with the same fields and count density, in the
   * planting's own layer; the top-left one keeps the id. A row (`rowDirection`) of such a
   * shape counts by the area rule, so its parts are no rows: they drop the direction and
   * each carries its share of the total as a count (apportion; an intercrop by its usable
   * keys, without paths), which keeps the total. (A
   * planting that is one rectangle is never split here.) Returns the ids in order, or
   * null when nothing changed.
   */
  splitPlantingIntoRects: (gardenId: string, bedId: string, id: string) => string[] | null;
  /** Deletes a planting; plantings that followed it take over its predecessor. */
  deletePlanting: (gardenId: string, bedId: string, id: string) => void;
  /** Moves a plan by `days` (default one week). */
  postponePlanting: (gardenId: string, bedId: string, id: string, days?: number) => void;
  /** Skips a plan: cleared on `date` (default today) without a plantedDate; it stays as history. */
  skipPlanting: (gardenId: string, bedId: string, id: string, date?: string) => void;
  /**
   * "Mark planted" (design §4.4): plan `id` becomes growing, planted on `date`
   * (default today, never after it). `keys` promotes only those cells (the
   * block splits; the rest stays planned under the original id). Growing
   * crops on the promoted cells are cleared on that day: the caller confirms
   * that first (lib/lifecycle.ts occupantsOf). Returns the id of the growing
   * planting, or null when nothing was promoted.
   */
  promotePlanting: (gardenId: string, bedId: string, id: string, date?: string, keys?: string[]) => string | null;
  /**
   * Clear (harvest finished): growing planting `id` goes into history on
   * `date` (default today, never after it, never before it went in). `keys`
   * clears only those cells (the block splits). Remove (removeCell) deletes instead.
   */
  clearPlanting: (gardenId: string, bedId: string, id: string, date?: string, keys?: string[]) => void;
  /**
   * Clear bed: every growing crop into history on `date` (default today) in
   * one write. Crops with a future planting day stay (turn into plan instead).
   */
  clearBed: (gardenId: string, bedId: string, date?: string) => void;
  /** A growing crop entered with a future planting day back into a plan for that day (legacy data). */
  turnIntoPlan: (gardenId: string, bedId: string, id: string) => void;
  /**
   * Ends the garden's season (replaces archiveSeason): the growing plantings
   * in `clearIds` are cleared into history on `date` (default today), the
   * rest stays; `garden.season` becomes the season after today's (never
   * lower, so ending twice does not climb). No archive is written. Undo is
   * a garden snapshot (replaceGarden).
   */
  endSeason: (gardenId: string, clearIds: string[], date?: string) => void;
  /**
   * Records (or lifts) tombstones of deleted plan tasks on their plantings
   * (Planting.dismissedTasks; `suffix` = "<kind>:<n>"), so generation does
   * not bring the tasks back (lib/planTasks.ts). Any number in one write.
   */
  setPlanTasksDismissed: (entries: PlanTaskTombstone[], dismissed: boolean) => void;
}

/** Where a plan task's tombstone goes (Planting.dismissedTasks). */
export interface PlanTaskTombstone {
  gardenId: string;
  bedId: string;
  plantingId: string;
  /** "<kind>:<n>" */
  suffix: string;
}

let nextId = Date.now();
const genId = () => String(nextId++);
const SEASON_RE = /^\d{4}$/;

type Fields = CropFields;

/** Removes a key from the plantings of these statuses that hold it; emptied plantings are deleted. */
function withoutKey(plantings: Planting[], key: string, now: string, statuses: ReadonlyArray<Planting["status"]> = ["growing"]): Planting[] {
  const out: Planting[] = [];
  for (const p of plantings) {
    if (!statuses.includes(p.status) || !p.cells.includes(key)) { out.push(p); continue; }
    const cells = p.cells.filter((k) => k !== key);
    if (cells.length > 0) out.push({ ...p, cells, updatedAt: now });
  }
  return out;
}

/**
 * Sets the crop fields of a planting, keeping plannedDate/season consistent with plantedDate.
 * A plant count belongs to its crop: it is dropped when the crop changes.
 */
function applyFields(p: Planting, fields: Fields, season: string, now: string): Planting {
  const next: Planting = { ...p, plantId: fields.plantId, updatedAt: now };
  if (fields.plantId !== p.plantId) delete next.count;
  for (const k of ["variety", "plantedDate", "notes"] as const) {
    if (fields[k] === undefined) delete next[k];
    else next[k] = fields[k];
  }
  if (next.status === "growing" && (p.plannedDate === undefined || p.plannedDate === p.plantedDate)) {
    if (next.plantedDate) next.plannedDate = next.plantedDate;
    else delete next.plannedDate;
  }
  if (next.plantedDate) delete next.season;
  else if (!next.season && SEASON_RE.test(season)) next.season = season;
  return next;
}

/** A new growing planting from a user action. */
function newGrowing(fields: Fields, keys: string[], season: string, now: string): Planting {
  const p: Planting = { id: newPlantingId(), ...fields, cells: keys, status: "growing", updatedAt: now };
  if (fields.plantedDate) p.plannedDate = fields.plantedDate;
  else if (SEASON_RE.test(season)) p.season = season;
  return p;
}

/** Growing + planned plantings with fresh ids, for a duplicate (history stays with the original). */
function copyPlantings(plantings: Planting[], now: string): Planting[] {
  const kept = plantings.filter((p) => p.status !== "cleared");
  const ids = new Map(kept.map((p) => [p.id, newPlantingId()]));
  return kept.map((p) => {
    const copy: Planting = { ...p, id: ids.get(p.id)!, cells: [...p.cells], updatedAt: now };
    delete copy.grownAs;
    if (p.successionOf !== undefined) {
      const mapped = ids.get(p.successionOf);
      if (mapped) copy.successionOf = mapped;
      else delete copy.successionOf;
    }
    return copy;
  });
}

/** A copy of a bed: both layers through copyPlantings (fresh ids, no history). */
function cloneBed(source: Bed, overrides: Partial<Bed>, now: string): Bed {
  // A copy replaces nothing (duplicateGarden maps the links onto its own copies).
  const { plantings, cellsSig: _sig, cells: _cells, intercrops: _ic, replaces: _r, ...rest } = source;
  void _sig; void _cells; void _ic; void _r;
  const base = { ...JSON.parse(JSON.stringify(rest)), ...overrides, cells: [], plantings: [] } as Bed;
  return withLayers(base, copyPlantings(plantings ?? [], now), copyPlantings(bedIntercrops(source), now));
}

/** Usable, unique, canonical keys of a bed. */
function planKeys(bed: Bed, keys: unknown[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const key = canonicalKey(k);
    if (key && !out.includes(key)) out.push(key);
  }
  return fitToBed(bed, [{ id: "", plantId: "", cells: out, status: "planned", updatedAt: "" }])[0]?.cells ?? [];
}

/** A one-plant rectangle (plant-counts §7.2): a square bed, every requested key usable, one rectangle. */
function validSquareFootprint(bed: Bed, keys: string[], requested: string[]): boolean {
  return bedLayout(bed) === "squares" && keys.length === requested.length && keys.length <= FREE_PLANTING_KEYS && isRectangle(keys);
}

/**
 * The fields of one plant across `keys`: a count older builds read as one plant and, across several squares, the
 * flag (a single square with one plant is an ordinary count: its count field stays).
 */
function onePlantFields(plantId: string, keys: string[]): Pick<Planting, "onePlant" | "count"> {
  const count = { plants: 1, cells: Math.min(LIMITS.countCells, keys.length), plantId };
  return keys.length > 1 ? { onePlant: true, count } : { count };
}

function clip(v: string | undefined, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.slice(0, max);
  return t.length > 0 ? t : undefined;
}

type SliceState = GardenSlice & { seasonArchives?: SeasonArchive[]; locationLat?: number | null; gridCellSizeCm?: number; customPlants?: Plant[] };

/** The site without the placement of `bedId` (same object when it has none or is from a newer build). */
function withoutPlacement(site: SiteLayer | undefined, bedId: string): SiteLayer | undefined {
  if (!site || site.version !== 1) return site;
  const id = bedObjectId(bedId);
  if (!site.objects.some((o) => o.id === id)) return site;
  return { ...site, objects: site.objects.filter((o) => o.id !== id) };
}

export const createGardenSlice: StateCreator<SliceState, [], [], GardenSlice> = (set, get) => {
  /** A refusal `fn` decided itself (before sanitising), told to the user once the write is over. */
  let pendingNotice: FreeBedNotice | null = null;
  /** The free-bed refusal of the last updateBedIn, for actions that report it (setPlantingKeys). */
  let lastRefusal: FreeBedRefusal | null = null;
  const refuse = (r: FreeBedNotice) => { pendingNotice = r; };

  /**
   * Applies `fn` to one bed of one garden and stamps the garden. Returns true when it wrote.
   * A bed that `fn` returns unchanged leaves the garden (and its updatedAt) and the state untouched.
   *
   * The one free-bed check of the growing actions (design plant-counts §4.2): a result that
   * grows a free bed past its cell cap or byte budget is refused ("refuse", the default:
   * nothing changes) or, for state changes that must not be blocked (promote, clear, skip,
   * undo: "warn"), written with a warning. Neutral and shrinking writes always pass.
   */
  const updateBedIn = (
    gardenId: string, bedId: string,
    fn: (bed: Bed, garden: Garden, now: string, gardens: Garden[]) => Bed,
    budget: "refuse" | "warn" = "refuse",
  ): boolean => {
    pendingNotice = null;
    lastRefusal = null;
    let changed = false;
    set((state) => {
      const now = new Date().toISOString();
      const gardens = state.gardens.map((g) => {
        if (g.id !== gardenId) return g;
        const beds = g.beds.map((b) => {
          if (b.id !== bedId) return b;
          const next = fn(b, g, now, state.gardens);
          if (next === b) return b;
          const refusal = freeBedRefusal(b, next, state.gardens);
          if (refusal && budget === "refuse") {
            pendingNotice = refusal;
            lastRefusal = refusal;
            return b;
          }
          if (refusal) pendingNotice = "over";
          changed = true;
          return next;
        });
        return changed ? { ...g, beds, updatedAt: now } : g;
      });
      return changed ? { gardens } : state;
    });
    const notice = pendingNotice;
    pendingNotice = null;
    if (notice) emitFreeBedNotice(notice);
    return changed;
  };

  /** Normalises gardens put back from a snapshot, and maps archives of them. */
  const normalizeInto = (state: SliceState, gardens: Garden[]): Partial<SliceState> => {
    const normalized = normalizeGardens(gardens, state.seasonArchives ?? []);
    return state.seasonArchives
      ? { gardens: normalized.gardens, seasonArchives: normalized.archives }
      : { gardens: normalized.gardens };
  };

  return {
    gardens: [],
    activeGardenId: null,

    addGarden: (name) => {
      const id = genId();
      set((state) => ({
        gardens: [
          ...state.gardens,
          { id, name, beds: [], season: String(new Date().getFullYear()), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        ],
        activeGardenId: id,
      }));
      return id;
    },

    deleteGarden: (id) =>
      set((state) => ({
        gardens: state.gardens.filter((g) => g.id !== id),
        activeGardenId: state.activeGardenId === id ? null : state.activeGardenId,
      })),

    setActiveGarden: (id) => set({ activeGardenId: id }),

    addBed: (gardenId, bed) => {
      if (!get().gardens.some((g) => g.id === gardenId)) return null;
      const id = genId();
      set((state) => ({
        gardens: state.gardens.map((g) => {
          if (g.id !== gardenId) return g;
          // Derived fields a caller might pass at runtime are dropped; size and grid fields are
          // sanitised (garden files and shared links pass untrusted values, design plant-counts §9).
          const { cells: _c, plantings: _p, cellsSig: _s, ...fields } = bed as Bed;
          void _c; void _p; void _s;
          const created = withPlantings(sanitizeBedGrid({ ...fields, id, cells: [], plantings: [] }), []);
          return { ...g, beds: [...g.beds, created], updatedAt: new Date().toISOString() };
        }),
      }));
      return id;
    },

    updateBed: (gardenId, bedId, updates) =>
      updateBedIn(gardenId, bedId, (b, g, now, gardens) => {
        // `replaces` is set once, by addBed ("Create a new bed with this grid", plant-counts Q9).
        const { cells, plantings: _p, intercrops: _ic, cellsSig: _s, id: _id, layout: _l, cellSizeCm: _cs, gridUpdatedAt: _gu, replaces: _r, ...fields } = updates as Partial<Bed>;
        void _p; void _ic; void _s; void _id; void _l; void _cs; void _gu; void _r;
        const requested: Bed = { ...b, ...fields };
        // Checked before sanitising, which would turn a free bed above its cap into a classic one.
        const refusal = freeBedRefusal(b, requested, gardens);
        if (refusal) {
          refuse(refusal);
          return b;
        }
        const sized = sanitizeBedGrid(requested);
        const resized = "width" in fields || "height" in fields || "paths" in fields;
        const merged = resized ? refitIntercrops(sized, now) : sized;
        const plantings = resized ? fitToBed(merged, b.plantings, now) : b.plantings;
        // The projection's budget is checked by updateBedIn.
        return "cells" in updates ? handOverCells(g, { ...merged, plantings }, cells, now) : withPlantings(merged, plantings);
      }),

    setBedGrid: (gardenId, bedId, grid, now = new Date().toISOString()) => {
      let result: BedGridResult = "missing";
      updateBedIn(gardenId, bedId, (b, _g, _now, gardens) => {
        const size = sanitizeCellSize(grid.cellSizeCm);
        const metres = (m: number) => Number.isFinite(m) && m > 0 && m <= 50;
        if (size === undefined || !isGrownAs(grid.layout) || !metres(grid.widthM) || !metres(grid.heightM)) {
          result = "invalid";
          return b;
        }
        const oldCm = bedCellCm(b, get().gridCellSizeCm ?? DEFAULT_METRIC_GRID_CM);
        const oldLayout = bedLayout(b);
        const sizeChanges = size !== oldCm;
        if (sizeChanges && allPlantings(b).length > 0) {
          result = "sizeLocked";
          return b;
        }
        if (!sizeChanges && b.cellSizeCm === size && oldLayout === grid.layout) {
          result = "unchanged";
          return b;
        }
        let next: Bed = { ...b, cellSizeCm: size, gridUpdatedAt: now };
        if (grid.layout === "grid") delete next.layout;
        else next.layout = grid.layout;
        let plantings = b.plantings;
        let intercrops = bedIntercrops(b);
        if (sizeChanges) {
          // An empty bed: the size follows the metres, paths by the centre rule (no widening).
          const width = metresToCells(grid.widthM, size);
          const height = metresToCells(grid.heightM, size);
          next = { ...next, width, height, paths: centreKeys(b.paths ?? [], oldCm, size, width, height) };
        } else if (oldLayout !== grid.layout) {
          // History keeps the old layout's plant numbers and areas; updatedAt stays, so the
          // stamp never wins over a concurrent edit on another device (§3.6).
          const stamp = (p: Planting) => (p.status === "cleared" && p.grownAs === undefined ? { ...p, grownAs: oldLayout } : p);
          plantings = plantings.map(stamp);
          intercrops = intercrops.map(stamp);
        }
        // Checked before sanitising, which would turn a free bed above its cap into a classic one.
        const refusal = freeBedRefusal(b, withLayers(next, plantings, intercrops), gardens);
        if (refusal) {
          result = refusal;
          return b;
        }
        result = "ok";
        return withLayers(sanitizeBedGrid(next), plantings, intercrops);
      });
      return result;
    },

    deleteBed: (gardenId, bedId) =>
      set((state) => ({
        gardens: state.gardens.map((g) => {
          if (g.id !== gardenId) return g;
          const next: Garden = { ...g, beds: g.beds.filter((b) => b.id !== bedId), updatedAt: new Date().toISOString() };
          const site = withoutPlacement(g.site, bedId);
          if (site) next.site = site;
          return next;
        }),
      })),

    setCell: (gardenId, bedId, cell) =>
      updateBedIn(gardenId, bedId, (b, g, now) => {
        const [row] = sanitizeCells([cell]);
        if (!row || row.cellX >= b.width || row.cellY >= b.height || (b.paths ?? []).includes(cellKey(row.cellX, row.cellY))) return b;
        const key = cellKey(row.cellX, row.cellY);
        if (b.plantings.some((p) => p.status === "growing" && isSquareFootprint(b, p) && p.cells.includes(key))) return b;
        const fields = fieldsOf(row);
        let plantings = withoutKey(b.plantings, key, now);
        // An undo hands back a derived cell: it rejoins its own block when that still fits
        // (with that block's plant density; a new cell joins only blocks without a count).
        const own = row.plantingId !== undefined ? plantings.find((p) => p.id === row.plantingId && p.plantId === fields.plantId) : undefined;
        const target = joinTarget(plantings, fields, row.plantingId, own?.count);
        if (target) {
          plantings = plantings.map((p) => (p === target ? { ...p, cells: [...p.cells, key], updatedAt: now } : p));
        } else {
          plantings = [...plantings, newGrowing(fields, [key], g.season, now)];
        }
        return withPlantings(b, plantings);
      }),

    updateCell: (gardenId, bedId, cellX, cellY, updates) =>
      updateBedIn(gardenId, bedId, (b, g, now) => {
        const key = cellKey(cellX, cellY);
        const index = b.plantings.findIndex((p) => p.status === "growing" && p.cells.includes(key));
        if (index < 0) return b;
        const owner = b.plantings[index];
        const [row] = sanitizeCells([{ cellX, cellY, ...fieldsOf(owner), ...updates }]);
        if (!row) return b;
        const fields = fieldsOf(row);
        if (sameFields(owner, fields)) return b;
        // The only cell of its planting: edit in place, the id stays.
        if (isSquareFootprint(b, owner) && fields.plantId !== owner.plantId) return b;
        if (owner.cells.length === 1 || isSquareFootprint(b, owner)) {
          const plantings = [...b.plantings];
          plantings[index] = applyFields(owner, fields, g.season, now);
          return withPlantings(b, plantings);
        }
        // One cell of a block leaves it: it joins a block with the new fields, or splits off.
        // It carries the owner's plant density while the crop stays (a new crop has no count).
        const rest = b.plantings.map((p, i) => (i === index ? { ...p, cells: p.cells.filter((k) => k !== key), updatedAt: now } : p));
        const target = joinTarget(rest, fields, undefined, fields.plantId === owner.plantId ? owner.count : undefined);
        if (target) {
          const at = rest.indexOf(target);
          if (owner.cells[0] === key && at > index) {
            // The key was the owner's first cell: the joined block moves to the owner's place
            // with the key first, so first appearances in cells (BedCropList's anchors) stay put.
            const moved = rest.filter((p) => p !== target);
            moved.splice(index, 0, { ...target, cells: [key, ...target.cells], updatedAt: now });
            return withPlantings(b, moved);
          }
          return withPlantings(b, rest.map((p) => (p === target ? { ...p, cells: [...p.cells, key], updatedAt: now } : p)));
        }
        const { kept, split } = splitPlanting(owner, [key], newPlantingId(), now);
        const block = applyFields(split!, fields, g.season, now);
        const plantings = [...b.plantings];
        // The new block goes before its origin when it took the origin's first cell, so the
        // first appearance of every crop in cells (BedCropList's order and anchor) stays put.
        if (owner.cells[0] === key) plantings.splice(index, 1, block, kept!);
        else plantings.splice(index, 1, kept!, block);
        return withPlantings(b, plantings);
      }),

    splitCell: (gardenId, bedId, cellX, cellY) => {
      let id: string | null = null;
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const key = cellKey(cellX, cellY);
        const index = b.plantings.findIndex((p) => p.status === "growing" && p.cells.includes(key));
        if (index < 0) return b;
        const owner = b.plantings[index];
        if (owner.cells.length === 1 || isSquareFootprint(b, owner)) {
          id = owner.id;
          return b;
        }
        const { kept, split } = splitPlanting(owner, [key], newPlantingId(), now);
        if (!kept || !split) return b;
        id = split.id;
        const plantings = [...b.plantings];
        plantings.splice(index, 1, kept, split);
        return withPlantings(b, plantings);
      });
      return id;
    },

    removeCell: (gardenId, bedId, cellX, cellY) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const key = cellKey(cellX, cellY);
        const planting = b.plantings.find((p) => p.status === "growing" && p.cells.includes(key));
        if (!planting) return b;
        return withPlantings(b, isSquareFootprint(b, planting)
          ? b.plantings.filter((p) => p !== planting)
          : withoutKey(b.plantings, key, now));
      }),

    togglePath: (gardenId, bedId, cellX, cellY) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const key = cellKey(cellX, cellY);
        const paths = new Set(b.paths ?? []);
        if (paths.has(key)) {
          paths.delete(key);
          return withPlantings({ ...b, paths: Array.from(paths) }, b.plantings);
        }
        if (b.plantings.some((p) => p.status !== "cleared" && isSquareFootprint(b, p) && p.cells.includes(key))) return b;
        paths.add(key);
        // A path removes the crop on this cell, and plans for it (intercrops too).
        return refitIntercrops(withPlantings({ ...b, paths: Array.from(paths) }, withoutKey(b.plantings, key, now, ["growing", "planned"])), now);
      }),

    duplicateGarden: (gardenId, opts) => {
      const id = genId();
      let siteCopied = false;
      let refused: FreeBedNotice | undefined;
      set((state) => {
        const source = state.gardens.find((g) => g.id === gardenId);
        if (!source) return state;
        const now = new Date().toISOString();
        // The copy starts without a map tombstone; its map (if any) is cloned below.
        const { beds: _beds, site, siteRemovedAt: _removed, ...fields } = source;
        void _beds; void _removed;
        const bedIdMap = new Map<string, string>();
        const clone: Garden = {
          ...JSON.parse(JSON.stringify(fields)),
          id,
          name: `${source.name} (copy)`,
          beds: source.beds.map((b) => {
            const copy = cloneBed(b, { id: genId() }, now);
            bedIdMap.set(b.id, copy.id);
            return copy;
          }),
          createdAt: now,
          updatedAt: now,
        };
        // Rotation links (Bed.replaces) point at the copies of their beds.
        source.beds.forEach((b, i) => {
          const to = b.replaces !== undefined ? bedIdMap.get(b.replaces) : undefined;
          if (to !== undefined && to !== clone.beds[i].id) clone.beds[i].replaces = to;
        });
        // Free beds: each copy is checked against its own budget and, with the copies before
        // it, against the budget of all free beds (design plant-counts §4.2).
        const checked: Garden[] = [...state.gardens, { ...clone, beds: [] }];
        for (const bed of clone.beds) {
          const refusal = freeBedRefusal(undefined, bed, checked);
          if (refusal) {
            refused = refusal;
            return state;
          }
          checked[checked.length - 1].beds.push(bed);
        }
        if (site && site.version === 1 && opts?.withSite !== false) {
          const copy = cloneSite(site, bedIdMap, now);
          // The action re-checks the caps itself (canCloneSite is only the UI's pre-check).
          if (!exceedsLimits(undefined, copy, state.gardens)) {
            clone.site = copy;
            siteCopied = true;
          }
        }
        return { gardens: [...state.gardens, clone], activeGardenId: id };
      });
      if (refused) {
        emitFreeBedNotice(refused);
        return { id: "", siteCopied: false, refused };
      }
      return { id, siteCopied };
    },

    duplicateBed: (gardenId, bedId) => {
      let copied = false;
      let refused: FreeBedNotice | null = null;
      set((state) => {
        const gardens = state.gardens.map((g) => {
          if (g.id !== gardenId) return g;
          const source = g.beds.find((b) => b.id === bedId);
          if (!source) return g;
          const now = new Date().toISOString();
          const clone = cloneBed(source, { id: genId(), name: `${source.name} (copy)`, y: g.beds.length }, now);
          // A free-bed copy is a growing write: refused over the byte budget (design plant-counts §4.2).
          refused = freeBedRefusal(undefined, clone, state.gardens);
          if (refused) return g;
          copied = true;
          const next: Garden = { ...g, beds: [...g.beds, clone], updatedAt: now };
          // Placed beside the original (same y and rotation) when the original is placed and the map has room.
          const placed = g.site?.version === 1 ? g.site.objects.find((o) => o.id === bedObjectId(source.id)) : undefined;
          if (g.site && placed) {
            const fp = bedFootprintCm(source, state.gridCellSizeCm ?? 30);
            const copy: SiteBedObject = {
              id: bedObjectId(clone.id), kind: "bed", bedId: clone.id, x: clampCoord(placed.x + fp.widthCm + AISLE_CM), y: placed.y,
              rotationDeg: placed.rotationDeg, z: placed.z, updatedAt: now,
            };
            const site: SiteLayer = { ...g.site, objects: [...g.site.objects, copy] };
            if (!exceedsLimits(g.site, site, state.gardens)) next.site = site;
          }
          return next;
        });
        // Nothing copied: the state stays the same object.
        return copied ? { gardens } : state;
      });
      if (refused) emitFreeBedNotice(refused);
      return copied;
    },

    restoreBed: (gardenId, bed, index, placement) =>
      set((state) => {
        const garden = state.gardens.find((g) => g.id === gardenId);
        if (!garden || garden.beds.some((b) => b.id === bed.id)) return state;
        const now = new Date().toISOString();
        const gardens = state.gardens.map((g) => {
          if (g !== garden) return g;
          const beds = [...g.beds];
          beds.splice(Math.min(index, beds.length), 0, bed);
          const next: Garden = { ...g, beds, updatedAt: now };
          // The placement comes back insert-only (never over one placed since), stamped now.
          const site = g.site;
          if (placement && placement.kind === "bed" && placement.bedId === bed.id && site?.version === 1 && !site.objects.some((o) => o.id === bedObjectId(bed.id))) {
            next.site = { ...site, objects: [...site.objects, { ...placement, id: bedObjectId(bed.id), updatedAt: now }] };
          }
          return next;
        });
        return normalizeInto(state, gardens);
      }),

    restoreGarden: (garden, index) =>
      set((state) => {
        if (state.gardens.some((g) => g.id === garden.id)) return state;
        const gardens = [...state.gardens];
        gardens.splice(Math.min(index, gardens.length), 0, garden);
        return { ...normalizeInto(state, gardens), activeGardenId: garden.id };
      }),

    // Undo snapshots: never refused, only a warning over the free-bed budget (§4.2).
    setBedPlantings: (gardenId, bedId, plantings, intercrops) => {
      updateBedIn(gardenId, bedId, (b) => withLayers(b, resolveDoubleClaims(fitToBed(b, plantings)), intercrops), "warn");
    },

    addPlanting: (gardenId, bedId, plan, opts) => {
      let created: string | null = null;
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        if (typeof plan.plantId !== "string" || !plan.plantId || !isIsoDay(plan.plannedDate)) return b;
        const keys = planKeys(b, plan.cells ?? []);
        if (keys.length === 0 || (plan.onePlant && !validSquareFootprint(b, keys, plan.cells))) return b;
        const variety = clip(plan.variety, LIMITS.variety);
        const target = !plan.onePlant && opts?.extend
          ? b.plantings.find((p) => p.id === opts.extend && p.status === "planned" && p.plantId === plan.plantId
            && p.plannedDate === plan.plannedDate && p.variety === variety && !isSquareFootprint(b, p))
          : undefined;
        if (target) {
          const add = keys.filter((k) => !target.cells.includes(k));
          created = target.id;
          if (add.length === 0) return b;
          return withPlantings(b, b.plantings.map((p) => (p === target ? { ...p, cells: [...p.cells, ...add], updatedAt: now } : p)));
        }
        const p: Planting = { id: newPlantingId(), plantId: plan.plantId, cells: keys, status: "planned", plannedDate: plan.plannedDate, updatedAt: now };
        if (variety) p.variety = variety;
        const notes = clip(plan.notes, LIMITS.notes);
        if (notes) p.notes = notes;
        if (plan.method === "direct" || plan.method === "transplant") p.method = plan.method;
        if (plan.successionOf && b.plantings.some((o) => o.id === plan.successionOf)) p.successionOf = plan.successionOf;
        if (plan.onePlant) Object.assign(p, onePlantFields(p.plantId, keys));
        created = p.id;
        return withPlantings(b, [...b.plantings, p]);
      });
      return created;
    },

    addIntercrop: (gardenId, bedId, plan) => {
      let created: string | null = null;
      const wrote = updateBedIn(gardenId, bedId, (b, g, now) => {
        if (typeof plan.plantId !== "string" || !plan.plantId || plan.plantId.length > LIMITS.plantId) return b;
        const planned = "plannedDate" in plan;
        const day = planned ? plan.plannedDate : plan.plantedDate;
        if (planned ? !isIsoDay(day) : day !== undefined && !isIsoDay(day)) return b;
        const keys = planKeys(b, plan.cells ?? []);
        if (keys.length === 0 || (bedLayout(b) === "free" && keys.length > FREE_PLANTING_KEYS)) return b;
        const layer = bedIntercrops(b);
        if (layer.length >= LIMITS.intercropsPerBed) return b;
        if (!planned) {
          // At most LIMITS.intercropsPerKey growing intercrops on one key (action time only, §10).
          const onKey = new Map<string, number>();
          for (const p of layer) if (p.status === "growing") for (const k of p.cells) onKey.set(k, (onKey.get(k) ?? 0) + 1);
          if (keys.some((k) => (onKey.get(k) ?? 0) >= LIMITS.intercropsPerKey)) return b;
        }
        let p: Planting;
        if (planned) {
          const np = plan as NewPlan;
          p = { id: newPlantingId(), plantId: np.plantId, cells: keys, status: "planned", plannedDate: np.plannedDate, updatedAt: now };
          const variety = clip(np.variety, LIMITS.variety);
          if (variety) p.variety = variety;
          const notes = clip(np.notes, LIMITS.notes);
          if (notes) p.notes = notes;
          if (np.method === "direct" || np.method === "transplant") p.method = np.method;
          // A predecessor within the intercrop layer only (successionOf stays within its layer).
          if (np.successionOf && layer.some((o) => o.id === np.successionOf)) p.successionOf = np.successionOf;
        } else {
          p = newGrowing(day ? { plantId: plan.plantId, plantedDate: day } : { plantId: plan.plantId }, keys, g.season, now);
        }
        created = p.id;
        return withIntercrops(b, [...layer, p]);
      });
      return wrote ? created : null;
    },

    removeIntercropKey: (gardenId, bedId, id, key) => {
      const bed = get().gardens.find((g) => g.id === gardenId)?.beds.find((b) => b.id === bedId);
      const found = bed ? findPlanting(bed, id) : null;
      const p = found?.layer === "intercrop" ? found.planting : null;
      if (!p || (p.status !== "growing" && p.status !== "planned") || !p.cells.includes(key)) return;
      if (p.cells.length === 1) {
        get().deletePlanting(gardenId, bedId, id);
        return;
      }
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const layer = bedIntercrops(b);
        return withIntercrops(b, layer.map((o) => (o.id === id ? splitPlanting(o, [key], newPlantingId(), now).kept ?? o : o)));
      });
    },

    splitIntercropKey: (gardenId, bedId, id, key) => {
      let result: string | null = null;
      const wrote = updateBedIn(gardenId, bedId, (b, _g, now) => {
        const layer = bedIntercrops(b);
        const index = layer.findIndex((p) => p.id === id);
        const p = layer[index];
        if (!p || (p.status !== "growing" && p.status !== "planned") || !p.cells.includes(key)) return b;
        if (p.cells.length === 1) {
          result = p.id;
          return b;
        }
        const { kept, split } = splitPlanting(p, [key], newPlantingId(), now);
        if (!kept || !split) return b;
        result = split.id;
        const next = [...layer];
        next.splice(index, 1, kept, split);
        return withIntercrops(b, next);
      });
      // A split the bed's limits refused wrote nothing: the key still belongs to the intercrop itself.
      return wrote || result === id ? result : null;
    },

    updatePlanting: (gardenId, bedId, id, updates) => {
      updateBedIn(gardenId, bedId, (b, g, now) => {
        const layer = findPlanting(b, id)?.layer;
        if (!layer) return b;
        const list = layerOf(b, layer);
        const index = list.findIndex((p) => p.id === id);
        const next: Planting = { ...list[index], updatedAt: now };
        if ("variety" in updates) {
          const v = clip(updates.variety, LIMITS.variety);
          if (v) next.variety = v; else delete next.variety;
        }
        if ("notes" in updates) {
          const v = clip(updates.notes, LIMITS.notes);
          if (v) next.notes = v; else delete next.notes;
        }
        if ("method" in updates) {
          if (updates.method === "direct" || updates.method === "transplant") next.method = updates.method;
          else delete next.method;
        }
        if ("rowDirection" in updates) {
          if (isRowDirection(updates.rowDirection)) next.rowDirection = updates.rowDirection;
          else delete next.rowDirection;
        }
        if ("plannedDate" in updates && next.status === "planned") {
          if (!isIsoDay(updates.plannedDate)) return b;
          next.plannedDate = updates.plannedDate;
        }
        let edited = next;
        if ("plantedDate" in updates && next.status === "growing") {
          if (updates.plantedDate !== undefined && !isIsoDay(updates.plantedDate)) return b;
          // The same bookkeeping as a cell edit: plannedDate follows, season only without a day.
          edited = applyFields(next, { ...fieldsOf(next), plantedDate: updates.plantedDate }, g.season, now);
        }
        // A count edit or "Count per square" ends one plant across the squares.
        if ("onePlant" in updates || "count" in updates) delete edited.onePlant;
        if ("count" in updates) {
          const state = get();
          const plant = plantMapOf(state.customPlants ?? []).get(next.plantId);
          edited = withCount(edited, updates.count ?? null, plant, b, state.gridCellSizeCm ?? DEFAULT_METRIC_GRID_CM);
        }
        const plantings = [...list];
        plantings[index] = edited;
        return withLayer(b, layer, plantings);
      });
    },

    placePlanting: (gardenId, bedId, planting) => {
      let created: string | null = null;
      const wrote = updateBedIn(gardenId, bedId, (b, g, now) => {
        if (typeof planting.plantId !== "string" || !planting.plantId || planting.plantId.length > LIMITS.plantId) return b;
        if (planting.plantedDate !== undefined && !isIsoDay(planting.plantedDate)) return b;
        const keys: string[] = [];
        for (const k of planting.cells ?? []) {
          const key = canonicalKey(k);
          if (key && !keys.includes(key)) keys.push(key);
        }
        if (keys.length === 0 || keys.length > FREE_PLANTING_KEYS || (planting.onePlant && !validSquareFootprint(b, keys, planting.cells))) return b;
        // Every key usable and free: the rectangle is placed whole or not at all.
        if (planKeys(b, keys).length !== keys.length) return b;
        if (b.plantings.some((p) => p.status === "growing" && p.cells.some((k) => keys.includes(k)))) return b;
        const fields: Fields = { plantId: planting.plantId };
        if (planting.plantedDate) fields.plantedDate = planting.plantedDate;
        const p = newGrowing(fields, keys, g.season, now);
        if (planting.onePlant) Object.assign(p, onePlantFields(p.plantId, keys));
        created = p.id;
        return withPlantings(b, [...b.plantings, p]);
      });
      return wrote ? created : null;
    },

    setPlantingKeys: (gardenId, bedId, id, keys, opts) => {
      let result: PlantingKeysResult = "invalid";
      const wrote = updateBedIn(gardenId, bedId, (b, _g, now) => {
        // Either layer (design intercropping §8.2): an intercrop keeps every rule but the overlap refusal.
        const layer = findPlanting(b, id)?.layer;
        if (!layer) return b;
        const list = layerOf(b, layer);
        const index = list.findIndex((p) => p.id === id);
        const planting = list[index];
        if (!planting || planting.status === "cleared") return b;
        const next: string[] = [];
        for (const k of Array.isArray(keys) ? keys : []) {
          const key = canonicalKey(k);
          if (key && !next.includes(key)) next.push(key);
        }
        if (next.length === 0 || next.length > FREE_PLANTING_KEYS || planKeys(b, next).length !== next.length) return b;
        if (next.length === planting.cells.length && next.every((k) => planting.cells.includes(k))) {
          result = "unchanged";
          return b;
        }
        if (layer === "intercrop") {
          // At most LIMITS.intercropsPerKey growing intercrops on one key (action time, §10); main crops are no obstacle.
          if (planting.status === "growing") {
            const onKey = new Map<string, number>();
            for (const p of list) if (p !== planting && p.status === "growing") for (const k of p.cells) onKey.set(k, (onKey.get(k) ?? 0) + 1);
            if (next.some((k) => (onKey.get(k) ?? 0) >= LIMITS.intercropsPerKey)) {
              result = "intercropFull";
              return b;
            }
          }
        } else if (planting.status === "growing" && b.plantings.some((p) => p !== planting && p.status === "growing" && p.cells.some((k) => next.includes(k)))) {
          // At most one growing planting per key; plans may overlap in time and are not refused here.
          return b;
        }
        const plantings = [...list];
        const edited: Planting = { ...planting, cells: next, updatedAt: now };
        if (opts?.turned && planting.rowDirection) edited.rowDirection = planting.rowDirection === "x" ? "y" : "x";
        // A wider or narrower row keeps its plants: only its length counts.
        const was = rowShape(planting);
        const is = rowShape(edited);
        const count = effectiveCount(planting);
        if (was && is && count) edited.count = countAtRowWidth(count, was.width, is.width);
        plantings[index] = edited;
        result = "ok";
        return withLayer(b, layer, plantings);
      });
      if (!wrote && (result as PlantingKeysResult) === "ok") return lastRefusal ?? "invalid";
      return result;
    },

    splitPlantingIntoRects: (gardenId, bedId, id) => {
      let ids: string[] | null = null;
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        // Within the planting's own layer (design intercropping §8.2).
        const layer = findPlanting(b, id)?.layer;
        if (!layer) return b;
        const list = layerOf(b, layer);
        const planting = list.find((p) => p.id === id);
        if (!planting) return b;
        const rects = splitIntoRects(planting.cells);
        if (rects.length < 2) return b;
        // A row of this shape counts by the area rule (rowShape is null for it); as rows the parts would
        // each count their own length. So they drop the direction and carry their share of the total.
        // An intercrop counts on its usable keys only (intercropPlants: no path keys), so its parts share
        // by usable keys and store their share as a density over them, which counts back exactly.
        const intercrop = layer === "intercrop";
        const sizes = rects.map((r) => (intercrop ? usableKeyCount(rectKeys(r), b) : r.w * r.h));
        const frozen = isRowDirection(planting.rowDirection) ? (() => {
          const state = get();
          const plant = plantMapOf(state.customPlants ?? []).get(planting.plantId);
          const cm = state.gridCellSizeCm ?? DEFAULT_METRIC_GRID_CM;
          return apportion(intercrop ? intercropPlants(planting, plant, b, cm) : plantsInPlanting(planting, plant, b, cm), sizes);
        })() : null;
        const parts: Planting[] = rects.map((r, i) => {
          // splitPlanting keeps every field and the count object (the density), with a fresh id after the first.
          const { split } = splitPlanting(planting, rectKeys(r), i === 0 ? planting.id : newPlantingId(), now);
          if (!frozen) return split!;
          const { rowDirection: _dir, count: _count, ...part } = split!;
          void _dir; void _count;
          // A part wholly on a path counts 0 whatever its count, so it keeps none.
          return frozen[i] > 0 ? { ...part, count: { plants: frozen[i], cells: sizes[i], plantId: part.plantId } } : part;
        });
        ids = parts.map((p) => p.id);
        return withLayer(b, layer, list.flatMap((p) => (p === planting ? parts : [p])));
      });
      return ids;
    },

    deletePlanting: (gardenId, bedId, id) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const layer = findPlanting(b, id)?.layer;
        if (!layer) return b;
        const list = layerOf(b, layer);
        const gone = list.find((p) => p.id === id)!;
        // Successors within the same layer take over its predecessor.
        const plantings = list
          .filter((p) => p !== gone)
          .map((p) => {
            if (p.successionOf !== id) return p;
            const next: Planting = { ...p, updatedAt: now };
            if (gone.successionOf !== undefined) next.successionOf = gone.successionOf;
            else delete next.successionOf;
            return next;
          });
        return withLayer(b, layer, plantings);
      }),

    postponePlanting: (gardenId, bedId, id, days = 7) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const found = findPlanting(b, id);
        const plan = found?.planting.status === "planned" ? found.planting : undefined;
        const day = plan?.plannedDate ? toDate(plan.plannedDate) : null;
        if (!found || !plan || !day || !Number.isFinite(days)) return b;
        const plannedDate = format(addDays(day, Math.round(days)), "yyyy-MM-dd");
        return withLayer(b, found.layer, layerOf(b, found.layer).map((p) => (p === plan ? { ...p, plannedDate, updatedAt: now } : p)));
      }),

    skipPlanting: (gardenId, bedId, id, date) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const found = findPlanting(b, id);
        if (!found || found.planting.status !== "planned") return b;
        const plan = found.planting;
        const clearedDate = isIsoDay(date) ? date : toISODate();
        const skipped: Planting = { ...plan, status: "cleared", clearedDate, updatedAt: now };
        delete skipped.plantedDate;
        return withLayer(b, found.layer, layerOf(b, found.layer).map((p) => (p === plan ? skipped : p)));
      }, "warn"),

    setPlanTasksDismissed: (entries, dismissed) =>
      set((state) => {
        if (entries.length === 0) return state;
        const now = new Date().toISOString();
        // gardenId → bedId → plantingId → suffixes
        const byBed = new Map<string, Map<string, string[]>>();
        for (const e of entries) {
          const bedKey = `${e.gardenId}\u0000${e.bedId}`;
          const plantings = byBed.get(bedKey) ?? new Map<string, string[]>();
          plantings.set(e.plantingId, [...(plantings.get(e.plantingId) ?? []), e.suffix]);
          byBed.set(bedKey, plantings);
        }
        let changed = false;
        const gardens = state.gardens.map((g) => {
          let gardenChanged = false;
          const beds = g.beds.map((b) => {
            const wanted = byBed.get(`${g.id}\u0000${b.id}`);
            if (!wanted) return b;
            let bedChanged = false;
            const tombstone = (p: Planting): Planting => {
              const suffixes = wanted.get(p.id);
              if (!suffixes) return p;
              const list = p.dismissedTasks ?? [];
              const updated = dismissed
                ? [...list, ...suffixes.filter((k, i) => !list.includes(k) && suffixes.indexOf(k) === i)].slice(0, LIMITS.dismissedTasks)
                : list.filter((k) => !suffixes.includes(k));
              if (updated.length === list.length && updated.every((k, i) => k === list[i])) return p;
              bedChanged = true;
              const next: Planting = { ...p, updatedAt: now };
              if (updated.length > 0) next.dismissedTasks = updated; else delete next.dismissedTasks;
              return next;
            };
            const plantings = b.plantings.map(tombstone);
            const intercrops = bedIntercrops(b).map(tombstone);
            if (!bedChanged) return b;
            gardenChanged = true;
            return withLayers(b, plantings, "intercrops" in b ? intercrops : undefined);
          });
          if (!gardenChanged) return g;
          changed = true;
          return { ...g, beds, updatedAt: now };
        });
        return changed ? { gardens } : state;
      }),

    promotePlanting: (gardenId, bedId, id, date, keys) => {
      let promoted: string | null = null;
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const today = toISODate();
        // An intercrop shares its keys on purpose: nothing is cleared for it, no claim resolved.
        const found = findPlanting(b, id);
        if (!found) return b;
        const { layer, planting } = found;
        const main = layer === "main";
        const selected = keys && !(main && isSquareFootprint(b, planting)) ? planKeys(b, keys) : undefined;
        const r = promoteInPlantings(layerOf(b, layer), id, clampToToday(date, today), selected, today, now, main, b);
        if (!r) return b;
        promoted = r.promotedId;
        return main ? withPlantings(b, resolveDoubleClaims(r.plantings)) : withIntercrops(b, r.plantings);
      }, "warn");
      return promoted;
    },

    clearPlanting: (gardenId, bedId, id, date, keys) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const today = toISODate();
        const found = findPlanting(b, id);
        if (!found) return b;
        const { layer, planting } = found;
        const selected = keys && !(layer === "main" && isSquareFootprint(b, planting)) ? planKeys(b, keys) : undefined;
        const plantings = clearInPlantings(layerOf(b, layer), id, clampToToday(date, today), selected, today, now);
        return plantings ? withLayer(b, layer, plantings) : b;
      }, "warn"),

    clearBed: (gardenId, bedId, date) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const today = toISODate();
        const day = clampToToday(date, today);
        const plantings = clearBedPlantings(b.plantings, day, today, now);
        const intercrops = clearBedPlantings(bedIntercrops(b), day, today, now);
        if (!plantings && !intercrops) return b;
        return withLayers(b, plantings ?? b.plantings, intercrops ?? undefined);
      }, "warn"),

    turnIntoPlan: (gardenId, bedId, id) =>
      updateBedIn(gardenId, bedId, (b, _g, now) => {
        const layer = findPlanting(b, id)?.layer;
        const plantings = layer ? turnIntoPlanInPlantings(layerOf(b, layer), id, toISODate(), now) : null;
        return layer && plantings ? withLayer(b, layer, plantings) : b;
      }, "warn"),

    endSeason: (gardenId, clearIds, date) =>
      set((state) => {
        const garden = state.gardens.find((g) => g.id === gardenId);
        if (!garden) return state;
        const now = new Date().toISOString();
        const today = toISODate();
        const current = seasonOf(new Date(), state.locationLat ?? null);
        const ended = endGardenSeason(garden, clearIds, clampToToday(date, today), today, current, now);
        return {
          gardens: state.gardens.map((g) => (g.id === gardenId ? { ...ended, beds: ended.beds.map((b) => withPlantings(b, b.plantings)) } : g)),
        };
      }),

    replaceGarden: (garden) =>
      set((state) => ({
        gardens: state.gardens.map((g) =>
          g.id === garden.id
            ? { ...garden, beds: garden.beds.map((b) => withPlantings(b, resolveDoubleClaims(fitToBed(b, b.plantings ?? [])))) }
            : g
        ),
      })),
  };
};
