import type { SiteLayer } from "./site";

export type * from "./site";

export type EnvironmentType =
  | "outdoor_bed"
  | "raised_bed"
  | "greenhouse"
  | "cold_frame"
  | "polytunnel"
  | "container"
  | "windowsill"
  | "vertical";

export interface GreenhouseConfig {
  material: "glass" | "polycarbonate" | "plastic";
  heated: boolean;
  heatingType?: "electric" | "gas" | "passive_solar";
  ventilation: "manual" | "automatic";
  minTempC: number;
  maxTempC: number;
  frostProtectionWeeks: number;
}

export interface ContainerConfig {
  volumeLiters: number;
  material: "terracotta" | "plastic" | "fabric" | "wood" | "metal";
}

export interface RaisedBedConfig {
  heightCm: number;
  layers?: string[];
}

export interface ColdFrameConfig {
  frostProtectionWeeks: number;
}

/** "x-y", the same format as Bed.paths. Validated as /^\d+-\d+$/. */
export type CellKey = string;

export type PlantingStatus = "planned" | "growing" | "cleared";

/**
 * How many plants a planting holds, as a density: `plants` plants on `cells`
 * of its keys, valid for `plantId` only. The UI writes (total, cells.length),
 * so right after an edit `plants` is the planting's total. Adding or removing
 * keys keeps the density, so no writer has to touch it
 * (docs/design/plant-counts-and-free-beds.md §3.2).
 */
export interface PlantCount {
  /** Integer, 1..LIMITS.countPlants. */
  plants: number;
  /** Integer, 1..LIMITS.countCells: the number of keys `plants` was set for. */
  cells: number;
  /** The crop the count was set for; a count for another crop is ignored. */
  plantId: string;
}

/** A bed's layout other than the classic grid (one plant per cell). */
export type BedLayout = "squares" | "free";

export type TrellisEdge = "top" | "right" | "bottom" | "left";

/** A bed's layout including the classic grid, for places that need an explicit value. */
export type GrownAs = BedLayout | "grid";

/** Which way a row runs: along the bed's width ("x") or its length ("y"). */
export type RowDirection = "x" | "y";

/**
 * One sowing/planting of one crop over one or more cells of a bed
 * (docs/design/seasonal-planning.md §1).
 * Invariants (enforced by lib/plantings.ts, pinned by tests):
 *  - cells: non-empty, unique, in insertion order (migration: order of first
 *    appearance in bed.cells). Not sorted: deriveCells relies on the order.
 *  - planned  => plannedDate set, plantedDate/clearedDate unset.
 *  - growing  => clearedDate unset (plantedDate may be unknown: legacy, templates, auto-fill).
 *  - cleared  => clearedDate set. A cleared planting without plantedDate is a
 *    skipped plan (it never went into the ground).
 *  - At most one growing planting per cell key (in bounds, not a path).
 *  - id unique across all gardens.
 */
export interface Planting {
  /** Unique across all gardens. Migration/archive/reconcile ids are deterministic content hashes. */
  id: string;
  plantId: string;
  variety?: string;
  notes?: string;
  cells: CellKey[];
  status: PlantingStatus;
  /** ISO day the crop goes INTO THE BED (direct sowing or transplanting). */
  plannedDate?: string;
  /** ISO day it actually went into the bed. May lie in the future only for legacy data. */
  plantedDate?: string;
  /** ISO day the cells were freed (harvest finished, removed, or plan skipped). */
  clearedDate?: string;
  method?: "direct" | "transplant";
  /** Id of the predecessor in the same cells. */
  successionOf?: string;
  /** Season ("2026") for rows without a date. */
  season?: string;
  origin?: "migrated" | "archive" | "reconciled" | "template";
  /**
   * Plan tasks the user deleted ("<kind>:<n>", the generatedKey without the
   * planting id): tombstones, so generation does not bring them back
   * (lib/planTasks.ts). They live and die with the planting.
   */
  dismissedTasks?: string[];
  /** ISO timestamp of the last real change: merge tie-breaker. Generated rows carry EPOCH. */
  updatedAt: string;
  /** Absent: the layout's default number of plants (lib/plantCounts.ts plantsInPlanting). */
  count?: PlantCount;
  /**
   * Free beds: the planting is one row along the bed's width ("x") or length ("y"), so its
   * default number of plants follows its length only (lib/plantCounts.ts defaultPlants).
   * Absent: the area rule.
   */
  rowDirection?: RowDirection;
  /**
   * Square beds: one plant across the planting's rectangle of squares (lib/plantCounts.ts
   * isSquareFootprint), set only by the one-plant placement and removed by "Count per square"
   * or a count edit. Only `true` is stored; older builds ignore it and read the count ({1, keys}).
   */
  onePlant?: true;
  /**
   * Cleared plantings only: the layout it was grown under, frozen when the bed's
   * layout changed (setBedGrid, merge). Absent, and always on growing or planned
   * plantings: the bed's layout.
   */
  grownAs?: GrownAs;
}

export interface CellPlanting {
  cellX: number;
  cellY: number;
  plantId: string;
  variety?: string;
  plantedDate?: string;
  notes?: string;
  /** The growing Planting this cell belongs to (set by deriveCells). */
  plantingId?: string;
}

export interface Bed {
  id: string;
  name: string;
  /** Legacy ordinal written by older code (planner order), NOT a position.
   *  The map reads garden.site; initSite() reads x/y once as cell coordinates
   *  when they do not overlap (docs/design/property-map.md §3.3). */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Derived, read-only projection of the growing plantings (lib/plantings.ts deriveCells).
   *  Persisted for older app versions, old backups and older sync clients. Never write it directly. */
  cells: CellPlanting[];
  /** Source of truth: every planting of this bed, past, current and planned. */
  plantings: Planting[];
  /** hashCells(cells) as written by the new code. A mismatch means an older build edited cells. */
  cellsSig?: string;
  paths?: string[]; // "x-y" keys for path cells
  environmentType: EnvironmentType;
  greenhouseConfig?: GreenhouseConfig;
  containerConfig?: ContainerConfig;
  raisedBedConfig?: RaisedBedConfig;
  coldFrameConfig?: ColdFrameConfig;
  /** Side of one cell in cm, 10..100 (two decimals). Absent: the global gridCellSizeCm. Always set when `layout` is set. */
  cellSizeCm?: number;
  /** Absent: classic grid, one plant per cell. */
  layout?: BedLayout;
  /** An edge relative to the bed grid. A null edge records removal for sync. */
  trellis?: { edge: TrellisEdge | null; updatedAt: string };
  /** ISO time of the last setBedGrid: the newer grid wins a merge. Absent = EPOCH. Set ⇒ cellSizeCm set. */
  gridUpdatedAt?: string;
  /**
   * Plantings that share ground with the main layer on purpose (intercropping,
   * docs/design/intercropping.md). Same invariants as `plantings`, except that
   * their keys may overlap anything; ids are unique across both layers. Never
   * projected into `cells`. Absent = none (an empty array is never stored).
   * Read through lib/layers.ts (allPlantings, findPlanting).
   */
  intercrops?: Planting[];
  /**
   * Id of the bed in the same garden this bed replaces ("Create a new bed with
   * this grid", design plant-counts §3.6, Q9). Read only by the crop rotation
   * checks (lib/bedReplaces.ts rotationPredecessors); a bed that no longer
   * exists is ignored. Absent = a bed of its own.
   */
  replaces?: string;
}

export interface Garden {
  id: string;
  name: string;
  beds: Bed[];
  season: string; // e.g. "2026"
  createdAt: string;
  updatedAt: string;
  /** Property map (docs/design/property-map.md). Absent = this garden has no map. */
  site?: SiteLayer;
  /** Site tombstone: ISO time of the last "Delete map". Kept after a later "Create map"
   *  so a stale remote site cannot resurrect (§15.2). Merged as max(local, remote). */
  siteRemovedAt?: string;
}

export interface SeasonArchive {
  season: string;
  gardenId: string;
  gardenName: string;
  beds: Bed[];
  archivedAt: string;
  /** Bed ids whose contents were converted into bed.plantings. */
  mappedBedIds?: string[];
  /** All archived beds are mapped: the archive is shown from history only. */
  inHistory?: boolean;
}

export const ENVIRONMENT_FROST_PROTECTION: Record<EnvironmentType, number> = {
  outdoor_bed: 0,
  raised_bed: 1,
  greenhouse: 0,  // uses config value
  cold_frame: 0,  // uses config value
  polytunnel: 3,
  container: 0,
  windowsill: 8,
  vertical: 0,
};

export function getFrostProtectionWeeks(bed: Bed): number {
  if (bed.environmentType === "greenhouse" && bed.greenhouseConfig) {
    return bed.greenhouseConfig.frostProtectionWeeks;
  }
  if (bed.environmentType === "cold_frame" && bed.coldFrameConfig) {
    return bed.coldFrameConfig.frostProtectionWeeks;
  }
  return ENVIRONMENT_FROST_PROTECTION[bed.environmentType];
}
