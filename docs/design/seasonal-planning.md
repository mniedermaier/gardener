# Design: seasonal bed planning (issue #125, roadmap Phase 3)

Status: proposal, revised after review round 3 · Branch base: main + PR #123 + harvest-consistency follow-up (HEAD `a1b3bb0`) · Assumes merged first: PR #119 (Swedish locale) and the units/currency PR (persist version 5) · Target file: `docs/design/seasonal-planning.md`

## 0. Where things stand (what I read)

- **Model** (`src/types/garden.ts`): `Bed.cells: CellPlanting[]`. Each cell holds one planting (`cellX, cellY, plantId, variety?, plantedDate?, notes?`). `Bed.paths?: string[]` uses `"x-y"` keys. `Garden.season` is a year string, `Garden.createdAt` an ISO timestamp. `SeasonArchive` is a deep copy of `garden.beds` (no `id`).
- **Ids:** garden and bed ids are `String(Date.now()-seeded counter)` (13 digits, `gardenSlice.ts` `genId`).
- **Writers of `cells`**:
  - `store/gardenSlice.ts`: `addBed`, `setCell`, `updateCell`, `removeCell`, `togglePath`, `duplicateGarden`, `duplicateBed` (both JSON-clone the beds with new bed ids), `restoreBed`, `restoreGarden`.
  - `store/index.ts` `archiveSeason`: deep-copies `garden.beds` into the archive, empties `cells` and bumps `season`.
  - Raw `updateBed(..., { cells })` calls:
    - `GardenPlanner.tsx`: path-mode undo (l.309), clear bed and its undo (l.423/425), auto-fill and its undo (l.448/450), resize filter in `handleSaveBed` (l.460), JSON file import (l.535).
    - `GuildPicker.tsx` (undo, l.35).
    - `dashboard/starterGarden.ts` (l.56).
  - `lib/sharing.ts` `importTemplateToStore` goes through `setCell`.
- **Readers of `cells`**: about 40 files.
  - `lib/`: `season.ts` (`getHarvestReady`), `metrics.ts` (`bedPlantAreas`, `bedForecastKg`), `sufficiency.ts` (indexes `b.cells[i]` in parallel with `bedPlantAreas` of the same array), `weatherAlerts.ts`, `placementValidation.ts`, `bedRecommendation.ts` (output), `sharing.ts`.
  - `components/`: `SeasonTimeline`, `TaskCalendar`, `Dashboard`, `GardenMap`, `GettingStarted`, `HarvestReady`, `FoodPlan`, `CommandPalette`, `BedCropList`, `BedEditor`, `BedGrid`, `BedOverviewCard`, `BedStats`, `CropRotation`, `GuildPicker`, `ImportPage`, `PlannerDialogs`, `PrintBedLayout`, `CompanionMatrix`, `PlantDetail`, `PlantList`, `records/useBeds`, `SeedInventory`, `PreservationGuide`, `SufficiencyDashboard`, `weather/alerts.ts`, `weather/frost.tsx`.
  - `hooks/`: `useSowingAgenda`.
  - **Order matters in one place:** `BedCropList` builds its rows from a `Map` keyed by `plantId` in the order of first appearance in `bed.cells`, takes the row's anchor `(x, y)` from the plant's first cell, and then stable-sorts by window start (ties and perennials keep the insertion order). Everything else counts, sums or looks up by key.
- **Harvest windows** (`lib/season.ts`):
  - `plantedHarvestWindow(plant, dates, opts)` returns `{start, end, frostCut}` or `null` when `harvestDaysMax >= 365`. For continuous croppers `harvestEnd` caps the window at the autumn frost: a frost-tender one (tomato, pumpkin …) gets `end = max(start, frost)` with `frostCut` always true, so a late planting collapses to its start day; a `FROST_HARDY` one (kale, leek …) keeps its own days when the frost would leave less than `MIN_FROST_WINDOW_DAYS` (14). The 14-day minimum applies to `FROST_HARDY` crops only.
  - `harvestOpenUntil()` = end + `HARVEST_GRACE_DAYS` (21), or + `FROST_CUT_GRACE_DAYS` (7) when the frost cut the window.
  - `harvestStatus()`, `isPerennial()`, `isFrostSensitive()`, `seasonFrost()`, `estimateFirstFrost()`, `getPhaseWindows()`.
  - `advisor.ts` `autumnPhaseWindows()` is the fallback that `BedCropList` uses for cells without a date.
  - `location.ts` `estimateLastFrost` already shifts the frost date by six months when `latitude < 0`.
- **Persistence** (`store/index.ts`): zustand 5.0.x persist. After #119 and the units PR the version is 5; **this design uses the next persist version (v6 at the time of writing)**. `PERSISTED_KEYS` drives `partialize`.
  - zustand 5 calls `migrate` whenever the stored version differs from `options.version`, and every `setItem` writes `options.version`; after a migration, hydration itself calls `setItem`. An older build that opens or edits the state therefore rewrites the older version number, and the next load in the new build runs `migrate` again. There is no "stored version stays 6" downgrade case.
  - In the browser `getItem` is synchronous, so hydration (including `migrate`) finishes inside `create`. On native `lib/nativeStorage.ts` `getItem` is async (file mirror); hydration and `migrate` finish later, and `main.tsx` already gates `App` on `persist.hasHydrated()`. Either way the first render sees the migrated state.
  - The E2E fixtures seed `version: 3` / `version: 4`, so `migrate` runs for them like for any old state; no extra hydrate hook is needed.
- **Export/import** (`lib/dataExport.ts`, `lib/dataImport.ts`):
  - `GardenerExport.version: 1`. `validateExportFile` only checks that `version` is a number.
  - Merge import uses `mergeById` per collection; whole gardens on both sides keep the local copy. Archives are keyed by `gardenId-season`.
- **Sync** (`hooks/useBackendSync.ts`, `backend/src/routes/sync.ts`):
  - The client stores whole snapshots, last write wins. In the "both-changed" case it does a `mergeById` per collection, so whole gardens win locally.
  - The backend Zod schema is `.loose()` and validates only `gardens[].id/name` and `tasks[].id/gardenId`. `express.json({ limit: "5mb" })` (UTF-8 bytes).
  - **The backend stores gardens twice:** the full snapshot in `state_snapshot.data` and every garden again in `gardens.data`. Disk use is about 2× the gardens' size.
  - **Pre-existing bug (confirmed):** `SeasonArchive` has no `id`, so `mergeById(local, remote)` in sync builds a `Set` of `undefined`. As soon as local has one archive, every remote archive is dropped. PR 1 fixes it (§5.3).
- **Other pieces**:
  - Tasks (`types/task.ts`, `store/taskSlice.ts`): there is no `source` or link to a planting. `SuccessionPlanner.handleGenerateTasks` adds plain tasks through `addTask`. `lib/ical.ts` writes `UID:${task.id}@gardener`.
  - `HarvestEntry` links only `bedId` + `plantId`.
  - Undo is per component through `hooks/useUndo` (closures in a ref, max 20 entries). Today the closures snapshot `bed.cells`.
  - `hooks/useToday` gives a render-stable `today` that rolls over at local midnight; `useFormat()` formats dates and numbers.
  - UI primitives that this design reuses: `ui/SegmentedControl`, `ui/Select`, `ui/IconButton`, `ui/DatePicker`, `ui/Modal`, `ui/Badge`.

## 1. Data model options

### A: `cells` stays "current", plus `plans: PlannedPlanting[]` per bed
- **Migration risk:** minimal (add `plans: []`).
- **Consumers to touch:** about 0 to start.
- **Weaknesses:**
  - Promoting a plan moves rows between two arrays, and clearing would need a third array (history) to get planned-vs-actual (Phase 5). That makes three shapes for one concept.
  - Season archives stay as full bed copies, the largest localStorage consumer over time.
  - Overlap checks must treat "current" and "plans" separately.
  - Tasks (Phase 4) would need two kinds of id.
- **Sync/undo:** simple, but duplicated logic everywhere.

### B: per-cell timeline (one entry per cell and cycle), `cells` derived
- **Strengths:** clean semantics, and it is the roadmap's wording.
- **Size:** about 190 B per entry. A heavy user (20 beds × 60 cells × 3 cycles) writes about 3,600 entries, roughly 680 KB per year, which hits the budget in a few seasons.
- **Grouping:** tasks and forecasts would generate one item per cell, so a `batchId` and grouping everywhere would still be needed.

### C (recommended): bed timeline of planting blocks, with `cells` kept as a derived, persisted projection
- **What a planting is:** one sowing or planting event of one crop over a set of cells of one bed, e.g. "12 carrots, bed 3, sown 2027-04-10". Single-cell plantings are just blocks with one key.
- **Migration risk:** low. It is a deterministic grouping of today's cells, and `cells` keeps its shape (row format unchanged, order preserved at block granularity, §2.1).
- **Consumers to touch:**
  - None in PR 1: `cells` stays populated with what it holds today.
  - Planner components later (§2).
- **Size:** about 205–235 B + 8 B per cell key per block; details and a 10-year budget in §5.4. Heavy user: about 100 KB per year; typical user: about 8 KB per year.
- **Export/import + backend:** additive field. Old app versions reading a new backup still see correct `cells`. The backend stores the snapshot verbatim, so no schema change is needed.
- **Undo:** snapshot `bed.plantings` (or the garden for multi-bed actions) and restore it with `setBedPlantings` / `replaceGarden`, which re-derive `cells` (§4.5).
- **Sync conflicts:** plantings carry an `id` and `updatedAt`, so the both-changed merge can union them per garden (§5.3).
- **Natural fit for later phases:**
  - One generated task set per block ("sow carrots, bed 3"), not per cell.
  - Forecast per block = cells × `plantAreaM2`.
  - Harvests attributable to a block.
- **Cost:** a few pure functions split a block when an edit targets a subset of its cells, e.g. clearing 3 of 12 cabbages or changing the variety of one cell. These live in one tested module, with property tests.

### Recommended types (`src/types/garden.ts`)

```ts
/** "x-y", the same format as Bed.paths. Validated as /^\d+-\d+$/. */
export type CellKey = string;

export type PlantingStatus = "planned" | "growing" | "cleared";

/**
 * One sowing/planting of one crop over one or more cells of a bed.
 * Invariants (enforced by lib/plantings.ts normalizePlanting, pinned by tests):
 *  - cells: non-empty, unique, in insertion order (migration: order of first
 *    appearance in bed.cells). Not sorted: deriveCells relies on the order (§2.1).
 *  - planned  => plannedDate set, plantedDate/clearedDate unset.
 *  - growing  => clearedDate unset (plantedDate may be unknown: legacy, templates, auto-fill).
 *  - cleared  => clearedDate set. A cleared planting without plantedDate is a
 *    skipped plan (it never went into the ground).
 *  - At most one growing planting per cell key (in bounds, not a path): "no double claims".
 *  - id unique across all gardens.
 */
export interface Planting {
  /** Unique across all gardens. Migration/archive/reconcile ids are deterministic content hashes (§5.1). */
  id: string;
  plantId: string;
  variety?: string;
  notes?: string;
  cells: CellKey[];
  status: PlantingStatus;
  /** ISO day the crop goes INTO THE BED (direct sowing or transplanting); indoor sowing does not occupy the bed. */
  plannedDate?: string;
  /** ISO day it actually went into the bed. May lie in the future only for legacy data. */
  plantedDate?: string;
  /** ISO day the cells were freed (harvest finished, removed, or plan skipped). */
  clearedDate?: string;
  /** Phase 4 task generation; default derived from plant data (transplantWeeks !== null). */
  method?: "direct" | "transplant";
  /** "Plan next crop after this one": id of the predecessor in the same cells. */
  successionOf?: string;
  /** Season ("2026") for rows without a date: legacy archive rows and undated growing rows
   *  at migration (garden.season). Otherwise the season is derived from dates (seasonOf, §3.2). */
  season?: string;
  origin?: "migrated" | "archive" | "reconciled" | "template";
  /** ISO timestamp of the last real change: merge tie-breaker (§5.3).
   *  Rows created by migration, archive conversion or reconcile get EPOCH
   *  ("1970-01-01T00:00:00.000Z") so any real edit wins over them. */
  updatedAt: string;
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
  // ...unchanged fields...
  /** Derived, read-only projection: the growing plantings, one row per in-bounds, non-path cell.
   *  Persisted for backward compatibility (old app versions, old backups, older sync clients). Never write it directly. */
  cells: CellPlanting[];
  /** Source of truth: every planting of this bed, past, current and planned. */
  plantings: Planting[];
  /** hashCells(cells) as written by the new code (§5.1). A mismatch means an older build edited cells. */
  cellsSig?: string;
}

export interface SeasonArchive {
  // ...unchanged...
  /** Bed ids whose contents were converted into bed.plantings (§5.1). */
  mappedBedIds?: string[];
  /** All archived beds are mapped: the archive is shown from history only. */
  inHistory?: boolean;
}
```

Why `status` is stored and not derived from dates alone: legacy cells, templates (`sharing.ts`), the starter garden and auto-fill (`bedRecommendation.ts`) all create growing crops without a `plantedDate`, and a skipped plan has no dates to speak of. The dates still drive every window computation.

## 2. Deriving "currently growing", and which consumers become time-aware

### 2.1 The derived current view (time-independent)

In the new module `src/lib/plantings.ts`:

```ts
export function deriveCells(bed: Pick<Bed, "width" | "height" | "paths">, plantings: Planting[]): CellPlanting[]
export function hashCells(cells: CellPlanting[]): string
export function withPlantings(bed: Bed, plantings: Planting[]): Bed
// => { ...bed, plantings, cells: deriveCells(bed, plantings), cellsSig: hashCells(cells) }
```

- `deriveCells` emits growing plantings only, one row per key that is in bounds and not a path. Double claims cannot reach it: every write path resolves them first (§5.1 `resolveDoubleClaims`); as a last-resort guard, the first claim in output order wins.
- **Order:** `deriveCells` walks `plantings` in array order and each planting's `cells` in their stored order. Migration creates blocks in the order of their first cell in `bed.cells` and keeps each block's keys in their original order, so the output is the original `bed.cells` **stably partitioned by block**. It is identical to the original when no two blocks interleave, and in every case the first appearance of each `plantId` and its first cell are unchanged. That keeps `BedCropList`'s rows, their anchors `(x, y)` and its tie order identical (§0). New plantings are appended; a split keeps the remaining keys in place and appends the new block after its origin.
- `hashCells` is order-insensitive: it hashes the rows sorted by key, each as `x|y|plantId|variety|plantedDate|notes` (`plantingId` excluded, because old builds may keep or drop it when they spread a cell). A pure reorder by an older build therefore does not count as an edit. The hash is cyrb53 (53 bits) in base36, the same function used for content ids (§5.1).

The current view does **not** depend on today's date. Growing means "in the ground until cleared", so the persisted `cells` never goes stale overnight and needs no day-rollover refresh. A plan becomes growing only through an explicit promotion (§4.4), which matches the requirement that planning never affects what is currently growing.

Every write in `gardenSlice` goes through `withPlantings`, so `cellsSig` is current after every new-code write. `updateBed`'s signature becomes `Partial<Omit<Bed, "id" | "plantings" | "cellsSig">>`. In PR 1 a `cells` key in `updates` is still accepted and routed through the cells-wins branch of `reconcileBed` (§5.1), so the 7 raw `updateBed({cells})` call sites keep working unchanged. PR 3 and PR 4 replace them with `setBedPlantings` snapshots, after which `cells` is removed from the accepted type so the compiler finds any stragglers.

### 2.2 The time view, for the planner and later phases

In the new module `src/lib/occupancy.ts`:

```ts
export interface OccupancyCtx {
  lastFrostDate: string;
  /** From useToday() in components, never new Date() in render. */
  today: Date;
  plantMap: Map<string, Plant>;
  locationLat: number | null;
  /** For undated rows without `season` (§2.2 table). */
  gardenCreatedAt: string;
}
export interface Occupancy { start: Date | null; end: Date | null; slackEnd: Date | null; harvest: { start: Date; end: Date; frostCut: boolean } | null }
export function occupancy(p: Planting, bed: Bed, ctx: OccupancyCtx): Occupancy
export function plantingsAt(bed: Bed, from: Date, to: Date, ctx): Array<{ key: CellKey; planting: Planting; share: number }>
/** A Bed whose `cells` are what occupies each cell in [from,to] (growing OR planned), plus a status map. */
export function bedAt(bed: Bed, from: Date, to: Date, ctx): { bed: Bed; status: Map<CellKey, PlantingStatus | "overdue">; extra: Map<CellKey, Planting[]> }
```

`bedAt` returns an ordinary `Bed`. Every existing pure function that takes a bed then works on a future or past month without changes: `validatePlacement`, `bedPlantAreas`, `bedForecastKg`, `BedGrid`, `BedStats`, `PrintBedLayout`, `GuildPicker`.

`occupancy()` semantics (`expectedEnd` = `plantedHarvestWindow(plant, [date], {lastFrostDate, now: today, protectionWeeks: getFrostProtectionWeeks(bed)}).end`; `seasonStart(season)` = Jan 1 of that year, Jul 1 when `locationLat < 0`, §3.2):

| Case | start | end | slackEnd |
|---|---|---|---|
| cleared | `plantedDate ?? plannedDate ?? seasonStart(season)` | `clearedDate` | = end |
| planned | `plannedDate` | `expectedEnd` of `plannedDate` | `harvestOpenUntil(window)` |
| growing with `plantedDate` | `plantedDate` | `max(expectedEnd, today)` | `max(harvestOpenUntil(window), today)` |
| growing, no date | `seasonStart(season)` when `season` is set (stored at migration), else `garden.createdAt` day | `max(fallbackEnd, today)` where `fallbackEnd` = harvest end of the current season from `getPhaseWindows(...)` / `autumnPhaseWindows(...)`, the same fallback as `BedCropList` | as above |
| `isPerennial(plant)` or window `null` (`harvestDaysMax >= 365`), not cleared | as above | `null` (open until cleared) | `null` |

- A growing crop never "ends" in the past: until it is cleared it occupies its cells at least through today. Planning next month on top of it is still possible (it ends "today" at the latest), and the crop is flagged.
- **`clearOverdue`** (info, from `plantingIssues`): a growing planting with `today > harvestOpenUntil(window)` (past the late grace). Message: "Carrots should have been cleared by 12 Sep. Clear them?" with a *Clear* action.

### 2.3 Consumer classification

- **Unchanged (current crops are the correct answer):**
  - Harvest and alerts: `getHarvestReady`/`HarvestReady`, `Dashboard` counts, `GardenMap`, `GettingStarted`, `weatherAlerts`, `weather/alerts.ts`, `frost.tsx`.
  - Lists and plant pages: `CommandPalette`, `records/useBeds`, `PlantDetail`, `PlantList`, `CompanionMatrix`, `PreservationGuide`, `SeedInventory`.
  - Sharing and calendar: `sharing.ts` (shares the current layout), `ImportPage`, `TaskCalendar`, `iCal`.
  - Forecasts: `FoodPlan`, `SufficiencyDashboard`, `metrics.ts`, `sufficiency.ts`. These stay on current crops until Phase 4 adds planned crops as a separate series.
- **Time-aware in Phase 3** (they get a `bedAt` view or read `plantings`):
  - Planner: `GardenPlanner`, `BedGrid` (status rendering), `CellInspector` (cell timeline), `BedCropList`, `BedStats`, `BedEditor`, `BedOverviewCard` (counts + "N planned" chip), `PlannerDialogs` (the shrink warning also counts plans), `GuildPicker` (free cells at the viewed month), `PrintBedLayout` (prints the viewed month).
  - `CropRotation` reads history and plans (§3.2).
- **Time-aware in Phase 4:**
  - `SeasonTimeline`: planned bars. It already filters `plantedDate` by year; history lets it show past years.
  - `useSowingAgenda` (free cells minus upcoming plans), `sufficiency`/`metrics` (planned series), `weatherAlerts` (frost-sensitive plans due within 7 days), `SeedInventory` (seeds needed for plans).

## 3. Overlap and conflict rules

All rules live in `lib/occupancy.ts` as `plantingIssues(bed, planting, ctx): PlantingIssue[]` (shape like `PlacementIssue`: `severity`, `type`, `messageKey`, `messageParams`). They are advice: the only hard errors are a path cell, out-of-bounds cells, or two growing plantings in one cell (the slice operations refuse that last one; merges and imports resolve it, §5.1).

### 3.1 Same cell (time overlap)

For each pair A, B that shares ≥ 1 cell key, with `start(A) <= start(B)`, and ignoring skipped plans (cleared without `plantedDate`):

1. **`occupied`** (warning): A is not cleared and `end(A) === null`, i.e. a perennial or a crop without a harvest window. Message: "Strawberries occupy these cells until cleared."
2. **`overlap`** (warning): `start(B) < end(A)`. Params: crop A, days = `end(A) − start(B)`. A handover on the same day (`start(B) === end(A)`) is allowed.
3. **`tight`** (info): `end(A) <= start(B) < slackEnd(A)`, so B starts inside A's late-harvest grace (`HARVEST_GRACE_DAYS`/`FROST_CUT_GRACE_DAYS`).
4. A cleared before B starts (`clearedDate(A) <= start(B)`): no issue, because the real date replaces the estimate.
5. Both plantings in the past (cleared): never reported.

Season fit of B itself. The frost dates are taken in B's season, so they also hold south of the equator: `frostRef` = `seasonStart(seasonOf(plannedDate, locationLat), locationLat)` (§3.2), `lastFrost` = `seasonFrost(lastFrostDate, frostRef)` (`seasonFrost` moves the stored day into the year of the `Date` it is given; in the south the season starts on Jul 1, so a planting in March 2027 belongs to season 2026 and gets the frost of spring 2026, not 2027), `firstFrost` = `estimateFirstFrost(lastFrost)`, `protection` = `getFrostProtectionWeeks(bed)` weeks:
- **`tooLate`** (warning): `isFrostSensitive(plant) && harvest.start >= firstFrost + protection`. The crop would only become ready after the (protected) first frost. It is not derived from `frostCut`: `harvestEnd` sets `frostCut` on every frost-tender continuous cropper (its end is always `max(start, frost)`), and sets it on no other tender crop, so `frostCut` says nothing about lateness.
- **`shortWindow`** (info, optional): `isFrostSensitive(plant) && harvest.end − harvest.start < MIN_FROST_WINDOW_DAYS`. For a frost-tender continuous cropper the frost can shorten the window down to its start day (the 14-day minimum protects `FROST_HARDY` crops only), so this flags a harvest of less than two weeks before the frost.
- **`tooEarly`** (warning): `isFrostSensitive(plant) && plannedDate < lastFrost − protection`.

### 3.2 Crop rotation across seasons (plant families)

- **Season of a date:** `seasonOf(date, locationLat)` = `year(date)` in the northern hemisphere and `year(date − 6 months)` when `locationLat < 0`, matching the six-month frost shift in `location.ts`. In the south, the 2026 season runs from July 2026 to June 2027. `seasonStart(season)` is its inverse (Jan 1 / Jul 1). Both live in `lib/occupancy.ts` and are used by the rotation rules, the Seasons list (§4.4) and `occupancy()`.
- Season of a planting = `seasonOf(start)`, or `season` for undated rows. For example, lamb's lettuce sown Sept 2026 belongs to 2026, and garlic planted Oct 2026 belongs to 2026; a May 2027 crop in the same cells is caught by §3.1.
- Exempt: beds with `environmentType` `container`/`windowsill` (same rule as `CropRotation`'s `fixed: "container"`), `isPerennial(plant)`, and family `"other"` (`familyOf`).
- For planting P in season Y:
  1. Predecessors = non-skipped, non-perennial plantings in the same bed of season Y−1 that **share a cell** with P. If none share a cell, use all of the bed's Y−1 plantings (the dominant family, as `CropRotation` computes it today).
  2. **`rotationSameFamily`** (warning): a predecessor has `familyOf(P)`.
  3. **`rotationBreak`** (warning): same family in a shared cell within the family's break, from a new `ROTATION_BREAK_YEARS` in `data/plantFamilies.ts`: `brassicaceae: 4`, `solanaceae: 3`, `fabaceae: 4`, `amaryllidaceae: 3`, `apiaceae: 3`, default 2.
  4. **`rotationOrder`** (info): P's `rotationGroups` index is 0 (heavy feeder) and the predecessors' dominant group was also 0. Includes the suggestion "recommended: group (prev+1) % 4", the same arithmetic as `CropRotation`.
  5. **`sameSeasonFamily`** (info): a predecessor in the same cells in the same season Y has the same family (e.g. brassica after brassica, a clubroot risk).

### 3.3 Edge cases

- **Perennials:** occupancy is open-ended. End of season skips them. Rotation does not apply. Planning on their cells gives `occupied`.
- **Paths:**
  - New plans cannot target a path key.
  - `togglePath` onto a key removes the key from the growing planting (as today) and from planned plantings. A toast reports how many plans were affected (`count` plural), with a garden-level undo (§4.5).
  - History keeps the key; `deriveCells` filters paths out.
- **Multi-cell plants and blocks:**
  - A cell holds one plant (`metrics.ts`: "A planner cell holds one plant"; larger spacing is credited as area by `plantAreaM2`). There is no cross-cell footprint.
  - A block's cells are checked key by key, and the issue lists the affected cell count.
  - Editing, clearing or promoting a subset of a block splits it (`splitPlanting`): the new block gets a new id (`newPlantingId`), copies the fields, and sets `successionOf` to the original's predecessor. Property tests pin that a split preserves the multiset of keys, the derived cells and all invariants.
- **Bed resize:** keys of growing or planned plantings outside the new bounds are dropped (today `handleSaveBed` filters cells). History keeps them. The `PlannerDialogs` shrink warning counts plans too.
- **Bed delete:** plantings go with the bed (`restoreBed` brings them back). The confirm text mentions the seasons of history (`count` plural).
- **Duplicating a garden or bed:** copies growing + planned plantings with fresh ids, not history, because planting ids must be globally unique for task links. Older builds that clone plantings verbatim are repaired by `normalizeGardens` (§5.1).
- **Several gardens:** every planting id is unique across gardens (content ids embed `gardenId` and `bedId`; the dedupe pass in §5.1 is global). The Seasons list and the `?at=` month apply to the active garden; switching gardens keeps `?at=` and clamps it to seasons that exist.

## 4. UI

### 4.1 Time navigation in the planner

- A new `planner/PlanningTimeBar.tsx` sits sticky under the bed header (`[data-bed-header]`).
- `ui/SegmentedControl`: **Now** · **This season** · **Next season**, plus a `ui/Select` for other years (only seasons with history or plans, per garden). When a season is selected, a month stepper "‹ May 2027 ›" appears right after the segments (before the select, so segments and stepper share a row beside the planner palette at 1280 px); prev/next are `ui/IconButton`s with `aria-label`.
- State lives in the URL (`?at=2027-05`, absent = Now), next to the existing `bed` param, so views can be linked and the back button works.
- **Now:**
  - Shows `bed.cells` (growing) as today.
  - Empty cells with a plan due within 14 days of `useToday()` show a ghost of it.
- **Month view:** `bedAt(bed, firstOfMonth, endOfMonth)`.
  - A cell shows the planting with the largest share of the month.
  - A corner dot marks a handover within the month; the aria-label names both plantings.
- **Past months:** read-only history. Cleared plantings can still be corrected in the inspector (dates, variety).
- **Optional** per-bed "Timeline" tab (`planner/BedTimeline.tsx`):
  - Rows = planting blocks, x-axis = months of the selected season.
  - Bars: solid = growing, hatched = planned, grey = cleared, red outline = overlap.
  - Styled like `SeasonTimeline`.

### 4.2 Creating a plan

- **Future month view, palette tap or drag onto a cell:** calls `addPlanting` with `status: "planned"` and `plannedDate = suggestPlannedDate(...)`, the first of:
  - the predecessor's expected end,
  - the plant's `transplant`/`sowOutdoors` window start (`getPhaseWindows`) inside the month,
  - the 1st of the month.
  - Validation runs `validatePlacement` on the `bedAt` view plus `plantingIssues`, with the same toast + undo pattern as `placeAt`.
  - Consecutive taps with the same plant and the same `plannedDate` extend one block.
- **Now view, cell occupied:** dragging onto it today says "cellTaken". It now offers "Plan after <crop>" (`plannedDate` = expected end).
- **CellInspector, "Plan next crop":**
  - Opens the palette in the sheet, sorted by rotation fit (rule 3.2) and `suitsEnvironment`.
  - Creates the plan with `successionOf` set and `plannedDate` = expected end. Applies to the whole block, or only the selected cell when the user chooses.
- **CellInspector timeline section:** lists every planting of the cell (past, current, planned) with status chips (`ui/Badge`) and actions: *Mark planted*, *Postpone 1 week*, *Skip*, *Delete plan*, *Clear*.

### 4.3 Visual distinction and accessibility

| Status | Look |
|---|---|
| growing | as today |
| planned | dashed outline, icon at 55% opacity, small calendar badge |
| overdue plan (`plannedDate < today`, still planned; `today` from `useToday()`) | amber dashed outline + clock badge |
| conflict | warning triangle overlay |

- Status is never shown by colour alone.
- Cell `aria-label`, built from translation keys with dates via `useFormat().formatDate` and counts as `count` plurals: "Lettuce, planned from 12 Aug, overlaps radish by 6 days".
- Issue messages and toasts use `count` plurals for cell counts and days ("6 cells", "1 day").
- `PlanningTimeBar` is a `role="group"` with a label.
- **Plan-mode banner:** whenever a month other than Now is shown, a persistent, visible banner sits under the time bar: "Planning May 2027: changes here do not affect what is growing now" with a *Back to now* button. Colour plus icon plus text, so it is clear without the screen reader.
- In addition, an `aria-live="polite"` line announces "Showing May 2027, planned view" on every change.
- Keyboard DnD is unchanged (`KeyboardSensor`).
- **Mobile:**
  - The existing bottom sheet (`[data-planner-sheet]`) hosts the inspector timeline and the plan-next palette.
  - Every new control is `min-h-11`; the time bar is one row where it fits and wraps otherwise (on phones the segments span the first row, long labels wrap inside them, the month stepper and the season select go below; nothing scrolls or is cut off, checked in all locales by `e2e/mobile-overflow.spec.ts` and `e2e/planner-layout.spec.ts`); the banner wraps.
  - Dragging keeps the `TouchSensor` delay.

### 4.4 Promotion, clearing, end of season

- **Promote** (`promotePlanting(gid, bedId, id, date = today, keys?)`):
  - Sets `plantedDate`, `status: "growing"`.
  - If growing plantings hold any of the keys, a confirm offers "Clear radish (6 cells) and plant lettuce?", which clears those keys (splitting if partial) with `clearedDate = date`.
  - Entry points:
    - the inspector, with a `ui/DatePicker` defaulting to today;
    - a new "Planned for this week" card on the Dashboard: *Planted* / *+1 week* / *Skip*;
    - Phase 4: completing a generated sow/transplant task.
- **Clear vs Remove:**
  - *Clear* (harvest finished) keeps history: `clearedDate`, optionally followed by a "log final harvest" deep link.
  - *Remove* (a mistake) deletes, as today's `removePlant`.
  - `handleClearBed` becomes Clear: every growing planting is cleared, and undo restores the plantings snapshot.
- **End season** replaces `archiveSeason`:
  - A `ui/Modal` lists the growing plantings. Perennials are always kept. Crops whose `harvestStatus` is still `"open"` (kale, leek …) are kept by default.
  - The clear date defaults to today. `garden.season` is still bumped for compatibility.
  - No snapshot copy is made. Undo restores the garden snapshot (§4.5).
- **What replaces season archives:** the history in `bed.plantings`.
  - The archive list becomes a "Seasons" list, per garden: one entry per `seasonOf` that has history, plans or an archive. Tapping a season opens the time bar at the middle of that season (July, or January for `locationLat < 0`).
  - For a season with a partially mapped archive, the entry shows the mapped beds from history and the beds not in `mappedBedIds` read-only from the archive, in one view. A season is never listed twice.

### 4.5 Undo

- Undo stays in `GardenPlanner` (and `GuildPicker`) through `useUndo`, one stack per component, max 20 entries, as today. The store gets no global undo.
- Single-bed actions (place, clear, auto-fill, resize, plan edits) snapshot `bed.plantings` and undo with `setBedPlantings(gid, bedId, snapshot)`.
- `endSeason` and `togglePath` change more than one bed's plantings (end season: every bed plus `garden.season`; path mode: `paths` plus plans across a path-editing session), so they take a **garden-level snapshot** and undo with `replaceGarden(snapshot)`, which runs `withPlantings` on every bed.
- **Hazard: undo after a sync adopt.** A snapshot taken before `applySnapshot` adopted remote data would overwrite the remote changes. `applySnapshot` therefore increments a non-persisted `syncEpoch` in the store.
- Undo has two entry points today, and both must respect the epoch: `useUndo` entries (path mode, l.309) and **toast undo actions**, which call the store directly and bypass `useUndo` (`GardenPlanner` l.408 delete bed, l.425 clear bed, l.435 remove plant, l.450 auto-fill, l.492 delete garden; `GuildPicker` l.35). A shared helper `guardUndo(fn)` in `hooks/useUndo.ts` captures `syncEpoch` when the undo is created and returns a function that runs `fn` only if the epoch is unchanged; otherwise it does nothing and shows the toast "Undo is no longer available: the garden was updated from sync" (`planner.undoStale`). `useUndo.push` wraps every entry with it, and every toast `action.onClick` is written as `guardUndo(() => …)`, with one exception: the delete undos `restoreBed` (l.408) and `restoreGarden` (l.492) stay unguarded. They are insert-only (they put the bed or garden back only when its id is missing and do nothing otherwise, `gardenSlice.ts` l.197–213), so they cannot overwrite what a sync brought in; they only bring back what the user just deleted, and blocking them would lose that data (the sync state no longer has it either). Besides the behavioural tests, a source-level test checks that every toast `action.onClick` in `GardenPlanner.tsx` and `GuildPicker.tsx` goes through `guardUndo`, except the two insert-only restores.

## 5. Migration, export, backend

### 5.1 Store v5 → v6 (`store/index.ts`) and the normaliser

The pure functions live in `lib/plantings.ts` and are unit-tested. Content ids use `h(...)` = cyrb53 in base36 over the `|`-joined fields (empty string for absent fields).

- **`groupCellsToPlantings(garden, bed)`**:
  - Groups `bed.cells` by `(plantId, variety, plantedDate, notes)` into growing plantings (`plannedDate` = `plantedDate` when set). Blocks keep the order of their first cell; keys keep their original order (§2.1).
  - Ids: `pl-m-${gardenId}-${bedId}-${h(plantId|variety|plantedDate|notes)}`. Grouping makes the field tuple unique per bed, so the id is a pure function of content, independent of array order; the uniqueness suffix (below) only applies on a hash collision.
  - Undated rows get `season = garden.season`; every row gets `origin: "migrated"`, `updatedAt: EPOCH`.
  - Cells with a future `plantedDate` stay growing (no visible change). PR 3 adds a one-tap "turn into a plan" hint.
- **`archiveToHistory(archive, garden)`** for an archive without `inHistory`, per archived bed whose id exists in the garden and is not in `mappedBedIds`. `archiveDay` = `format(new Date(archivedAt), "yyyy-MM-dd")` (date-fns, the user's local calendar day), not `archivedAt.slice(0, 10)`, which is the UTC day and would date an archive made at 00:30 in Berlin to the previous day:
  1. If the archived bed carries `plantings` (an older build archived a migrated bed, see below): every archived **growing** planting whose id is still growing in the live bed becomes `cleared` in the live bed, same id, `clearedDate = archiveDay`, `updatedAt = archivedAt` (a real user action at a known time, so it should beat stale copies).
  2. Archived cells not covered by step 1 (with equal fields per key) are grouped into `cleared` plantings: `clearedDate = archiveDay`, `season = archive.season` when there is no date, `origin: "archive"`, `updatedAt: EPOCH`, ids `pl-a-${gardenId}-${bedId}-${season}-${h(fields)}`.
  3. Ids that already exist are skipped (idempotent). The bed id is added to `mappedBedIds`; `inHistory = true` once every archived bed is mapped. A bed restored later (undo of a delete) is mapped on the next normalise.
- **`reconcileBed(garden, bed, stamp)`**, idempotent, decision table. `stamp` is the `updatedAt` for rows that reconcile creates, and existing rows it changes get `max(updatedAt, stamp)`:
  - `stamp = EPOCH` when normalising foreign or older-build data (`normalizeGardens`: migrate, import, sync, templates, restore), so a generated row never beats a real edit;
  - `stamp = now` when the new code itself hands over cells through `updateBed({cells})` in PR 1: Clear bed and its undo, auto-fill and its undo, the guild undo, the resize filter, the starter garden and the planner JSON import. These are real user actions and must win a later merge. A `cells` key passed by the new code always takes the cells-wins branch, whatever `cellsSig` says.
  - Consequence in PR 1: Clear bed deletes the growing plantings (cells-wins, legacy hard removal), and its undo hands the old cells back, so the restored crops come back as `pl-r-` rows instead of their `pl-m-` ids. Harmless until PR 3, because nothing links to planting ids before then (task links arrive in PR 6), and PR 3 switches these undos to `setBedPlantings` snapshots that keep ids.

  | State | Meaning | Action |
  |---|---|---|
  | `plantings` missing or not an array | old shape (older build's `addBed`, v1 backup, template) | `groupCellsToPlantings` |
  | `hashCells(cells) === cellsSig` | only the new code wrote this bed | **plantings authoritative**: `cells = deriveCells(plantings)` (repairs any bounds/path drift), plantings unchanged |
  | `cellsSig` missing or different | an older writer touched `cells` | **cells win for the growing layer** (below) |

  Cells-wins rules, per key K (in bounds, not a path), comparing **by fields** `(plantId, variety, plantedDate, notes)`, never by `plantingId`:
  - a growing planting covers K and `cells` has a row at K with equal fields → keep;
  - a growing planting covers K but `cells` has no row at K → K is removed from that planting (legacy hard removal); a planting left without keys is deleted;
  - a growing planting covers K but the row at K has different fields → K is **taken out of that block** (removed from it), and the row counts as uncovered;
  - uncovered rows whose fields equal those of an existing growing planting of the bed join it (keys appended), so an older build's `setCell` next to an existing block extends it instead of fragmenting the bed; when several plantings have equal fields, the rows join the one with the most keys, ties by the smaller id;
  - the remaining uncovered rows are **grouped by fields into blocks** (one block per field tuple, not one per cell), `origin: "reconciled"`, `updatedAt: stamp`, undated rows `season = garden.season`, ids `pl-r-${gardenId}-${bedId}-${h(fields)}`.
  - Planned and cleared plantings are never touched by cells-wins.
  - Finally `withPlantings` writes `cells` and a fresh `cellsSig`.
- **`resolveDoubleClaims(bed, preferIds?)`**: for a key claimed by several growing plantings, the claims are ranked, and the first rank that separates them decides (start = `plantedDate ?? plannedDate`, undated = earliest):
  1. a **real edit** (`updatedAt` ≠ EPOCH) beats a generated row (migration, archive, reconcile from foreign data);
  2. among real edits: the later start, then the newer `updatedAt`;
  3. among generated rows only: the **local side** (`preferIds`, the ids of the local garden's plantings, passed by `mergeGarden`; absent outside a merge), then the later start;
  4. finally the larger id, so the result is deterministic.

  **Known trade-off:** an older build's edits reach the new code only as changed `cells`, which `normalizeGardens` reconciles with `stamp = EPOCH`, so they rank as generated rows. A real edit made elsewhere in the new build beats them, even one made before the older-build edit. Accepted: older builds are a transition case, and EPOCH is what keeps v1 backups and stale snapshots from overwriting real edits.

  Rule 1 and 3 keep local data in place when an old backup or a stale device brings a dated row for a cell where the local crop is undated: the backup row is generated and comes from the remote side, so it loses even though its start is later. Each losing claim loses the key:
  - if its start is strictly earlier than the winner's, the key is split off into a `cleared` block with `clearedDate` = the winner's start (it plausibly stood there before). All keys one loser loses to the same winner go into **one** cleared block, with the loser's fields, `updatedAt` = the loser's `updatedAt`, and the deterministic id `${loserId}~c-${h(winnerId|winnerStart)}` (the dedupe suffix rule of step 2 below on a collision). Two devices normalising the same state therefore create identical history rows;
  - otherwise (same start, or both undated) the key is just removed from it, so no phantom history appears; a planting left without keys is deleted.
  - It runs inside `reconcileBed` (all branches, without `preferIds`) and inside `mergeGarden` (with `preferIds`).
- **`sanitizePlantings(bed)`**: incoming plantings are untrusted (imports, sync, templates, older builds). Per planting:
  - not an object, or `plantId` not a non-empty string ≤ 64 chars → dropped;
  - `id` not a string ≤ 128 chars → replaced by a content id as for reconcile;
  - `cells`: strings matching `^\d+-\d+$` only, deduplicated, `x < width`, `y < height` for growing/planned (history may keep out-of-bounds keys up to the bed's historic size, capped at 1,024 keys); empty → dropped;
  - dates: `^\d{4}-\d{2}-\d{2}$` and a real calendar day, else removed; `updatedAt`: valid ISO timestamp, else EPOCH;
  - `status` not in the enum, or violating the invariants → repaired from the dates (`clearedDate` → cleared; `plannedDate` without `plantedDate` → planned; else growing; planned with `plantedDate` → growing);
  - `variety` and `notes` are truncated, never dropped, at stored caps of 1,000 and 20,000 chars. The inputs limit new text to 100 and 2,000 chars (`maxLength`), so longer legacy values survive migration intact (decided in the PR 1 review). `season` `^\d{4}$`, `origin`/`method` in their enums, else removed; `successionOf` kept only if a string ≤ 128 chars;
  - at most 5,000 plantings per bed (cleared first, oldest first, are dropped above the cap); `cellsSig` kept only as a string ≤ 16 chars (otherwise removed, which selects the cells-wins branch, the safe default).
  - Unknown extra fields on an otherwise valid planting are kept (forward compatibility with a newer build); the file/sync size limit (5 MB) bounds them.
- **`normalizeGardens(gardens, archives, ctx)`** → `{ gardens, archives }`, in this order:
  1. `sanitizePlantings` on every bed that has `plantings`.
  2. **Global id dedupe**, walking gardens, beds and plantings in array order: the first occurrence keeps its id; a later occurrence in another bed becomes `${id}~${bedId}`, then `~2`, `~3` … while it still collides. This repairs older builds' `duplicateGarden`/`duplicateBed`, which clone plantings (and `cellsSig`) verbatim under new bed ids. The result is deterministic for a given state, so two devices normalising the same synced state agree. The uniqueness suffix for content ids uses the same rule.
  3. `archiveToHistory` for every archive without `inHistory` of an existing garden, **sorted by `archivedAt` ascending**. Two seasons archived by older builds are then converted in the order they happened: the first archive clears the crops it saw, the second only those planted after it, and no `clearedDate` precedes an earlier season's.
  4. `reconcileBed(garden, bed, EPOCH)` on every bed (including `resolveDoubleClaims`).
  - It is deterministic and never draws random ids: every id it creates is a content hash (`pl-m-`, `pl-a-`, `pl-r-`, `~c-`) or a dedupe suffix. `newPlantingId` / the random UUID in `splitPlanting` is used only for user-initiated splits and new plantings in slice actions, never inside the normaliser, `reconcileBed`, `resolveDoubleClaims` or `mergeGarden`.
  - It is idempotent (`normalize(normalize(s))` deep-equals `normalize(s)`) and cheap (a test bounds the 10-year heavy fixture of §5.4 below 50 ms on CI).

**An older build archiving after the migration.** Sequence: (1) the new build has migrated the state to plantings and written v6; (2) an older build (stale PWA, second device) runs `archiveSeason`: the archive's `beds` are a deep copy that includes `plantings` and `cellsSig`, the live beds get `cells: []` (plantings kept), `season` is bumped, and zustand writes version 5; (3) the next load in the new build runs `migrate` because 5 < 6; `normalizeGardens` step 3 finds the archive without `inHistory` and turns the archived growing plantings into cleared ones in the live beds (same ids, `clearedDate` = `archiveDay`), plus `pl-a-` rows for cells the old build added before archiving; (4) step 4 then sees `cells: []` with a mismatching `cellsSig`, but no growing claims remain, so nothing is deleted. The season is converted, not lost.

**Where the normaliser runs:**
- `migrate`: `if (version < 6)` → `normalizeGardens(state.gardens, state.seasonArchives, ctx)`. `seasonArchives` is kept, not deleted. Because every older build writes its own version on every save (§0), any older-build edit makes the next new-build load run this again; there is no persist `merge` hook.
- `importAllData` (overwrite and merge), `applySnapshot` (sync adopt and merge), `importTemplateToStore`, the planner JSON import, `restoreBed`, `restoreGarden`.
- `PERSISTED_KEYS` needs no new key: `plantings` and `cellsSig` live inside `gardens`.
- The units PR's v5 `migrate` must pass unknown higher versions through unchanged, so that an older build keeps working on a v6 state; PR 1 adds a test for the v4 and v5 code paths with a v6 payload.

**New ids at runtime:** `newPlantingId()` = `pl-${crypto.randomUUID()}`, falling back to `pl-${Date.now().toString(36)}-${random 8 base36 chars}` where `crypto.randomUUID` is missing (it requires a secure context; the Docker image served over plain http on a LAN is not one).

### 5.2 Export/import

- `GardenerExport.version: 1 | 2`. `buildExportData` writes 2.
  - Gardens carry `plantings`, `cellsSig` **and** the derived `cells`, so an old app importing a v2 backup still gets current crops (it ignores `plantings`; `validateExportFile` accepts any number).
  - **Archives:** until the lifecycle PR (PR 4), **every** archive is exported in full, including the ones with `inHistory`, so that restoring the backup in an older build keeps the archive list. PR 4 strips `beds` from `inHistory` archives (in the store and the export: `beds: []`, headers `season`, `gardenId`, `gardenName`, `archivedAt`, `mappedBedIds`, `inHistory` kept) and keeps only the unmapped beds of partially mapped archives. That frees the largest storage consumer (§5.4); older builds see an archive entry with no beds, which they render as an empty season.
- Import, overwrite: `{ gardens, archives } = normalizeGardens(data.gardens, data.seasonArchives, ctx)`.
- Import, merge: gardens new by id are added normalised. Gardens present on both sides go through `mergeGarden(local, incoming)` (§5.3) instead of keeping the local garden wholesale. Archives merge by `gardenId-season` with `mappedBedIds` unioned.
- **v1 backup merged over a state with edits:** ids are assigned once and kept through edits: changing the variety, notes or date of a migrated planting updates the row in place, so it keeps its `pl-m-` id and gets a real `updatedAt`. The backup normalises to the same `pl-m-` ids (they are content hashes of the state at migration, which the backup still holds) with `updatedAt: EPOCH`, so for every planting on both sides the local, edited row wins by `updatedAt`, and unchanged rows tie and stay local. Only plantings with ids the backup cannot know differ: blocks split off locally (UUIDs) and reconciled blocks (`pl-r-`). Where such a local planting and a backup row claim the same cell, `resolveDoubleClaims` decides by the ranking above: a real local edit beats the generated backup row (rule 1), and among generated rows the local side wins (rule 3). Local edits always survive.
- Update `makeExport()` in `src/test/dataExportImport.test.ts` with v1 and v2 fixtures.

### 5.3 Backend and sync

- **Backend:** no schema change. The snapshot is stored verbatim, and `SyncPayloadSchema` is `.loose()`.
  - Add a backend test that a garden with `plantings` and `cellsSig` round-trips through `state_snapshot` and the `gardens` table.
  - Gardens are stored twice (snapshot + `gardens` table), so backend disk use for gardens is about twice the client figure in §5.4. Not a limit problem; deduplicating it is a separate backend follow-up.
- **Client sync** (`useBackendSync.applySnapshot`):
  - Run `normalizeGardens` on remote gardens and archives in both modes.
  - In `"merge"` mode, gardens present on both sides go through **`mergeGarden(local, remote)`** (shared with merge import):
    1. Garden fields: local wins (as today).
    2. Beds: union by id. For a bed on both sides the bed fields (name, size, `paths`, environment, …) are local-wins; beds only on one side are kept.
    3. Plantings of a bed on both sides: `mergePlantings(local, remote)` = union by id; on conflict the newer `updatedAt` wins, local wins on a tie.
    4. The winning `width`/`height`/`paths` re-filter growing and planned keys (history keeps them), as on a local resize or path toggle.
    5. `resolveDoubleClaims(bed, preferIds = local planting ids)`, then `withPlantings` (fresh `cells` and `cellsSig`).
  - **Deletion semantics:** the both-changed merge is a union, as `mergeById` is today. A bed deleted on one device and present on the other comes back; a hard-deleted plan can come back. That is accepted and documented, because the normal actions (skip, clear, end season) are status changes, not deletes, and merge to the right state by `updatedAt`. Garden deletion keeps today's behaviour.
- **Fix the archive merge bug (PR 1):** key archives by `gardenId-season` (as `dataImport` already does) instead of `mergeById`; on a key on both sides, local wins and `mappedBedIds` are unioned. Test: a local state with one archive merged with a remote state with two others keeps all three.

### 5.4 Size budget

Assumptions: ids as in §5.1 (13-digit garden and bed ids, so a migrated id is ~44 chars, a UUID id ~39); a block ≈ 205 B of JSON for a growing row and ≈ 235 B for a cleared one (id, plantId, status, `plannedDate`, `plantedDate`, `clearedDate`, origin, `updatedAt`), + 8 B per cell key; history is almost all cleared rows, so the table uses 235 B; a derived cell row ≈ 66 B today + ~60 B for `,"plantingId":"…"` ≈ 126 B; an archived bed copy ≈ 66 B per cell (PR 1's `archiveSeason` strips `plantings`, `cellsSig` and `plantingId` from the copy, otherwise each archive would also copy all earlier history and grow quadratically); an archive header after PR 4 ≈ 150 B.

| | Typical: 5 beds, 120 cells, 2 cycles, ~30 blocks/yr of ~4 cells | Heavy: 20 beds, 1,200 cells, 3 cycles, ~300 blocks/yr of ~12 cells |
|---|---|---|
| History per year | 30 × (235 + 32) ≈ 8 KB | 300 × (235 + 96) ≈ 99 KB |
| History after 10 years | ≈ 80 KB | ≈ 0.99 MB |
| Derived `cells` (constant) | 120 × 126 ≈ 15 KB | 1,200 × 126 ≈ 151 KB |
| Archives per season, until PR 4 strips them | ≈ 8 KB | ≈ 80 KB |
| Archives after 10 years, stripped (PR 4) | ≈ 2 KB | ≈ 2 KB per garden |
| **Gardens + archives, 10 years, after PR 4** | **≈ 95 KB** | **≈ 1.15 MB** |
| Same, if archives were never stripped | ≈ 175 KB | ≈ 1.95 MB |

- localStorage quotas count UTF-16 code units (about 5 M per origin in Chromium and Firefox); `express.json`'s 5 MB limit counts UTF-8 bytes. The JSON is almost all ASCII, so both are about the JSON length; non-ASCII in `notes`/`variety` costs 2 UTF-8 bytes but 1 code unit. Budgets are therefore measured in UTF-8 bytes, the stricter of the two.
- **Fixture test (PR 1, tightened in PR 4):** `src/test/sizeBudget.test.ts` generates a deterministic 10-year heavy state (with umlauts in notes) and asserts `TextEncoder` length of `JSON.stringify({ gardens, seasonArchives })` < 1.5 MB with PR 4's stripping applied. Until PR 4 the same test asserts the per-season archive growth stays ≤ 100 KB.

## 6. Hooks for later phases

### 6.1 Forecast of planned crops (Phase 4)

- `forecastPlanting(p, bed, ctx)`: kg = Σ `plantAreaM2` over `p.cells`, scaled like `bedPlantAreas` against the `bedAt` view of its occupancy, × `expectedYieldKgPerM2`. It is spread over `occupancy().harvest` months with the same `windowMonths` as `sufficiency.ts`.
- `calculateSufficiency` gains a separate `planned` series. The headline stays on current crops.

### 6.2 Generated lifecycle tasks

- Additive `Task` fields:

```ts
source?: "user" | "plan" | "succession";
plantingId?: string;
/** "<plantingId>:<kind>:<n>"; also the task id for plan tasks → idempotent. */
generatedKey?: string;
/** Set by updateTask when a user edits a generated task; generation never touches it again. */
userEdited?: boolean;
```

- The pure function `planTasks(p, plant, bed, ctx): DesiredTask[]` (`lib/planTasks.ts`) produces these kinds:
  - `sow_indoors`: `plannedDate − (transplantWeeks − sowIndoorsWeeks)` weeks;
  - hardening off;
  - `transplant`/`sow_outdoors` at `plannedDate`;
  - `fertilize` every 3–4 weeks for heavy feeders (rotation group 0);
  - `harvest` at `harvest.start`;
  - clear at `end`.
- `syncPlanTasks(tasks, desired)`:
  - adds missing tasks;
  - updates due date and title of tasks that are not `userEdited` and not completed;
  - deletes non-edited, open tasks whose planting or kind disappeared;
  - never touches completed or `userEdited` tasks.
- It runs on planting changes and when settings (`lastFrostDate`) change.
- **iCal:** `ical.ts` uses `task.id` as the UID, and plan tasks use `generatedKey` as their id, so UIDs stay stable while a plan's dates move. `splitPlanting` gives the new block a new planting id, so its tasks get new keys and new UIDs: subscribed calendars see the moved cells' events deleted and re-created. Accepted and noted in the PR; the original block keeps its UIDs. The same applies to the id dedupe of §5.1 for plantings cloned by older builds.
- Completing a `transplant`/`sow_outdoors` plan task calls `promotePlanting`.
- A setting chooses "generate automatically" or "suggest only".
- The backend task foreign key already requires `gardenId`, which plan tasks have.

### 6.3 Analytics (Phase 5)

- `HarvestEntry.plantingId?`: `CellInspector`'s harvest deep link passes `cell.plantingId`.
- Older entries are attributed by `attributeHarvest(entry, bed.plantings)`: same `bedId` + `plantId`, entry date within `[start, slackEnd]`, the latest start wins.
- Planned vs actual per planting, bed and season: forecast (§6.1) vs attributed harvests.
- Plan adherence: `plannedDate` vs `plantedDate`; skipped = cleared without `plantedDate`.
- Bed use: cell-days of occupancy per month divided by usable cell-days.

## 7. Implementation plan (independently mergeable PRs)

All PRs assume #119 (five locales) and the units/currency PR (persist v5) are merged.

### PR 1: model + derived view + migration (no visible change)
- **Scope:**
  - Types from §1 (`plantings`, `cellsSig`, `mappedBedIds`, `inHistory`).
  - `lib/plantings.ts`: `deriveCells`, `hashCells`, `withPlantings`, `groupCellsToPlantings`, `sanitizePlantings`, `resolveDoubleClaims`, `reconcileBed`, `archiveToHistory`, `normalizeGardens`, `splitPlanting`, `newPlantingId` (`crypto.randomUUID()` with fallback).
  - Store: the next persist version (v6 at the time of writing); `migrate` runs `normalizeGardens` for `version < 6`. No `merge` hook.
  - `gardenSlice`: every action reimplemented on plantings with the same signatures, all through `withPlantings`. `updateBed({cells})` goes through `reconcileBed`'s cells-wins branch. Duplicates re-id plantings and copy only growing + planned. Add `setBedPlantings` and `replaceGarden`.
  - `archiveSeason` keeps writing the snapshot (without `plantings`/`cellsSig`/`plantingId`) and also clears the growing plantings into history, marking the archive `inHistory` with all bed ids in `mappedBedIds`.
  - Normalise in `dataImport`, `useBackendSync.applySnapshot`, `sharing.importTemplateToStore`, the planner JSON import, `restoreBed`, `restoreGarden`.
  - Export version 2, still exporting all archives in full.
  - **Fix the pre-existing sync bug:** archives merge by `gardenId-season`, not `mergeById` (§5.3).
- **Files:** `types/garden.ts`, `lib/plantings.ts` (new), `store/gardenSlice.ts`, `store/index.ts`, `lib/dataExport.ts`, `lib/dataImport.ts`, `hooks/useBackendSync.ts`, `lib/sharing.ts`, `components/planner/GardenPlanner.tsx` (JSON import only).
- **Tests:**
  - New `src/test/plantings.test.ts`:
    - grouping determinism: a permuted `cells` order produces the same ids;
    - invariants after every function; reconcile idempotence (`reconcile(reconcile(b))` deep-equals `reconcile(b)`) and `normalize(normalize(x))` deep-equals `normalize(x)` over all fixtures;
    - **two simulated devices** normalising (and merging) the same state produce deep-equal results, including double claims that split off cleared history (`~c-` ids, one block per loser and winner, the loser's `updatedAt`); the normaliser never calls `newPlantingId` (spy);
    - the reconcile decision table: matching `cellsSig` keeps plantings (and planned/cleared) untouched; mismatch applies cells-wins; a changed field at one key takes it out of its block; an older build's adjacent `setCell` joins the existing block; uncovered cells of one crop form one block, not one per cell;
    - double claims: no key is claimed twice after `normalizeGardens` (invariant test over all fixtures); the ranking (real edit over generated, then later start / newer `updatedAt`; among generated rows the local side, then later start); earlier loser cleared at the winner's start, equal start removed;
    - **undated local crop + old dated backup row in the same cell** (both generated) merged → the local crop stays growing and the backup row is dropped;
    - `reconcileBed` stamps: EPOCH from `normalizeGardens`, `now` from `updateBed({cells})`; a Clear-bed undo in PR 1 restores the crops as `pl-r-` rows with a real `updatedAt`;
    - older build's `duplicateBed`/`duplicateGarden` on new data → ids re-assigned as `${id}~${bedId}`, globally unique, same result on a second run;
    - older build's `archiveSeason` on new data → the season appears as cleared history with the original ids, nothing lost (the §5.1 sequence);
    - **two seasons archived by older builds** before the new build loads again, archives stored out of order → converted by `archivedAt` ascending: each season's crops cleared on their own archive day, nothing cleared twice;
    - `archiveDay` is the local calendar day (test with `TZ=Europe/Berlin` and an archive at 23:30 UTC);
    - partially mapped archive (one bed deleted) → `mappedBedIds` holds the rest, `inHistory` unset; restoring the bed maps it;
    - hostile import shapes: non-array `plantings`, non-string ids, keys like `"1-1; drop"`, `"-1-2"`, `"99999-1"`, 100k keys, invalid dates, status/date contradictions, prototype keys (`__proto__`), oversized notes, 10k plantings → sanitised, no throw;
    - property tests (seeded generator, no new dependency): `splitPlanting` preserves the key multiset and derived cells; `reconcileBed` of random cell edits on random plantings yields `deriveCells(result) ≅ edited cells` and keeps all invariants.
  - New `src/test/migration.test.ts`:
    - v4 and v5 fixtures → v6; `deriveCells` equals the original `cells` stably partitioned by block (identical when blocks do not interleave), minus `plantingId`; `BedCropList` rows (plant order, anchor cell, counts) identical before and after;
    - **downgrade round trip through real zustand** (`createJSONStorage` over an in-memory storage): new build writes v6 → an "old build" store (v5 options, no `plantings` handling) edits `cells` and writes v5 → new build hydrates, `migrate` runs, the edit is reflected in plantings, untouched beds keep their planned/cleared rows;
    - the v5 `migrate` passes a v6 payload through unchanged.
  - Extend `store.test.ts` (each action preserves `cells` semantics and `cells === deriveCells(plantings)`, `cellsSig === hashCells(cells)` after every action).
  - Extend `dataExportImport.test.ts`: v1 backup → normalised; v2 round trip; **v1 backup merged over a state with edits keeps the edits** (EPOCH `updatedAt`); export → restore keeps the full archive list, including `inHistory` archives.
  - Extend `sync.test.ts`: old-client snapshot (no `plantings`) adopted and merged; archives merge (the bug fix).
  - New `src/test/sizeBudget.test.ts` (§5.4).
  - Existing E2E must pass unchanged (their v3/v4 seeds go through `migrate`).
- **Risk:** medium-low. Every consumer still reads `cells`. The main risks are a slice write that forgets `withPlantings` (caught by the after-every-action assertion) and the older-build paths, covered by the round-trip tests above.

### PR 2: occupancy and conflict engine (pure, no UI) + per-planting merge
- **Scope:**
  - `lib/occupancy.ts`: `seasonOf`, `seasonStart`, `occupancy`, `plantingsAt`, `bedAt`, `plantingIssues` (§3.1–3.2, including `clearOverdue`, `tooLate`, `shortWindow`), `suggestPlannedDate`.
  - `ROTATION_BREAK_YEARS` in `data/plantFamilies.ts`.
  - `mergeGarden` / `mergePlantings` (§5.3), wired into the both-changed path of `useBackendSync` and into merge import.
- **Gates:** builds on PR 1's `resolveDoubleClaims` (a union of two devices' plantings can claim one cell twice) and EPOCH `updatedAt` on generated rows (so a v1 backup or a stale device never beats real edits). Both must be merged and tested first.
- **Tests:** `src/test/occupancy.test.ts`, as a table of the §2.2 cases and §3 rules:
  - handover on the same day;
  - tight (late grace);
  - `tooLate` for a tender crop whose harvest starts after the protected first frost (a non-continuous one, `frostCut` false, and a continuous one collapsed to its start day); `shortWindow` for a tomato planted so late that less than 14 days remain; no `shortWindow` for kale (`FROST_HARDY`);
  - `tooEarly`/`tooLate` at `locationLat < 0`: a March planting uses the frost of the season that started the previous July;
  - growing crop past its expected end: end = today, `clearOverdue`;
  - perennial occupancy;
  - undated legacy growing: start from `season`, else `garden.createdAt`;
  - skipped plans ignored;
  - `seasonOf`/`seasonStart` at `locationLat` > 0 and < 0 (season boundary in July);
  - rotation: same family, cell-level vs bed-level fallback, container exempt, break years, southern-hemisphere season assignment;
  - `bedAt` + `validatePlacement` on a future month.
  - `mergeGarden` tests: LWW by `updatedAt`, local wins on a tie, beds union, local bed fields win, remote plans outside the local (smaller) bed or on a local path are filtered, **no double claims after merge**, deletion union documented by a test.
- **Risk:** medium. No UI, but it changes the semantics of sync's both-changed path and of merge import (from "local garden wins" to per-planting merge).

- **Decided during implementation (these refine §2.2, §3 and §5.3):**
  - A skipped plan is `cleared`, without `plantedDate`, **with** a `plannedDate`. Undated legacy and archive history rows (no `plannedDate`) therefore still count for crop rotation.
  - `plantedHarvestWindow` takes an optional `frostDay`. `occupancy` passes `seasonStart(seasonOf(date))`, so southern-hemisphere plantings use the frost of their own season.
  - A growing row's date is `plantedDate ?? plannedDate`. An undated growing row without a fallback window occupies its cells until today.
  - Redundant warnings are suppressed:
    - `shortWindow` only fires with `frostCut` and only when `tooLate` did not fire.
    - `rotationBreak` is skipped only when `rotationSameFamily` fired at cell level.
    - `rotationOrder` is skipped when `rotationSameFamily` fired.
    - Bed-level same-family hits use their own message (`…_bed`).
  - Past overlaps are not reported: no `occupied`/`overlap` pair when the later planting is already cleared.
  - Season-fit rules (`tooEarly`, `tooLate`, `shortWindow`) apply to planned plantings only; `clearOverdue` applies to growing ones only.
  - `bedAt`:
    - shares are counted in calendar days, so DST does not tip the result;
    - on equal shares the later start wins;
    - planned rows carry `plannedDate` as `plantedDate` in the view;
    - the view bed is display-only and is never written back.
  - `bedIssues(bed, ctx)` checks all current plantings of a bed with a per-planting occupancy cache.
  - Merge (`mergeGardenStates`) normalises incoming gardens together with their archives **before** the merge. An older build's archive on the other side then clears its crops with a real `updatedAt`.
  - Merge import and both-changed sync are unions per planting, so a deleted bed or plan can come back. The merge-import description in the UI says so: "per crop the more recent change wins; nothing is deleted".

**Decided while implementing PR 6 (refines the list above):**
- **What gets generated:** the plan tasks a planting wants depend only on the plan, never on today. Today only gates whether a missing task is still created:
  - the planting task of a plan is always created, even when overdue;
  - a harvest task is created while its window is open;
  - other tasks only until their day.
  An existing task is never removed because its day passed.
- **Growing crops** want only fertilize, harvest and clear. Promoting a plan removes its open, unedited sowing tasks; undo brings them back with the same ids.
- **Perennials** and crops with no harvest window get only their planting task.
- **Fixed values:**
  - Fertilize every 28 days from planting, for heavy feeders only, stopping 2 weeks before the harvest ends, at most 8 times.
  - Harden off 7 days before transplanting, only when seedlings are at least 3 weeks old, and not in greenhouse, polytunnel or windowsill beds.
  - A planting without a method counts as transplant when the plant has a transplant date.
- **Titles** are plain text in the current language. Unedited open tasks are re-rendered on a language change.
- **Deleted plan tasks** leave a tombstone on the planting (`dismissedTasks`, `"<kind>:<n>"`, at most 64). This applies to completed tasks too. Merge unions both sides' tombstones; undo and "Add" lift them.
- **`userEdited`** is set by any real change except completing, including a move to another garden or bed and a manual reopen.
- **Completing the transplant or sow-outdoors task** promotes the plan. It asks first when crops are on the cells. One undo reverts the planting, the task and the plan tasks the sync removed.
- **Modes:**
  - auto: creates and maintains tasks;
  - suggest: maintains existing tasks and shows the missing ones (Add, Dismiss, Add all);
  - off: leaves everything as it is.
  The old "Suggest tasks" action is offered only in off mode.
- **Store version 8:** existing users start in suggest, new installs in auto.
- **Sync:** a store subscription that waits for hydration and recomputes a garden only when its beds or a date input change. Import writes settings and data in one `set`.
- **Backend:** the task schema caps lengths and requires dates to start with `YYYY-MM-DD`.

**Decided while implementing PR 7 (§6.1):**
- **Signature:** `forecastPlanting(p, bed, ctx)` takes `OccupancyCtx` plus `gridCellSizeCm`. It is pure and returns null for unknown crops and skipped plans.
- **Area and density:**
  - Area is `plantAreaM2` per usable cell.
  - The density factor follows `bedPlantAreas` on the `bedAt` view of the planting's own window. This is conservative: crowding counts for the whole window.
  - A cell shared with another planting in that window is credited by the plan's share of the occupied days there.
- **Harvest months:** calendar months *with their year*, taken from `occupancy().harvest`. Perennials keep their kg but get no months.
- **What counts:** only planned rows. Overdue plans whose harvest has already ended are left out. Plans change no headline figure.
- **Display:**
  - Totals are grouped by the season of the plan's first day in the bed. This season and the next are shown as text.
  - The monthly chart shows the plans' months in the shown calendar year, from the current month on, as a hatched, labelled series.
  - Plans are computed once (`usePlannedForecasts`) and passed into `calculateSufficiency`.

**Decided while implementing PR 8 (§6.3):**
- **`HarvestEntry.plantingId?`**
  - The planner's "Log harvest" link passes the cell's planting.
  - The harvest dialog keeps it only if that planting exists in that bed with that crop, and drops it when the plant or bed changes.
  - Import and backend drop an invalid id but keep the entry.
- **Attribution**
  - An explicit, valid `plantingId` wins; plans included.
  - Otherwise only growing and cleared plantings of the same bed and crop are candidates. Plans never are.
  - The entry day must fall inside [occupancy start, window end]:
    - cleared: the window ends on `clearedDate`;
    - growing with a harvest window: it ends at `harvestOpenUntil` and is never extended to today;
    - open-ended: no end.
  - The latest start wins; ties go to the larger id. Stored entries are never written.
- **Season of a harvest:** an attributed harvest belongs to its planting's season. Unattributed harvests and harvests of open-ended crops count in the season of their date.
- **Planned vs actual**
  - Planned is `forecastPlanting().kg`; actual is weighed harvests.
  - Bed totals cover live beds. Kg from deleted beds or with no bed, unattributed kg and entries without a weight are reported separately.
  - Perennials count in every season they stand (at most 30). A planned perennial counts only in its own season.
  - kg/m² divides by the sum of credited areas, so successions each count their area.
- **Plan adherence:** on time (±7 days), early, late, skipped, open, overdue. Plantings without a `plannedDate` are counted apart.
- **Bed use**
  - Occupied cell-days divided by usable cell-days (`usableCells`: in bounds, not a path; today's size and paths). A cell held by two plantings on one day counts once.
  - Plans never count before today. Future months are labelled "planned".
- **Ranking**
  - A season counts only if the garden has a weighed harvest in it.
  - The running season is shown as "so far". It is left out of best, change and the mean (the mean uses finished seasons when there are any).
  - A ranking needs at least 2 counted seasons.
- **UI:** a "Season review" tab in the self-sufficiency section (`/analytics`).
- **Performance:** occupancy is cached per planting object for one context. Forecasts run on the bed's time neighbours, and are pinned equal to the full-bed forecast.

### PR 3: planner time navigation and creating plans
- **Scope:**
  - `PlanningTimeBar` (`SegmentedControl`, `Select`, `IconButton`) with the `?at=` param, per garden, and the plan-mode banner.
  - `GardenPlanner` builds the `bedAt` view for every child (`BedGrid`, `BedStats`, `BedCropList`, `GuildPicker`, `PrintBedLayout`, `PlannerDialogs` shrink check), with `today` from `useToday()`.
  - Planned and overdue rendering in `BedGrid`.
  - Palette tap or drag in future months → `addPlanting`.
  - "Plan after current crop" for occupied cells.
  - `CellInspector` timeline section with *Plan next crop*, *Delete plan*, *Postpone*, and the issues from `plantingIssues`.
  - The undo paths in `GardenPlanner` and `GuildPicker` switch to `setBedPlantings` snapshots; path mode to garden snapshots; `guardUndo` with `syncEpoch` for `useUndo` entries and every toast undo action (§4.5).
  - Translations in all five locales (de/en/es/fr/sv), counts as `count` plurals, dates via `useFormat().formatDate`.
- **Files:** `planner/PlanningTimeBar.tsx` (new), `GardenPlanner.tsx`, `BedGrid.tsx`, `CellInspector.tsx`, `BedCropList.tsx`, `BedEditor.tsx`, `BedOverviewCard.tsx`, `GuildPicker.tsx`, `hooks/useUndo.ts` (epoch), `store/gardenSlice.ts` (`addPlanting`, `updatePlanting`, `deletePlanting`), `public/locales/*`.
- **Tests:**
  - Component tests: time bar a11y labels; the banner is visible in month mode and absent in Now; a planned cell's aria-label with a formatted date and a pluralised count.
  - Undo tests: a `useUndo` entry and a toast undo action (clear bed, auto-fill) recorded before a sync adopt both do nothing after it and show `planner.undoStale`; delete-bed undo still re-inserts the bed after a sync that did not bring it back; the same undos work without a sync in between.
  - `i18n.test.ts` stays green for all five locales.
  - New `e2e/seasonal-planning.spec.ts`: switch to next season, drag lettuce onto a cell, back to Now shows the bed unchanged, the overlap warning appears when planning before the current crop ends; also at mobile viewport (sheet).
- **Risk:** medium (largest UI change). Mitigated because Now is exactly the current behaviour.

### PR 4: lifecycle (promote, clear, end season) and replacing the archive list
- **Scope:**
  - `promotePlanting` (with the clear-occupants confirm), `clearPlanting`, `skipPlanting`, `endSeason` (garden-level undo).
  - "Clear bed" becomes Clear (history), "Remove" stays a delete.
  - End-season dialog replaces the "Archive season" menu entry.
  - The "Seasons" list per garden from history, merging partially mapped archives (§4.4).
  - Strip `beds` from `inHistory` archives in the store (normaliser step) and in the export (§5.2).
  - Dashboard card "Planned for this week".
  - Hint for legacy future-dated growing cells: "turn into plan".
  - `archiveSeason` is removed from the store API; `seasonArchives` stays read-only.
- **Tests:**
  - Slice tests: promote splits a block, clears occupants, undo restores; `endSeason` keeps perennials and open harvests, undo restores the garden.
  - Seasons list: a partially mapped season is listed once, with mapped beds from history and the rest from the archive.
  - Export after PR 4: `inHistory` archives keep their headers with `beds: []`; an older build's import of it does not throw.
  - `sizeBudget.test.ts` switches to the 1.5 MB 10-year assertion.
  - E2E: plan → mark planted → appears in Now; end season → the past season is viewable.
- **Risk:** medium. This is the user-visible semantic change from archive to history; covered by migration tests from PR 1.

### PR 5: crop rotation across seasons + bed timeline
- **Scope:**
  - `CropRotation` rewritten on history and plans: last season, this season, planned next season with on-track/conflict per bed, using the `rotation*` rules and `seasonOf`.
  - Optional `BedTimeline` tab.
  - `SeasonTimeline` can show past years from history.
- **Tests:**
  - Component test for `CropRotation` with a two-season fixture, northern and southern hemisphere.
  - `plantFamilies.test.ts`: `ROTATION_BREAK_YEARS` keys are valid families.
- **Risk:** low.

### Follow-ups (Phase 4/5, separate milestone)

- PR 6: task generation (§6.2) + settings toggle.
- PR 7: forecast of planned crops (§6.1).
- PR 8: analytics (§6.3) with `ui/charts`.
- Backend: store gardens once (drop the duplicate in `gardens.data` or the snapshot), §5.3.

### Critical files for implementation
- src/types/garden.ts
- src/lib/plantings.ts (new)
- src/store/gardenSlice.ts
- src/store/index.ts
- src/lib/season.ts
- src/components/planner/GardenPlanner.tsx
- Also relevant: `src/lib/dataImport.ts`, `src/lib/dataExport.ts`, `src/hooks/useBackendSync.ts`, `src/hooks/useUndo.ts`, `src/components/planner/CropRotation.tsx`, `src/components/planner/CellInspector.tsx`, `src/components/planner/BedCropList.tsx`
