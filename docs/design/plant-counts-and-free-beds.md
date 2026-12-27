# Design: plant counts, square-foot beds and free beds (issues #141 and #125)

Status: proposal, reviewed (6 rounds); open questions in §14 go to the contributors · Base: `main` at `a69dfdb` (persist v8, export v2, seasonal planning, property map and IoT merged) · Target file: `docs/design/plant-counts-and-free-beds.md`

Two contributor requests need the same change to the model:

- **#141 (square-foot gardening, "SFG"):** a bed with its own square size (for example 1 ft = 30.48 cm) and a plant count per square ("9 carrots in a square").
- **#125, comments by jc-23 ("free beds"):** a planting is a rectangle on a 10 cm grid, sized from the crop's spacing (a squash of 100 × 150 cm, a garlic row of 120 × 20 cm), with several plants per station (multi-sowing). Later: intercropping (corn, beans and squash on the same ground).

Both break today's assumption that **one planner cell holds one plant**. The owner's answers in both issues set the direction: an optional plant count on `Planting`, an optional footprint for free beds, an optional `cellSizeCm` on `Bed` that falls back to the global `gridCellSizeCm`, `bedFootprintCm` taking the bed's own size, one shared helper `plantsInPlanting(planting, plant)` for every consumer, a default count from `spacingCm`, sanitising in merge, import and sharing, no persist version bump, and intercropping as a follow-up. This document turns that into one model and a staged plan. §2 marks what the owner already decided and what this document proposes.

## 0. Where things stand (what I read)

- **Model** (`src/types/garden.ts`):
  - `Planting` is the source of truth: one sowing of one crop over a list of cell keys (`cells: CellKey[]`, `"x-y"`), with `status`, dates, `updatedAt` and a few optional fields. No count, no footprint.
  - `Bed.width` / `Bed.height` count cells. `Bed.cells: CellPlanting[]` is a derived, persisted projection of the growing plantings; `Bed.cellsSig` is its hash. `Bed.paths` holds keys too. `Bed` has no size of its own.
- **Cell size:** `gridCellSizeCm` is one global setting (`store/settingsSlice.ts` l.40, default 30 cm, 12 in for a first run in imperial, l.106). Settings accepts 10–100 cm (`SettingsPage.tsx` l.244–250) and offers 6/12/18/24 in presets in imperial (l.45). It is synced (`useBackendSync.ts` l.63) and exported (`dataExport.ts` l.126). A change resizes every bed, because beds count cells.
- **Projection and its guard** (`src/lib/plantings.ts`):
  - `deriveCells` (l.202): growing plantings only, one row per usable key, first claim wins. Every row copies `variety`, `plantedDate` and `notes` (up to `LIMITS.notes` = 2,000 characters from the inspector) and gets `plantingId`.
  - `hashCells` (l.225) hashes `cellX, cellY, plantId, variety, plantedDate, notes`, nothing else.
  - `reconcileBed` (l.577): plantings win when `hashCells(cells) === cellsSig`, otherwise an older writer touched `cells` and `applyCellsWins` (l.519) brings the growing layer in line, removing growing keys that have no matching row (l.529–539). Then `resolveDoubleClaims` (l.417) and `withPlantings` (l.232).
  - **The new code hands over cells too:** `updateBed({ cells })` (`gardenSlice.ts` l.299) always takes the cells-wins branch (`handOverCells`, l.564). Auto-fill builds its rows from `bed.cells` (`GardenPlanner.tsx` l.546–551), so whatever `bed.cells` holds in memory decides which growing keys survive.
- **Unknown fields survive:** `sanitizePlanting` (l.290) copies every field except prototype keys before it checks the known ones (l.295–299). `shapeGardens` (l.662) spreads each bed (`{ ...b, cells: … }`). `applyFields` (`gardenSlice.ts` l.152), `splitPlanting` (l.800), `copyPlantings` (gardenSlice l.177) and every `{ ...p, cells }` rewrite spread the planting. A new optional field therefore travels through older builds, imports and merges, including across a change of crop (see §3.2).
- **Writers that change a planting's keys** (each spreads the planting and sets new `cells`): `fitToBed` (l.238), `resolveDoubleClaims` (l.458, l.472, l.481), `applyCellsWins` (l.539, l.550), `splitPlanting` (l.806–808), `lifecycle.ts` `onKeys` (l.48–60) for partial promote and clear, and in `gardenSlice.ts` `withoutKey` (l.141–149), `setCell` (l.324), `updateCell` (l.348–359), the plan extension at l.497 and `planKeys` (l.205). That is about 15 places.
- **Joining:** `joinTarget` (l.504) adds a cell to the growing planting with the same `CropFields` (`plantId, variety, plantedDate, notes`, l.122) **anywhere in the bed**, not only next to it. `setCell`, `updateCell` and `applyCellsWins` use it.
- **Limits** (`LIMITS`, l.28): `historyKeys` 1024 keys per cleared planting (enforced at l.347), `historyCoord` 1000, `plantingsPerBed` 5000. `sanitizePlanting` returns null for a planting without keys (l.351). `sanitizeCells` drops coordinates ≥ 1000 (l.183). Bed `width`/`height` are not capped anywhere; `dims()` (l.107) only floors them. `BedDialog` allows up to 50 m per side (`usableMetres`, `PlannerDialogs.tsx` l.54), so 500 × 500 cells at a 10 cm global grid.
- **Size limits with a precedent:** the property map enforces `SITE_LIMITS` (`site.ts` l.49: 256 KB per site, 1 MB for all sites) at action time through `exceedsLimits` (l.933); only writes that grow a measure past its cap are refused, and sanitising never deletes for size.
- **Merge:** `mergeGarden` (l.907) keeps the local bed fields (name, size, paths …), unions plantings by id and runs `fitToBed` with the **local** bed (l.913).
- **Yield** (`src/lib/metrics.ts`):
  - `plantAreaM2(plant, gridCellSizeCm)` (l.99) = `max(cell area, spacingCm × rowSpacingCm)`: one plant per cell, never less than its cell.
  - `bedPlantAreas` (l.116) maps every `bed.cells` row to that area and scales all rows down when their sum exceeds the usable area.
  - Built on it: `bedForecastKg` (l.130), `plantedAreaByPlant` (l.138), `getForecastYield` (l.172), `getSelfSufficiency` (l.623, l.661), `getCropPlan` (l.736, l.748), `sufficiency.ts` `estimatePlantArea` (l.182) and `calculateSufficiency`, which indexes the result in parallel with `b.cells` (l.423–429).
  - `forecastPlanting` (`sufficiency.ts` l.291) repeats the rule per planting: `plantingsAt` for time-overlap shares (l.303–309, l.322–327) and `bedAt` for the density pass (l.311–319), both from `occupancy.ts` (l.252, l.289). Plans, analytics (`analytics.ts` l.537–577) and `usePlannedForecasts` go through it.
  - `plantYieldKg` (l.106) is "≈ x kg per plant" on `PlantDetail.tsx` l.385, with the global cell as the floor.
- **Plant counts on screen are cell counts:** `Dashboard.tsx` l.81, `GardenMap.tsx` l.137, `mapPins.tsx` l.85, `BedEditor.tsx` l.201, `BedOverviewCard.tsx` l.67, `GardenPlanner.tsx` l.691/750, `BedCropList.tsx` l.39–44 (`row.count++` per cell), `season.ts` `getHarvestReady` l.276–277 (shown as `dashboard.plantCount` in `HarvestReady.tsx` l.54), `lifecycle.ts` `gardenSeasonsList` l.296–297, `PlantDetail.tsx` l.271, `CommandPalette.tsx` l.244–245 (`shell.command.cellCount`), `site.ts` l.1499 (map a11y label), `ImportPage.tsx` l.145/186.
- **Cell geometry in cells, not cm:**
  - `placementValidation.ts`: the antagonist radius is "3 cells ~90cm" (l.49), direct neighbours are ≤ 1 cell (l.53), distances use the size passed in (l.47). Its callers pass the global size (`GardenPlanner.tsx` l.297, `usePlanActions.ts` l.83). `analyzeNeighbours` (l.227) and `getPlacementHints` (l.284) work on the 8-neighbourhood. `calculateBedScore` (l.155) is O(n²) over `bed.cells` and has no caller outside tests.
  - `bedRecommendation.ts`: steps `round(spacingCm / gridCellSizeCm)` (l.315, l.387, l.465, l.587).
  - `analytics.ts` `bedUseByMonth` (l.318) adds up cell-days of all beds, so beds count by cells, not by area.
- **Sizes in cm use the global size:** `bedFootprintCm(bed, gridCellSizeCm)` (`site.ts` l.273) and its callers `objectShape` (l.285), `autoLayoutBeds` (l.795), `SiteMapPage.tsx` l.186, `SiteObjectShape.tsx` l.80, `gardenSlice.ts` l.439 (duplicate placement); `SiteBedContents` draws one `<rect>`/`<use>` per cell at `cellCm` (l.38–52), and its callers pass the global size (`SiteRenderer.tsx` l.78, `SiteCanvas.tsx` l.737, `SiteOverview.tsx` l.248). Also `BedOverviewCard.tsx` l.48, `BedEditor.tsx` l.170, `PrintBedLayout.tsx` l.84–85, `bedToDraft`/`draftToBed` (`PlannerDialogs.tsx` l.37/58).
- **Bed actions:** `BedDialog` (`PlannerDialogs.tsx` l.86) edits name, type and size in metres. `updateBed` (`gardenSlice.ts` l.291) accepts any `Partial<Bed>` except `cells`/`plantings`/`cellsSig`/`id`, and runs `fitToBed` on a resize; the map's bed dialog resizes through it too (`SiteMapPage.tsx` l.304).
- **Planner grid:** `BedGrid.tsx` renders one element per cell, 32–72 px (`MIN_CELL`/`MAX_CELL`, l.193–194), cells are buttons in tab order (no arrow-key navigation).
- **Persistence** (`store/index.ts`): `STORE_VERSION = 8` (l.28). zustand calls `migrate` whenever the stored version differs from the build's, also when it is **newer**; `migratePersistedState` (l.69–117) only has `version < n` steps, so an older build loads a newer state unchanged. A store version bump therefore does not keep older builds away. `migrate` runs `normalizeGardens` only for `version < 7` (l.101–108); **a same-version load is not normalised**: `merge` (l.153) spreads the persisted state as it is. `partialize` (l.147) writes `PERSISTED_KEYS`.
- **Inbound paths:** import (`dataImport.ts` l.196, merge l.335), sync (`useBackendSync.ts` l.131–137) and the persist migration normalise. The **planner's garden file** does not: `handleImport` (`GardenPlanner.tsx` l.632) creates beds through `addBed` with an explicit field list (l.647–651) and plantings through `importedBedPlantings` (`plantings.ts` l.817).
- **Sharing** (`lib/sharing.ts`): template `v: 1` with `cells: [x, y, plantId][]` per bed (l.11); `importTemplateToStore` checks each row against the new bed and places it with `setCell` (l.75–84). It does not check `w`/`h`.
- **Import of settings:** `dataImport.ts` l.235 takes `gridCellSizeCm` from a backup without a range check.
- **Glossary** (`docs/GLOSSARY.md`, enforced by `i18n.test.ts` l.195–243): "planner cell" is de *Feld*, es *casilla*, fr *case*, sv *ruta*. fr *carré* is refused as a word on its own; only "mètre(s) carré(s)", "pied(s) carré(s)" and "potager(s) en carrés" pass (l.214–216).
- **Plant data** (`src/data/plants.json`, 47 crops when this was designed, 71 with the flowers of #188): `spacingCm` (in the row) and `rowSpacingCm`, for example carrot 5 × 30, garlic 15 × 30, tomato 50 × 70, squash 90 × 180, pumpkin 100 × 200.
- **Tests that pin today's numbers:** `metricsConsistency.test.ts`, `forecastArea.test.ts`, `forecast.test.ts`, `sufficiency.test.ts`, `placementValidation.test.ts`, `plannerNeighbours.test.ts`, `sizeBudget.test.ts` (10-year heavy user under 1.5 MB), `plantings.test.ts`, `plantingsMerge.test.ts`, `sharing.test.ts`, `i18n.test.ts`.

## 1. Goals and non-goals

### Goals
- One optional count on `Planting` that serves square-foot beds and free beds, with today's behaviour unchanged when it is absent.
- A per-bed square size, so a 1 ft bed and a 30 cm bed can sit in one garden and show their true size on the map.
- One helper for "how many plants" and one for "how much area", used by every forecast, statistic and label.
- Free beds: rectangles on a fine grid, sized from the crop's spacing, with plants per station.
- Older builds, old backups and older sync clients keep working, and **cannot destroy** data written by the new features.

### Non-goals (stages 1–3)
- Automatic square layouts and a tool for crops that span several squares (the count already expresses "1 plant over 4 squares", §3.1).
- Auto-fill and guild placement in free beds.
- Intercropping (stage 4, §11).
- Rotated plantings inside a free bed (rectangles stay axis-aligned to the bed).

## 2. Decisions at a glance

| Question | Decision | Status |
|---|---|---|
| Where the count lives | `Planting.count?`, absent = today's behaviour | Decided (owner) |
| What `count` means | A **density**: `{ plants, cells, plantId }` = "`plants` plants on `cells` of this planting's keys, for this crop". The UI writes the planting's total and its current key count, so right after an edit `plants` *is* the total. The total follows when keys are added or removed. | Proposed (§3.2) |
| Per-bed size | `Bed.cellSizeCm?`, absent = the global `gridCellSizeCm` | Decided (owner) |
| Bed kinds | `Bed.layout?: "squares" \| "free"`, absent = today's grid. Square and free beds always store `cellSizeCm`, so the global setting keeps applying to classic beds only. | Proposed (§3.1) |
| Layout of history | `Planting.grownAs?`, cleared plantings only, frozen at a layout change: their default count and area formula stay. Never read on growing or planned plantings | Proposed (§3.1, §3.6) |
| Default count | Classic: one plant per cell (today). Squares: `min(16, max(1, floor(cell / spacingCm))²)` per square. Free: `max(1, round(area / (spacingCm × rowSpacingCm)))`. Written only when the user changes it. | Proposed, from the owner's spacing idea (§3.4) |
| Shared helpers | `plantsInPlanting(planting, plant, bed)` and `plantingAreaM2(planting, plant, bed, gridCellSizeCm)` in a new `src/lib/plantCounts.ts` | Decided (owner) for the first; signature proposed |
| Yield with counts | Classic layout: area unchanged, the count only changes plant numbers. Square and free layouts: `min(plants × spacing area, footprint)`. | Proposed (§3.5) |
| Free-bed storage | Plain keys and a **stored** projection, exactly like every other bed. A byte budget on the projection (256 KB per free bed, 1 MB for all), enforced at action time, and a cap of 2,000 cells per free bed | Proposed (§4) |
| Changing layout or cell size | A store action `setBedGrid`. The cell size changes only on a bed without plantings; a bed with plantings offers a new bed with that grid. The layout changes at any time at the same size. `Bed.gridUpdatedAt` lets the newer grid win a merge | Decided (owner proxy, round 5; §3.6, §6.3) |
| Persist version | No bump. All fields are optional (a bump would not keep older builds away anyway, §0) | Decided (owner) |
| Export version | Stays 2 | Proposed |
| Sharing links | Template stays `v: 1`; optional `cs`, `l` per bed, an optional density per row, rectangles `r` for free beds; beds above 10,000 cells refused | Proposed (§6.4, §9) |
| Intercropping | Follow-up, separate layer `Bed.intercrops?`, not overlapping keys in `plantings` | Proposed direction, open (§11) |

## 3. Data model

### 3.1 Types (`src/types/garden.ts`)

```ts
/**
 * How many plants a planting holds, as a density: `plants` plants on `cells`
 * of its keys, valid for `plantId` only. The UI writes (total, cells.length),
 * so right after an edit `plants` is the planting's total. Adding or removing
 * keys keeps the density, so no writer has to touch it (design §3.2).
 */
export interface PlantCount {
  /** Integer, 1..LIMITS.countPlants. */
  plants: number;
  /** Integer, 1..LIMITS.countCells: the number of keys `plants` was set for. */
  cells: number;
  /** The crop the count was set for; a count for another crop is ignored. */
  plantId: string;
}

export type BedLayout = "squares" | "free";

/** A bed's layout including the classic grid, for places that need an explicit value. */
export type GrownAs = BedLayout | "grid";

export interface Planting {
  // … unchanged fields …
  /** Absent: the layout's default (§3.4). */
  count?: PlantCount;
  /** Free beds: one row along the width ("x") or length ("y"), see §3.4. */
  rowDirection?: "x" | "y";
  /** Cleared plantings only: the layout it was grown under (§3.6). Absent, and always on growing or planned plantings: the bed's layout. */
  grownAs?: GrownAs;
}

export interface Bed {
  // … unchanged fields …
  /** Side of one cell in cm, 10..100 (two decimals). Absent: the global gridCellSizeCm. Always set when `layout` is set. */
  cellSizeCm?: number;
  /** Absent: classic grid, one plant per cell. */
  layout?: BedLayout;
  /** ISO time of the last setBedGrid: the newer grid wins a merge (§6.3). Absent = EPOCH. Set ⇒ cellSizeCm set. */
  gridUpdatedAt?: string;
  /** Id of the bed in the same garden this bed replaces ("Create a new bed with this grid"); read only by the rotation checks (§3.6, Q9). */
  replaces?: string;
}
```

`Planting.cells` keeps its meaning in every bed: keys on the bed's own grid. A free bed is a bed with `layout: "free"` and a fine grid (10 cm by default).

Why a nested count object and not a plain number: the three values belong together and are sanitised and dropped together, and `plantId` is needed because older builds spread unknown fields across a change of crop (§3.2). The object is about 45 bytes per counted planting.

Why `layout` and not only `cellSizeCm`: the layout changes what an absent count means (§3.4), which parts of the planner apply (§7) and which budget applies (§4). A cell size alone cannot tell a 10 cm classic grid from a free bed.

Why `Planting.grownAs`: a layout switch changes what an absent count means and which area formula applies (§3.4, §3.5). Without it, a classic-era carrot cell would become 16 carrots after the bed turns into a square bed, and past forecasts would move. Keys need no such field: the cell size of a bed with plantings never changes (§3.6). Older builds carry it as an unknown field.

A `PlantCount` with `plants < cells` expresses "1 plant over 4 squares" (`{ plants: 1, cells: 4 }`) without a new field, which is what the follow-up for crops spanning several squares needs.

### 3.2 Why the count is a density, not a total

The owner's notes call `count` "plants in the planting" and leave open whether it counts per square or in total. Both plain readings break in this code base:

- **A plain total** goes stale whenever a planting's keys change, and about 15 writers change keys (§0): bed resize (`fitToBed`), merge conflicts (`resolveDoubleClaims`), older builds' edits (`applyCellsWins`), partial promote and clear (`onKeys` → `splitPlanting`), and the planner's own joins and splits. Every one of them would need to rescale the total, and any one that is missed overstates or understates plants. Older builds would never rescale: they join a painted cell into a block with equal `CropFields` (`joinTarget`) and keep the old total.
- **A plain per-cell number** works for squares, but not for free beds, where a squash covers 162 cells of 10 cm and holds one plant.

The density `{ plants, cells }` is invariant under every key change, so **none of the 15 writers changes**. The total is computed when it is read: `max(1, round(keys × plants / cells))`. For the user it still behaves like "plants in the planting": the UI writes the total and the current key count, and a split keeps the proportion (36 carrots on 4 squares split into 1 + 3 squares hold 9 + 27).

**Rounding is not additive for sparse densities.** A planting that has keys holds at least one plant, so `{ plants: 1, cells: 4 }` split into four single squares shows 4 × 1 plants. That is deliberate (a planting with ground and no plant is not a planting), it only happens below one plant per key, and it is pinned by a test. The free-bed editor moves and resizes whole plantings, and the follow-up tool for crops over several squares should do the same, so such splits stay rare.

The `plantId` guard: `applyFields` (`gardenSlice.ts` l.152) spreads the planting when the crop changes, and so does every older build. Without the guard, turning a 16-carrot square into a tomato would leave "16 tomatoes". New code drops `count` in `applyFields` when `plantId` changes; for older builds the guard makes the count invalid (§3.3).

### 3.3 Invariants (enforced by `sanitizeCount`, the bed step of `normalizeGardens` and the store actions, pinned by tests)

1. `count` absent, or `plants` and `cells` integers in range and `count.plantId === planting.plantId`. Anything else is dropped on sanitising and ignored when read (a count for another crop counts as absent).
2. `layout` set ⇒ `cellSizeCm` set and valid. A bed that breaks this (hostile or corrupt input) loses `layout` and becomes a classic bed. Its plantings keep their keys and counts.
3. `cellSizeCm` in [10, 100], rounded to two decimals (30.48 stays exact); an invalid value is dropped (the global size applies). `grownAs` in `grid`/`squares`/`free` and only on cleared plantings, else dropped; `plantingLayout` also checks the status, so a stray value can never reach a growing or planned planting.
4. Classic beds without counts behave exactly as today: same plant numbers, same areas, same forecasts, same placement warnings. Classic plantings **with** counts keep today's areas too (§3.5).
5. A free bed has at most `LIMITS.freeBedCells` (2,000) cells and a free-bed planting at most `LIMITS.historyKeys` (1024) keys, so no limit truncates it when it becomes history (§9).
6. Every bed, free beds included, stores its full derived `cells` with a matching `cellsSig`. The projection is never left out (§4).
7. `gridUpdatedAt` set ⇒ `cellSizeCm` set: a bed that went through `setBedGrid` keeps its own size and no longer follows the global setting (§3.6).
8. Every key of every planting is on the bed's current grid. New code never changes `cellSizeCm` of a bed with plantings; the only exception is the merge race of §6.3, which converts keys once.

### 3.4 Shared helpers (new `src/lib/plantCounts.ts`, pure)

```ts
/** The bed's own cell size, or the global one for classic beds. */
export function bedCellCm(bed: Pick<Bed, "cellSizeCm">, gridCellSizeCm: number): number;

/** The layout a planting is evaluated in: `grownAs` for cleared plantings, else the bed's. */
export function plantingLayout(p: Planting, bed: Pick<Bed, "layout">): GrownAs;
// p.status === "cleared" && p.grownAs ? p.grownAs : bed.layout ?? "grid"

/** Plants per square in the square layout when the user set none: an n × n pattern, 1..16. */
export function defaultPerSquare(plant: Plant | undefined, cellCm: number): number;
// min(16, max(1, floor(cellCm / spacingCm + 1e-9))²); unknown plant → 1

/** Plants of a free-layout planting when the user set none: stations at the crop's spacing. */
export function defaultFreePlants(keys: number, plant: Plant | undefined, cellCm: number): number;
// max(1, round(keys × cellCm² / (spacingCm × (rowSpacingCm || spacingCm)))); unknown plant → 1

/** The one answer to "how many plants": count when set, else the layout's default. */
export function plantsInPlanting(p: Planting, plant: Plant | undefined, bed: Pick<Bed, "layout" | "cellSizeCm">, gridCellSizeCm: number): number;

/** Credited growing area before the bed-level cap (§3.5), m². */
export function plantingAreaM2(p: Planting, plant: Plant | undefined, bed: Pick<Bed, "layout" | "cellSizeCm">, gridCellSizeCm: number): number;

/** A count for `total` plants on the planting's current keys, or no count when it equals the default. */
export function withCount(p: Planting, total: number | null, plant: Plant | undefined, bed: Pick<Bed, "layout" | "cellSizeCm">, gridCellSizeCm: number): Planting;

/** Same density: both absent, or both valid for the same crop with plants_a × cells_b === plants_b × cells_a. */
export function sameDensity(a: Planting["count"], b: Planting["count"]): boolean;

/** Untrusted input → a valid PlantCount or undefined (§9). */
export function sanitizeCount(raw: unknown, plantId: string): PlantCount | undefined;
```

`plantsInPlanting` with `layout = plantingLayout(p, bed)` and `cm = bedCellCm(bed, grid)`:

- valid `count`: `max(1, round(p.cells.length × plants / cells))`;
- classic: `p.cells.length` (today: one plant per cell);
- squares: `p.cells.length × defaultPerSquare(plant, cm)`;
- free: `defaultFreePlants(p.cells.length, plant, cm)`.

The signature takes the bed and the global size in addition to the owner's `(planting, plant)`: the default depends on the layout and the size, and a classic bed's size is the global one. Callers that already pass `(bed, gridCellSizeCm)` have both. `withCount` clamps to the limits and writes no count when the total equals the default, so a count is stored only when the user changed it.

**Joins:** the new code's `joinTarget(plantings, fields, preferId?, count?)` joins only a planting with `sameDensity(p.count, count)`. Densities are compared by cross-multiplication, so `{ 9, 1 }` and `{ 36, 4 }` join. The joined block keeps the **target's** count object; with equal densities its totals are the same either way. New-code calls without a count (`applyCellsWins`, `handOverCells`) join only plantings without a count. **Older builds' `joinTarget` ignores counts**: a cell they paint anywhere in the bed can join a counted planting with equal `CropFields` and then inherits its density. That is harmless (the density is per key) and pinned by a test.

Defaults for the 71 crops of the catalog (since the flowers of #188) at 1 ft (30.48 cm), with the floor applied per axis:

| Per square | Crops |
|---|---|
| 16 | carrot, pea, radish, lamb's lettuce |
| 9 | bean, onion, spinach, beetroot, arugula, winter purslane |
| 4 | garlic, dill, chives, leek, turnip, crimson clover, stock, sweet pea |
| 1 | the other 53, including lettuce, parsley, basil, strawberry, the other flowers and every crop wider than a square |

At 30 cm the table is the same. The perfect squares (1, 4, 9, 16) are the classic SFG pattern and can be drawn as dots in the square (§7.2). The SFG books list higher numbers for some crops (lettuce 4, parsley 4, onion 16), because their spacing is tighter than the in-row spacing in `plants.json`. Open question Q1 (§14) asks jseadragon whether a curated `perSquare` value per crop is wanted.

Free beds: garlic in a 120 × 20 cm row (24 keys of 10 cm) gives `round(2400 / 450) = 5` stations; a squash in 90 × 180 cm gives 1. The area rule is orientation-free and predictable, but it undercounts a single row narrower than the row spacing (jc-23's garlic row has 12 plants at his spacing). The user corrects the number once and the density keeps it when the row grows. Hence the row direction (Q4, below).

**Rows (`Planting.rowDirection?: "x" | "y"`, Q4).** A free-bed planting marked as a row along the bed's width (`x`) or length (`y`) has `floor(length / spacingCm)` stations, at least 1, whatever its width (`defaultPlants`): 120 × 20 cm of garlic is 8 at the catalogue's 15 cm. One planting is one row. Without a direction, for a planting that is not one rectangle, and outside free beds the area rule stays. The direction is never inferred: a single 90 × 180 cm squash would count as 2. Part of a row's keys (a month view) counts its share. A user count still wins; it follows the row's length but not its width (`countAtRowWidth`). Rotating turns the direction with the keys in one write. A row that is not one rectangle (after a sync) counts by area, so splitting it into rectangles or sending it in a link must not make each part a row of its own: the parts drop the direction and carry their share of the total as a count (`apportion`, exact), so the plants stay the same. The editor shows the arrangement for a rectangle, and for a row of another shape only "Area" and its own direction with a hint, so it can be cleared. A new cell never joins a row (`joinTarget`), and a merge that takes one side's keys takes its direction too. An older build keeps the field but rotates without it: the direction then has to be set again.

### 3.5 Yield: how counts reach the forecasts

`plantingAreaM2(p, plant, bed, grid)`, with `layout = plantingLayout(p, bed)`, `cm = bedCellCm(bed, grid)`, `spacingArea = spacingCm × (rowSpacingCm || spacingCm) / 10⁴` and `footprint = keys × (cm / 100)²`:

- **classic, with or without a count:** `keys × plantAreaM2(plant, cm)`, today's per-cell area including the "never less than its cell" floor. The count changes plant numbers only;
- **squares and free:** `min(plantsInPlanting(…) × spacingArea, footprint)`.

Why the count does not touch the area in classic beds: there a cell is a plant position whose crop may spill into its neighbours, and the bed cap settles crowding. Applying the square-bed formula would make a 2-cell tomato planting set to 3 plants forecast `min(1.05, 0.186) = 0.186 m²` instead of `2 × 0.35 = 0.70 m²` without a count: adding plants would lower the yield. A test pins that a classic planting forecasts the same with and without a count.

The existing bed-level cap of `bedPlantAreas` stays on top. It changes nothing for square and free beds, because their plantings never exceed their footprint and their growing keys never overlap.

Worked examples (expected kg/m² from `plants.json`):

| Planting | Plants | Area m² | kg |
|---|---|---|---|
| Classic, carrot, one 30.48 cm cell (today) | 1 | max(0.0929, 0.015) = 0.0929 | 0.37 |
| Square, carrot, one square, default | 16 | min(0.24, 0.0929) = 0.0929 | 0.37 |
| Square, carrot, one square, user sets 4 | 4 | min(0.06, 0.0929) = 0.06 | 0.24 |
| Classic, tomato, one cell (today) | 1 | 0.35, capped by the bed | up to 2.8 |
| Square, tomato, one square | 1 | min(0.35, 0.0929) = 0.0929 | 0.74 |
| Free, garlic 120 × 20 cm, default | 5 | min(0.225, 0.24) = 0.225 | 0.23 |
| Free, squash 90 × 180 cm | 1 | min(1.62, 1.62) = 1.62 | 6.5 |

Why the footprint cap in square beds and not only the bed cap: with only the bed cap, a tomato square borrows area from empty squares of the same bed, so the forecast of one square depends on how full the rest of the bed is. The footprint cap is local and stable. It makes SFG tomatoes look modest (0.74 kg). That follows from the area-based yield model, which has no per-plant yields; Q2 (§14) names the alternative.

Multi-sowing (three beet seeds per station) raises the plant count, not the area: the area is capped at the footprint.

**Where it plugs in:**

- `bedPlantAreas` keeps its contract (one entry per `bed.cells` row, in row order, so `calculateSufficiency` l.423 still indexes in parallel). Rows of classic-layout plantings get `plantAreaM2` as today; rows of square- and free-layout plantings get `plantingAreaM2 / usable keys of that planting`, looked up through `row.plantingId`. Its `Pick<Bed, …>` grows to `plantings`, `layout` and `cellSizeCm`; all callers pass whole beds.
- `forecastPlanting` uses the same per-key area in place of `perPlant` (l.321). In square and free beds it skips the density pass (`bedAt`, l.311–319) entirely: footprints cannot overlap, so its factor is always 1 (§10). The time-overlap shares stay as they are.
- Both resolve the layout through `plantingLayout` and the size through `bedCellCm`. No signature that already takes `(bed, gridCellSizeCm)` changes.
- `plantYieldKg` on `PlantDetail.tsx` l.385 stays as it is: it describes the crop, not a bed, so the global cell remains its floor.

### 3.6 Changing a bed's layout or cell size

Keys are positions on the bed's grid, and so are `paths`; rotation checks compare keys across seasons (`occupancy.ts` `sharedKeys`, l.481). Remapping keys to a new cell size, now or later at read time, produced a new edge case in every review round. **Decision: the cell size of a bed changes only while the bed has no plantings at all, of any status.**

**One store action, `setBedGrid(gardenId, bedId, { layout, cellSizeCm, widthM, heightM }, now)`**; `updateBed` drops `layout`, `cellSizeCm` and `gridUpdatedAt` from its updates like it drops `cells` today, so no caller can bypass it. It:

1. Refuses a new effective cell size (`bedCellCm`) when `bed.plantings` is not empty. The dialog never sends such a change: it offers a new bed instead (below).
2. **Same effective size, layout changes** (for example a classic bed at the global 12 in becoming a 1 ft square bed): keys, width, height and paths stay. Every cleared planting without `grownAs` gets `grownAs = bed.layout ?? "grid"`, so its plant number and area stay. Its `updatedAt` is kept: bumping it would let the stamp win over a concurrent note edit on another device, and the merge's layout stamp (§6.3) fills in `grownAs` for copies that lack it anyway. Growing and planned plantings take the new layout's default, which is the point of the switch. Existing `grownAs` values stay.
3. **Empty bed, new size:** width and height from the metres (`draftToBed` with the new size); `paths` remapped by the centre rule (a new cell is a path when its centre lies in an old path cell; overlap would widen every path).
4. Writes an explicit `cellSizeCm` in every case, also for *Grid* (invariant 7), checks the free-bed cap and budget (§4.2, §9) and stamps `gridUpdatedAt = now`.

**"Create a new bed with this grid"**, offered by the dialog when the size would change on a bed with plantings: `addBed` with the same name plus a suffix (`planner.layout.newBedName`), type, metres, the chosen layout and size. The new bed starts empty: crops are not copied, so nothing is converted; the user moves growing crops by hand if wanted. The old bed keeps its history and stays in the planner. With "Use the old bed's place on the map" (default on when the old bed is placed), a new site action `swapBedPlacement(gardenId, oldBedId, newBedId)` makes **one** `editSite` call (`siteSlice.ts` l.79): it adds the new bed's object with the old object's `rotationDeg` and `z` and an origin chosen so that the centre stays where it was (a bed's `x`/`y` is its top-left corner before rotation and the rotation pivots there, `types/site.ts` l.18–21, so the origin is `oldCentre − R(rotation) · (newWidth / 2, newHeight / 2)` with the footprints from `bedFootprintCm`), removes the old bed's object, and checks the result with `exceedsLimits`. `placeBed` (l.237) is not used, because it always places at rotation 0 and `DEFAULT_Z.bed` (l.251). Order: `addBed`, then the swap. A swap refused by the map limits changes nothing on the map, keeps the old object, and the toast says the new bed is not on the map yet. The dialog pushes **one** undo entry that deletes the new bed (`deleteBed` also removes its placement) and puts the old object back (`restoreSiteObjects`, l.45). Like every planner undo it goes through `guardUndo`, so it only runs while the new bed is untouched. A bed object's `bedId` cannot be changed (`site.ts` l.151), so a new object is needed.

**The old bed** stays as the record of what grew there: it keeps its plantings, appears in the planner, the season view and analytics, and is no longer on the map when the swap ran. The dialog's confirmation suggests renaming it (prefilled "{{name}} (until {{year}})", `planner.layout.oldBedName`) and says that deleting it later deletes its history. The season view, analytics and harvests treat the new bed as a new bed: no history of its own. Crop rotation does not (Q9, answered by jc-23: an explicit link): the new bed stores `replaces: oldBedId`, and the rotation checks read the old bed's plantings as if they had grown in the new one; the dialog hint and the confirmation say so. See "Rotation across a replacement" below.

**Rotation across a replacement (`Bed.replaces`, Q9).** `replaces?: string` is the id of the bed in the same garden that this bed replaces. Only "Create a new bed with this grid" sets it (`useBedSave` → `addBed`), also when "Use the old bed's place on the map" is off: the new bed continues the old bed's rotation wherever it is placed; `updateBed` never changes it, `duplicateBed` drops it and `duplicateGarden` points it at the copy of the old bed. It is a plain bed field, so `mergeGarden` carries it like name and type (local wins for a bed on both sides, a bed on one side keeps it), and the backend's loose schema stores it verbatim.
- Sanitising: the bed step of `normalizeGardens` (migration, backup import, sync, restore) and `addBed` keep it only as a string of at most 64 characters that is not the bed's own id (`sanitizeReplaces` in `lib/bedReplaces.ts`), else delete it. A same-version store load is not normalised; the reader applies the same check, so a bad value there reads as no link. Shared links do not carry it: an imported template gets new bed ids, and a link into the sharer's garden would mean nothing.
- Reading: `rotationPredecessors(bed, garden.beds)` follows new → old → older, nearest first, and stops at a missing bed (deleted since: ignored, no error), an invalid link, a bed already in the chain (cycle) or after 10 beds. It is memoised per `beds` array, so the rotation view and the planner resolve each chain once per change.
- What reads it: only the rotation checks. `bedRotation` / `gardenRotation` count the predecessors' plantings (both layers) for last, this and next season, for `hasPerennials` and for the conflicts, and return `continues` (the direct predecessor) for the line "Continues the rotation of {{name}}" with a link to it (`planner.rotation.continues`, also in the bed dialog of the new bed). The planner's cell timeline, "Plan next crop", the cell warnings and the warning after a plan pass the chain to `plantingIssues` / `bedIssues`. There the predecessors' plantings join only the season index: they count for the bed-level rules (same family last season in the bed, `rotationSameFamily_bed`; heavy after heavy feeders), never for the per-cell rules (`rotationSameFamily` at cell level, `rotationBreak`, `sameSeasonFamily`) or the same-key occupancy rules, because the keys of another grid are other ground. The season view, the bed timeline, analytics, harvest attribution and forecasts stay per bed.
- Deleting the old bed takes its history along (the confirmation already says so); when another bed replaces it, the confirmation adds that the rotation hints of that bed lose it too (`planner.confirmDeleteBedReplaced`). The link then dangles and is ignored.

Classic beds without `cellSizeCm` keep following the global setting, as today: changing the global size reinterprets their keys, history included. That is today's behaviour and not changed here; such a bed gets an explicit size the first time it goes through `setBedGrid`.

## 4. Free beds: plain keys and a stored projection

### 4.1 Why the projection must be stored

Leaving a free bed's `cells` out of storage (`[]` with the signature of `[]`) would save size, but it is unsafe with the builds in the field today:

- An older build at the same store version loads the state without normalising (§0), so its free bed has `cells: []` in memory while its plantings hold every key.
- Its auto-fill builds `taken` from `bed.cells` and calls `updateBed({ cells: [...bed.cells, ...new] })` (`GardenPlanner.tsx` l.546–551). `handOverCells` takes the cells-wins branch, and `applyCellsWins` removes every growing key that has no row (`plantings.ts` l.529–539): the whole free bed is cleared. `hasPlants` (l.1091) is false, so it does not even warn. A single tap does the same on a smaller scale through `withoutKey`.
- A store version bump does not stop it: zustand runs the older build's `migrate` for a newer stored version too, and that `migrate` passes the state through (§0).

PWA users who have not reloaded and store builds lag behind for weeks. **Decision: free beds store their projection exactly like every other bed**, so older builds see real rows and no cells-wins path can remove a key that has a row. No new persistence path is needed. Slimmed rows (without `notes`/`variety`) are not safe either: `applyCellsWins` compares rows by `sameFields`, which includes `notes`.

### 4.2 Holding the size with a budget

Measured with the real row format (39-character planting ids, a planted date, no notes): **124 B per derived row**, against about 8.6 B per stored key. A fully planted 6 × 1.2 m bed at 10 cm (720 cells, six plantings) takes 89 KB of rows and 6.2 KB of keys. Rows repeat `notes` and `variety`, so long notes on large plantings are the real risk (a 2,000-character note on a 1,024-key planting would add 2 MB).

The property map has the same problem and the same answer (`SITE_LIMITS`, `exceedsLimits`): limits enforced at action time, where only writes that grow a measure past its cap are refused, and never applied by sanitising.

- `freeProjectionBytes(bed)`: UTF-8 bytes of `JSON.stringify(bed.cells)`, computed incrementally per planting (keys × (row base + `variety` + `notes` + `plantedDate`)), memoised per bed object.
- **Caps:** 256 KB per free bed, 1 MB for all free beds of the store. **One check** in `updateBedIn` (`gardenSlice.ts` l.227), the helper almost every bed action goes through, compares the projection bytes before and after, like `exceedsLimits` does for sites. Writes that grow a measure past its cap are handled by kind:

| Action | Over the cap |
|---|---|
| placing, resizing or moving a planting into a larger area; variety or notes edits; `setBedGrid`; `updateBed` resizes (planner and map) | refused, nothing changes, toast `planner.free.budget` |
| `duplicateBed` (l.427), `duplicateGarden` (l.391), "Create a new bed with this grid": build beds outside `updateBedIn` and call the same check | refused, toast `planner.free.budget` |
| `promotePlanting` (full and partial, from the planner, Heute or `PlannedThisWeek`), `clearPlanting`, `skipPlanting`, undo through `setBedPlantings` (l.479; a flag on `updateBedIn` turns the refusal into a warning) | done, warning toast `planner.free.budgetOver` |
| `restoreBed`, `restoreGarden`, `replaceGarden`, garden-file import (`addBed`), merges, backup import | not checked (they do not go through `updateBedIn`); the next growing write on that bed is refused |

  State changes are never blocked, because refusing "planted" or an undo would leave the record wrong. The inspector shows the bed's budget use from 80 %.
- **Cell cap:** 2,000 cells per free bed (20 m² at 10 cm: 2 × 10 m, 1.2 × 16.6 m, 4 × 5 m). A full bed without notes is 2,000 × 124 B = 248 KB, inside the per-bed budget; notes then fit in the rest.

Numbers for a heavy free-bed user (six 720-cell beds, three full cycles a year, ten years): rows 535 KB (constant, only growing plantings are projected) plus keys about 6.2 KB per bed and cycle, 1.1 MB after ten years of full cycles. Total about 1.65 MB, next to the classic heavy user's 1.5 MB in `sizeBudget.test.ts`. A test pins the free-bed user under 1.75 MB.

**Residual risk, named:** older builds do not know the budget. An older build that writes a 2,000-character note on a large free-bed planting writes that note into every row. The write goes through `safeLocalStorage`, so a quota failure surfaces as a toast and is not silent, and the sync handles a refused snapshot (413) already (`sync-too-large.spec.ts`). It needs an older build, a free bed and a very long note together; the next new-build action on that bed is refused until the note is shortened.

## 5. Readers and writers that change

| File | Change | Stage |
|---|---|---|
| `types/garden.ts` | `PlantCount`, `GrownAs`, `Planting.count?`, `Planting.grownAs?`, `Bed.cellSizeCm?`, `Bed.layout?`, `Bed.gridUpdatedAt?` | 1 |
| new `lib/plantCounts.ts` | helpers of §3.4, `overlapKeys` for the merge race (§6.3), `centreKeys` for paths | 1 |
| `lib/plantings.ts` | `sanitizePlanting`: `sanitizeCount`, `grownAs`. New bed step in `normalizeGardens` (§9). `joinTarget` with `sameDensity` (§3.4). `mergeGarden` grid rule (§6.3), `mergeGardenStates(…, gridCellSizeCm)` | 1 |
| `store/gardenSlice.ts` | `applyFields` drops `count` when `plantId` changes. `updatePlanting` accepts `count` (via `withCount`). `updateCell`/`setCell` pass the count to `joinTarget`. `updateBed` ignores grid fields and refuses free-bed resizes past `freeBedCells` or the budget; new `setBedGrid` (§3.6). `addBed` sanitises `cellSizeCm`/`layout`/`gridUpdatedAt`. Stage 3: the budget check in `updateBedIn` (§4.2) | 1–3 |
| `dataImport.ts` l.335, `useBackendSync.ts` l.135 | pass `gridCellSizeCm` to `mergeGardenStates` | 1 |
| `lib/metrics.ts` | `bedPlantAreas` per §3.5; `plantAreaM2`, `plantYieldKg` unchanged; `plantedAreaByPlant`, `bedForecastKg`, `getForecastYield`, `getSelfSufficiency`, `getCropPlan` follow without changes | 1 |
| `lib/sufficiency.ts` | `forecastPlanting` per §3.5 (no density pass in square and free beds); `estimatePlantArea`, `calculateSufficiency` follow | 1 |
| `lib/analytics.ts` | `bedUseByMonth` weights cell-days by cell area (m²·days). Same ratio as today when all beds share one size | 1 |
| `lib/site.ts` | `bedFootprintCm(bed: Pick<Bed, "width" \| "height" \| "cellSizeCm">, grid)` uses `bedCellCm`; `objectShape`, `autoLayoutBeds`, `siteObjectSize` follow. l.1499 a11y label: sum of `plantsInPlanting` | 1 |
| `site/SiteBedContents.tsx` + callers (`SiteRenderer` l.78, `SiteCanvas` l.737, `SiteOverview` l.248, `SiteObjectShape` l.80) | pass `bedCellCm(bed, …)`; stage 3: one rect and one icon per free-bed planting instead of one per cell | 1, 3 |
| `store/gardenSlice.ts` l.439, `SiteMapPage.tsx` l.186/296/304 | footprint and `draftToBed` with the bed's size; the map's resize goes through the same `updateBed` checks | 1 |
| `planner/PlannerDialogs.tsx` | `bedToDraft`/`draftToBed` take `bedCellCm`; stage 2: layout and cell size fields calling `setBedGrid`, "Create a new bed with this grid" (§3.6, §7.1) | 1, 2 |
| `GardenPlanner.tsx` l.297, `usePlanActions.ts` l.83 | `validatePlacement(…, bedCellCm(bed, gridCellSizeCm))` | 1 |
| `GardenPlanner.tsx` garden file (l.621–660) | import passes `cellSizeCm`, `layout` and `gridUpdatedAt` to `addBed` (sanitised there); export unchanged | 1 |
| `BedOverviewCard.tsx` l.48/67, `BedEditor.tsx` l.170/201, `PrintBedLayout.tsx` l.84–85, `GardenPlanner.tsx` l.691/750 | size with `bedCellCm`, plant numbers with `plantsInPlanting` | 1 |
| `BedEditor.tsx` | asks before rendering a bed above 10,000 cells through `BedGrid` (§9) | 1 |
| `Dashboard.tsx` l.81, `GardenMap.tsx` l.137, `mapPins.tsx` l.85, `PlantDetail.tsx` l.271 | plant numbers: sum of `plantsInPlanting` over growing plantings | 1 |
| `CommandPalette.tsx` l.244–245 | classic and square beds: cell count as today; free beds: area (`formatArea`) instead of cells | 1, 3 |
| `BedCropList.tsx` l.39–44 | rows built from growing plantings (sum per crop), anchor still the first cell in `bed.cells` order | 1 |
| `season.ts` `getHarvestReady` l.276 | iterates growing plantings, `entry.cells` becomes `entry.plants` | 1 |
| `lifecycle.ts` `gardenSeasonsList` l.296–297 | `e.plants += plantsInPlanting(…)`; `addCrop` keeps cells for classic and square beds and carries the area for free beds | 1 |
| `placementValidation.ts` | **PR 1 keeps the cell radii** (3 cells for antagonists, 1 for direct neighbours, l.49/53) in classic beds, so classic warnings do not change. Square and free beds use cm radii (90 cm, 30 cm). Stage 2: density note when a square holds more than twice `defaultPerSquare`. Stage 3: neighbour analysis per planting rectangle (edge distance), not per cell: antagonists and companions count within the direct radius, 30 cm edge to edge, as `analyzeNeighbours` does per cell (`freeNeighbours` in `lib/freeBeds.ts`) | 1–3 |
| `bedRecommendation.ts` | `config.gridCellSizeCm` = the bed's size; square beds: step 1 with default counts. Free beds: auto-fill hidden | 1–2 |
| `GardenPlanner.tsx` l.270, `useSowingAgenda.ts` l.24 (`freeCells`) | free beds: free area ≥ one default footprint of the crop | 3 |
| `lib/sharing.ts` | §6.4 | 2–3 |
| `rotation.ts` l.70, `occupancy.ts` l.642, `sharedKeys` | unchanged: all keys of a bed are on one grid (invariant 8) | – |
| `planTasks.ts` | unchanged: titles stay without counts. The sync re-titles unedited tasks (l.227), so a count in the title would churn tasks on every count edit | – |
| `SeedInventory.tsx` l.100, `SeasonTimeline.tsx` l.123, the `cells.length > 0` checks | unchanged (they ask "is anything planted", or count species) | – |

Labels that count cells as cells stay: `season.cells` in `BedTimeline`, `EndSeasonDialog`, `PlannedThisWeek`, `PlantingDateDialog` and `SeasonsList`. In square beds a cell is a square; in free beds these places show the area instead (`formatArea`).

## 6. Compatibility

### 6.1 What an older build does

| Data | Older build (any version with plantings) | Build before plantings |
|---|---|---|
| Classic bed with counts | Grid as today; one plant per cell; count carried through every edit (unknown field). A crop change in that build keeps the count, which the `plantId` guard then ignores. A painted cell can join a counted planting and inherits its density (§3.4) | Ignores the count |
| Square bed | A classic bed at the **global** size. Equal sizes (imperial default 12 in and a 1 ft bed): looks the same, counts ignored, forecasts close (a square credits at most its cell area, §3.5) | Same |
| Square bed whose size differs from the global one (metric 30 cm square bed, global 25 cm) | A classic bed at 25 cm: the bed looks 17 % smaller in each direction on the map and in forecasts; keys and crops are intact | Same |
| History with `grownAs` | Ignored: one plant per cell and today's area, which is what that build shows for every bed | Same |
| Free bed (stage 3) | A classic bed of small cells shown at the global size (60 × 12 cells of 30 cm appear as 18 × 3.6 m), with every crop visible, because the projection is stored (§4.1). Auto-fill, taps and clearing work on real rows and change only what the user touches. Painting can join a cell into a planting with equal fields (`joinTarget` joins anywhere), which the new build then shows as a planting that is not a rectangle (§7.3). `layout`, `cellSizeCm`, `gridUpdatedAt`, `count` and `grownAs` are carried. The budget is not enforced there (§4.2) | Same view; edits go through cells-wins as for any bed |

Older builds show what the stored rows say: one row per key, one plant per row, at the global cell size. Labels such as "3 carrots" in the dashboard or the bed list are cell counts there. The square and free rows are the visible degradation of this design: wrong physical size and plant numbers in older builds, no data loss. The web build updates itself; for the store builds, release notes should ask to update all devices before using free beds.

### 6.2 `cellsSig` and the projection

- `count`, `grownAs`, `layout`, `cellSizeCm` and `gridUpdatedAt` are not in `hashCells`, so editing them does not change `cells` and an older build does not see it as a cells edit.
- `deriveCells` does not change: one row per usable key, in every layout.
- `applyCellsWins` keeps a planting's count and `grownAs` when its keys survive (it spreads the planting). Rows that join through the new code's `joinTarget` without a count join only plantings without a count; older builds' joins ignore counts (§3.4).

### 6.3 Merge, sync and backups

- `mergePlantings` unions whole plantings, so a count travels with its planting and the newer `updatedAt` wins, as for variety and notes. Any count edit stamps `updatedAt`.
- **Grid rule in `mergeGarden`.** Without it, device A's grid change is lost when device B merges: B keeps its local bed fields (l.907–913). New rule, only when the two sides' `gridUpdatedAt` differ (absent = EPOCH); equal stamps change nothing, so the global setting never takes part:
  1. The newer side wins the **grid unit**: `layout`, `cellSizeCm`, `width`, `height`, `paths`, `gridUpdatedAt`. Name, type and the other bed fields stay local, as today.
  2. **Layout stamp, after `mergePlantings`:** when the layouts differ, every planting whose chosen copy came from the older side:
     - id also present on the winning side: takes the winning copy's `grownAs` (present or absent), as step 3 does for keys. An older-build note edit on a planting A cleared after the switch therefore keeps A's reading;
     - id only on the older side, cleared, without `grownAs`: gets `grownAs = olderBed.layout ?? "grid"`.

     `updatedAt` is kept. Both devices see the same copies and the same winner, so the result converges. No keys change and no counts are written.
  3. **Size race, only when the effective cell sizes differ.** New code changes the size only on an empty bed, so this happens only when A changed the size while B, not yet synced, planted on the old grid. After `mergePlantings`, every planting whose chosen copy came from the older side:
     - id also present on the winning side: takes the winning copy's keys (the winner already converted it), other fields by `updatedAt` as usual;
     - id only on the older side: keys converted once by overlap (`overlapKeys`), an explicit count equal to its plant number on the older grid (`plantsInPlanting` with the older bed), `updatedAt` kept. Both devices start from the same copy and the same two grids, so both compute the same keys.

     Then `fitToBed` with the winning bed and `resolveDoubleClaims` settle bounds and collisions with A's new crops by the existing ranking. A converted cleared planting above `historyKeys` keeps its first 1,024 keys (the existing cap, l.347); its plant number stays through the count. This needs a concurrent size change and is accepted.
  - For every bed whose grid never changed, the rule is a no-op.
- **Accepted residuals of the rule:** in the size race, a key edit the older side made to a planting the winner already has is discarded (the winner's keys win; other fields still merge by `updatedAt`). `resolveDoubleClaims` extends an existing handover block (`plantings.ts` l.462–465); new code extends it only when the block has no `grownAs` (the handed keys come from a growing planting, which is always in the current layout) and otherwise creates a new block with `uniqueId`, so keys of two layouts never share a block. Older builds extend regardless; the block then reads a few keys in the older layout.
- **Accepted residual, effective size of an older classic bed:** a bed that never stored `cellSizeCm` is read at each device's global cell size, so with different global sizes one device can see a size race against the winner's `cellSizeCm` and the other not; their results then differ until the next sync adopts one of them. Neither device knows which size the older side planted at, so no rule can settle it; it needs different global sizes on the two devices (the global size is synced, so this is rare) and either a size change on an empty bed with a concurrent plant on the old grid, or a layout switch on a planted bed at one device's own effective size (for example 30.48 cm squares against a 30 cm global size elsewhere) (pinned in `plantCountsModel.test.ts`).
- **Residual risk, named:** older builds do not know `gridUpdatedAt` and keep local bed fields, as today. An older build that merges after a size change on another device runs `fitToBed` with its old bed size (l.913), which can cut crops planted on the new grid; if it then edits them, the cut copies win by `updatedAt`. The next new-build merge restores the newer grid but not the cut keys. It needs a size change, an older build that merges before updating, and an edit there; release notes ask to update all devices first.
- A sync that **adopts** a whole remote snapshot (local unchanged, `useBackendSync.ts` l.131) takes the remote bed as it is, as for any other field: last write wins at snapshot level. This can also replace a layout switch made on the other device.
- Backups: export v2 unchanged. New builds import old backups unchanged: no counts, no layouts.
- The backend's Zod schema is `.loose()`; nothing changes there.

### 6.4 Sharing links

The link points at the same deployment (`window.location.origin`, `sharing.ts` l.51), so the importer is almost always the current build. The template stays `v: 1` and gains optional fields that an older importer ignores:

- per bed `cs` (cell size in cm) and `l` (`"squares"` / `"free"`), both sanitised like the bed fields (§9);
- per row an optional fourth element: plants per cell (`plants / cells`, two decimals when that gives the planting's total back, else the exact quotient), and with it a fifth, the row's group (an integer below `linkBedCells`, one per original planting), so two counted plantings of the same crop and density stay apart. The importer groups rows by crop, density and group (older links: by crop and density) and writes the count. A sixth element `1` marks one plant across a rectangle of squares (§7.2); the importer sets `onePlant` only in a square bed, with a group, on rows that form one rectangle, else it is an ordinary count;
- per square bed `te`, the trellis edge (only an edge, no removal); the importer stamps it with the import time;
- free beds: `r: [x, y, w, h, plantId, plants?, direction?][]` (the direction only for a row that is one rectangle; such a row without a count of its own sends 0 plants, which importers read as "no count"; a row of another shape sends its rectangles with their share of its plants and no direction) instead of `cells` rows (non-rectangular plantings are split into rectangles for the link), so a full 720-cell bed is a short link. An older importer creates the bed empty.

`importTemplateToStore` also checks `w`/`h` against the link limit (§9), which it does not do today (§15).

## 7. UI

### 7.1 Bed dialog (stage 2 for squares, stage 3 for free)

- A `SegmentedControl` "Layout" above the size fields: *Grid* · *Squares* · *Free* (labels in §8). *Grid* is the default and looks as today.
- *Squares*: 12 in by default in imperial, or 30 cm in metric. Open **Customize square size** to edit the size in the current units. The control starts closed; its size-lock or own-size hint also shows below it while closed. A *Grid* bed with its own cell size shows the "Cell size" field.
- *Free*: "Grid" shows 10 cm (4 in in imperial, 10.16 cm) and allows 10–30 cm.
- The grid line under the size fields (`planner.gridInfo`) uses the bed's size. Square beds say "4 × 8 squares".
- A bed that went through `setBedGrid` keeps its own cell size, also when switched back to *Grid*, and it no longer follows the Settings value (field hint `planner.layout.ownSize`).
- Saving calls `setBedGrid` (§3.6). The layout control is always enabled. On a bed with plantings the size fields stay editable, but a value that changes the effective cell size replaces *Save* with **Create a new bed with this grid**, with the hint `planner.layout.sizeLocked` ("Beds with crops or history keep their cell size. A new bed starts without history of its own; its rotation hints still count what grew in the old bed", Q9) and the switch "Use the old bed's place on the map". A classic bed at 12 in becoming a 1 ft square bed is a layout change and saves normally.
- A free bed above 2,000 cells or its byte budget cannot be saved; the hint names the largest size at the chosen grid. The map's bed dialog shows the same messages, because both go through the same store checks.

### 7.2 Square beds (stage 2)

- Select a crop and turn on **One plant footprint**. Select opposite corners to place or plan one plant across the rectangle. Select the same square twice for a 1 × 1 footprint. The user chooses the size for each crop and training method.
  - The first corner must be a free square; it is pressed, named in the square's accessible name ("first corner") and announced in the mode line, and it stays chosen after a refused second corner. The rectangle must be free of crops and paths at the viewed time and at most `FREE_PLANTING_KEYS` squares. Every edge square is checked like a single placement (`validatePlacement`; an inner square has no neighbour outside the rectangle that an edge square lacks): an error refuses, a bad neighbour places it with a warning and a one-tap undo, any other issue stays in the mode line.
  - **Data:** the planting carries `onePlant: true`, set only by this placement (`placePlanting` / `addPlanting` with `onePlant`, which also refuse anything but a whole rectangle in a square bed), and the count `{ plants: 1, cells: keys }`, so older builds, which ignore the flag, still count one plant. A 1 × 1 footprint gets only the count (an ordinary planting with its count field). `isSquareFootprint` is the flag in a square bed on two or more keys that still form one rectangle; a typed count never makes one. Sanitising keeps only a literal `true`.
  - A footprint is edited and removed as a whole: cell edits, paths, "This square only" and partial promote or clear act on all of it or are refused, a crop change on one square is refused, and no new cell joins it (`joinTarget`). Anything that still takes keys from it (a split, a resize or new path trimming it, a lost double claim, cells written by an older build) drops the flag on every part, handed history blocks included (`withFewerKeys`); the count stays a density, so the rest still holds one plant. Each part holds at least one plant (§3.2, rounding is not additive for sparse densities): a footprint that loses a square to a later crop in a merge shows one plant growing and one in the handed history block. That is the model's rule for every split below one plant per key; no part can hold zero, so the two cannot be apportioned to one. The inspector shows "1 plant across n squares" and **Count per square**, which removes the flag (as does any count edit) and leaves an ordinary planting with the same count.
- In the bed dialog, set **Trellis edge** to an edge of the bed grid. The marker appears in the planner and print.
  - **Data:** `Bed.trellis = { edge: "top" | "right" | "bottom" | "left" | null, updatedAt }`; a null edge records the removal so that it syncs. `sanitizeBedGrid` rebuilds it as a fresh object (extra properties dropped, the stamp clamped to at most now + 1 day like `gridUpdatedAt`, so a far-future stamp cannot win every merge) or deletes it. In a merge the newer `updatedAt` wins, a removal included; on a tie the local one stays. Only square beds show it.

- `BedGrid` keeps one button per square. A square shows the crop icon and, when the cell is at least 44 px, its count as a small badge (11 px text) or, up to 16, as an n × n dot pattern. The accessible name gains the count ("Carrot, 16 plants").
- Placing a crop writes no count: the default applies and is shown.
- The inspector (`CellInspector`) gets one count field:
  - **When the density is a whole number ≥ 1** (the default, and everything this field writes): "Plants per square", an `Input inputMode="numeric"` between two 44 px `IconButton`s (− / +), with the default as the hint ("Default for carrot: 16"). It writes `withCount(n × keys)`.
  - **Otherwise** (`{ 10, 3 }` after a split, `{ 1, 4 }` for a crop over several squares, or a value from another device): "Plants in this planting" with the total (`plantsInPlanting`), and the per-square value as a caption formatted with one decimal ("≈ 3.3 per square"). Editing writes `withCount(total)`. A "Per square" button switches to the first form, rounded to the nearest whole number (at least 1).
  - The change applies to the whole planting (all squares of the same crop, variety, date and density). "This square only" splits the square off first, like a variety change does today.
- `PlantInfoPanel` shows "Per square: 16" in square beds next to the spacing fact (l.47).
- `BedStats` keeps its four figures. Occupancy stays cells/usable; in square and free beds "Plants" (the plant total of both layers, `plantsInBed`) replaces "Species" (Q5, answered yes); classic beds keep "Species".
- Phone: the inspector opens in the existing bottom sheet; tablet and desktop: in the side pane. No new layout.

### 7.3 Free beds (stage 3)

`BedGrid` does not scale to fine grids (32 px minimum, one element per cell) and is never used for free beds. They get a `FreeBedCanvas`: one SVG in cm, the bed outline, a light 10 cm grid that appears only from 8 px per cell, and one `<g>` per planting (its cells merged into rectangles, icon, label). It reuses the property map's pieces: the SVG viewBox in cm, the `dnd-kit` sensors with `TouchSensor` delay, and pointer capture for the resize handles (property-map §6–7).

- **Place:** pick a crop in the palette, tap the bed: a rectangle of `ceil(spacing / cell) × ceil(rowSpacing / cell)` cells appears at the tap, snapped to the grid, clipped to free ground. "Rotate" (button and `R`) swaps width and length.
- **Move and resize:** drag the body, drag one of four edge handles. Every change snaps to the grid, never overlaps another planting (the move stops at the neighbour), stays inside the bed and under the planting cap, and is refused with a toast when it would exceed the bed's byte budget (§4.2).
- **Plantings that are not rectangles** (carved by a merge conflict, painted by an older build, §6.1) are drawn as the union of their cells. They can be moved; resizing needs a rectangle, so the inspector offers "Split into rectangles" (a pure function: maximal rectangles, each a planting with the same fields and density).
- **Precise input:** the inspector has "From left", "From top", "Width" and "Length" as `UnitInput unit="cm"` fields. On a phone this is the main way to size a planting: a 10 cm cell is about 6 px wide when a 6 m bed fills a 360 px screen.
- **Plants:** "Plants" (numeric `Input` with − / +, default shown as the hint) and "Plants per station" (1–10). Setting per station to k writes `withCount(stations × k)`. The station count follows the rectangle (§3.2).
- **Touch targets:** handles have a 44 px hit area whatever the rectangle's size, shown only on the selected planting. A tap selects the topmost planting under the finger. The list "In this bed" under the canvas (the existing `BedCropList`, one row per planting in free beds) is the reliable way to select a small planting.
- **Phone / tablet / desktop:** the canvas fills the width and keeps the bed's aspect ratio, up to 60 % of the viewport height. As built (stage 3b): the zoom buttons of the bed header (in the bed menu on phones) zoom from "fits the card" up to 4×, and the canvas then scrolls natively (pan); no pinch gesture yet, because the unselected plantings leave touch to scrolling and the inspector fields are the main sizing path on phones. Phone: inspector in the bottom sheet, palette as today. Tablet and desktop: inspector in the side pane.

### 7.4 Keyboard and screen readers

- Free beds: a roving tab stop over the plantings, as on the map. Arrow keys move the selected planting by one cell, Shift + arrow resizes it from the right or bottom edge, `R` rotates, `Enter` opens the inspector.
- `Delete` in a free bed follows `handleRemoveCell` (`GardenPlanner.tsx` l.530): remove at once, with an undo toast.
- Undo: every change to a free-bed planting is a step of the planner's undo (move, resize, rotate, split, and in the inspector Plants, Plants per station, Arrangement, variety, notes and planted date). A step puts the planting's layer back as it was before it, so a change without a step of its own would be lost with the previous one. A run of edits of the same field (typing, − / +) is one step (`useUndo` `coalesce`), and a write that changes nothing is none. Classic and square beds follow the same rule for the inspector's fields (variety, planted date, notes, per cell), "Plants per square" and "This square only", for main crops and intercrops (`updateFields`, `withLayerUndo` in `GardenPlanner`). Planned main crops have no edit fields in the inspector; their actions (postpone, skip, delete, plan next, mark planted) are undo steps already. Planned intercrops do (variety, notes, plants), and go through the same steps. Undoing an intercrop's "This square only" selects the whole intercrop on that square again.
- Every move and resize is announced in a polite live region: "Garlic, 120 × 20 cm, 8 plants, 30 cm from the left". A refused move announces its reason.
- The canvas is a group named after the bed whose plantings are buttons, also during a drag: no `role="application"`, which would only switch screen readers out of their reading mode for a pointer gesture they do not take part in (the keyboard moves through the buttons).
- Square beds: the squares stay buttons in tab order, as `BedGrid`'s cells are today (it has no arrow-key navigation). The count is changed in the inspector, whose − / + buttons and numeric field are reachable by Tab; no new shortcuts on the grid.

### 7.5 Units

All sizes are stored in cm and shown through `useFormat()` (`formatLength`, `formatDimensions`, `formatArea`) and `UnitInput`. Imperial: square size in inches (12 in), free-bed fields in inches and feet. Counts are formatted with `formatNumber` (the per-square caption with one decimal); budget use with `formatPercent`. No translation glues a unit to a placeholder (`i18n.test.ts` l.75).

## 8. i18n and glossary

New keys in de, en, es, fr and sv. Strings that take `{{count}}` are plural keys with `_one`/`_other`, plus `_many` in es and fr (`i18n.test.ts` l.114). Numbers that are not a plural subject are passed pre-formatted under another name. Working names:

- `planner.layout.label`, `planner.layout.grid`, `planner.layout.squares`, `planner.layout.free`, `planner.layout.ownSize` ("This bed keeps its own cell size"), `planner.layout.sizeLocked`, `planner.layout.newBed`, `planner.layout.newBedName` ("{{name}} (new grid)"), `planner.layout.newBedPlace`, `planner.layout.oldBedName` ("{{name}} (until {{year}})", `year` pre-formatted)
- `planner.squareSize`, `planner.freeGrid`, `planner.squareGridInfo` ("{{cols}} × {{rows}} squares", pre-formatted numbers)
- `planner.perSquareField` ("Plants per square"), `planner.plantsInPlanting` ("Plants in this planting"), `planner.perSquareCaption` ("≈ {{perSquare}} per square")
- `planner.perSquareDefault` ("Default for {{plant}}: {{perSquare}}"): `perSquare` pre-formatted, not a plural key
- `planner.plantsField`, `planner.perStation`, `planner.stationsHint_*` ("{{count}} stations at the crop's spacing")
- `planner.free.place`, `planner.free.rotate`, `planner.free.fromLeft`, `planner.free.fromTop`, `planner.free.splitRect`, `planner.free.tooLarge` ("{{size}} at most at this grid"), `planner.free.budget` ("This bed's notes and crops have reached its storage limit"), `planner.free.budgetOver` ("Saved, but this bed is over its storage limit. Shorten notes or clear old crops"), `planner.free.budgetUse` ("Storage used: {{percent}}"), `planner.free.a11yPlanting_*`, `planner.free.moved_*`
- `planner.largeBedConfirm_*` ("This bed has {{count}} cells and may be slow to show. Open it?")
- `validation.tooDense` ("{{plant}}: {{perSquare}} per square, denser than the spacing allows"): the plant name stands alone, never glued to a number

New glossary rows (`docs/GLOSSARY.md`; terms to be checked by native speakers in review):

| Concept (en) | de | es | fr | sv | Not used |
|---|---|---|---|---|---|
| square-foot bed | Quadratbeet | bancal en cuadrícula | planche quadrillée | kvadratbädd | fr *planche en carrés* (refused by the *carré* rule) |
| square (cell of a square-foot bed) | Feld | casilla | case | ruta | fr *carré*; de *Quadrat* as a label |
| free bed | Freiformbeet | bancal libre | planche libre | fri bädd | – |
| station (one sowing spot) | Pflanzstelle | golpe | poquet | såpunkt | es *estación*; fr *station* |

en says "square" in square beds and "cell" elsewhere, because "square" is the method's own word. The other locales already use one word for both (*Feld*, *casilla*, *case*, *ruta*), and fr cannot use *carré* without widening the glossary test, so they keep the planner-cell term.

## 9. Limits and sanitising

New entries in `LIMITS` (`lib/plantings.ts`):

| Limit | Value | Why |
|---|---|---|
| `bedSide` | 500 cells | 50 m (the dialog's maximum, `usableMetres`) at the finest grid, 10 cm |
| `bedCells` | 250,000 (`width × height`) | what `BedDialog` can produce today (500 × 500 at a 10 cm global grid), so no legitimate bed is ever cut by sanitising; a hostile `w: 1e7` is |
| `linkBedCells` | 10,000 | shared links are untrusted and opened by others: a link bed above it is refused with a toast |
| `largeBedCells` | 10,000 | `BedEditor` asks before rendering a larger bed through `BedGrid` (`planner.largeBedConfirm`) |
| `freeBedCells` | 2,000 | 20 m² at 10 cm; keeps a full bed inside its byte budget (§4.2) and bounds the forecast cost (§10). Larger plots are several beds |
| free-bed projection | 256 KB per bed, 1 MB for all free beds | §4.2; action time only |
| `countCells` | 250,000 (= `bedCells`) | at least the largest key count any planting can have |
| `countPlants` | 1,000,000 | a 25 m² radish bed at square-foot density is about 4,300; generous, but finite |
| `cellSizeMin` / `cellSizeMax` | 10 / 100 cm | the Settings range |
| free-bed planting keys | `historyKeys` (1,024) | so history never truncates a free planting (§3.3) |

- `sanitizeCount(raw, plantId)`: a record with integer `plants` and `cells` in range and `plantId === planting.plantId`, else `undefined`. No partial repair: a broken count is dropped, never guessed. `grownAs` is kept on cleared plantings when it is in the set, else dropped; on growing and planned plantings it is always dropped.
- Bed step in `normalizeGardens` (new, before the plantings of step 1), also used by `addBed` and the template import: `cellSizeCm` finite and in range, else deleted; `layout` in the set and with a valid `cellSizeCm`, else deleted; `gridUpdatedAt` an ISO timestamp and only with a valid `cellSizeCm` (invariant 7), else deleted; `width`/`height` floored and capped at `bedSide`, and when `width × height` exceeds `bedCells` the height is reduced to fit (keys outside go through `fitToBed` like any resize; history keeps them). A free bed above `freeBedCells` loses `layout` and becomes a classic bed of the same cells: nothing is dropped. `replaces` a string of at most 64 characters other than the bed's own id, else deleted (§3.6). Sanitising never applies the byte budget, so a merge never deletes data for size.
- Action-time checks: `withCount` clamps to the limits; the free-bed editor stops a resize at 1,024 keys; `setBedGrid`, `updateBed` (width and height, from the planner and from the map) and `BedDialog` refuse free beds above `freeBedCells` or the budget (§3.6, §4.2). A refused `updateBed` returns the bed unchanged; the dialog shows the reason before saving, so the refusal is never silent.
- Templates: `cs`, `l`, row densities and `r` rectangles go through the same functions; `w`/`h` through the bed step and `linkBedCells`. An `r` rectangle is checked against the bed and the 1,024-key planting cap before any key is generated, so a link cannot ask for more keys than the bed holds.

## 10. Performance

- **Square beds:** no change in size or work; one count object per counted planting.
- **Free beds in memory:** at most 2,000 cells, so at most 2,000 derived rows. `deriveCells` and `hashCells` (a sort of 2,000 strings) run once per write to that bed, a few milliseconds at most on a mid-range phone; other beds are untouched. `freeProjectionBytes` is memoised per bed object.
- **Forecasts:** `forecastPlanting` runs `plantingsAt` (overlap shares) and `bedAt` (density) per planting, each linear in the bed's keys, so a refresh is O(plantings × keys) per bed. In square and free beds the density pass is skipped (§3.5), which removes the `bedAt` view. The remaining `plantingsAt` call stays O(P × K): about 40 plantings × 2,000 keys ≈ 80,000 steps for a full free bed. A budget test pins `plannedPlantingForecasts` plus `bedUseByMonth` for a full free bed with three cycles under 50 ms in Vitest (the existing budget tests use 500–1000 ms for whole-store work). If it fails, `plantingsAt` results are cached per bed and window, as analytics already caches `occupancy` (`cachedOccupancy`).
- **Merges:** the grid rule runs only when the two `gridUpdatedAt` differ; key work happens only in the size race.
- **Quadratic code:** `calculateBedScore` (O(n²), unused) must not be wired to free beds (§15). `analyzeNeighbours` and `getPlacementHints` are linear but meaningless at 10 cm; free beds use a per-planting analysis, O(P²) over a few dozen plantings.
- **Rendering:** free beds draw one element group per planting, on the map as well. That keeps the property map's budget (1,200 crop cells, property-map §6.4) intact.

## 11. Intercropping (stage 4, sketch)

Corn, beans and squash on the same ground break "at most one growing planting per key", which `resolveDoubleClaims` enforces and **older builds enforce too**: an older build that normalises (migration, sync merge, import) would clear one of two overlapping growing plantings, and its snapshot could then replace the newer device's state (the backend keeps whole snapshots, last write wins).

Proposed direction: a second layer, `Bed.intercrops?: Planting[]`, for plantings that deliberately share ground with the main layer.

- `plantings`, `deriveCells` and `cellsSig` stay as they are; the main layer is the "primary" planting per cell the owner mentioned.
- Older builds carry `intercrops` as an unknown bed field (`shapeGardens` spreads the bed) and never resolve claims in it. They lose remote changes to it when they merge, because bed fields are local there; new builds union it by planting id like `plantings`, and `grownAs` and the grid rule of §3.6 and §6.3 apply to it like to `plantings`.
- Forecasts credit each intercrop with a share of the shared footprint (default 1.0 each, so a three-sisters bed yields more than a single crop; Q6), rotation counts every layer, the planner draws intercrops as an outline over the main crop, and warnings are skipped for marked overlaps.

Designed in [intercropping.md](intercropping.md).

## 12. Testing

- **Unit (`plantCounts.test.ts`):** `plantsInPlanting` per layout, with and without a count, with a foreign `plantId`, unknown plants, with and without `grownAs`; `defaultPerSquare` table for every catalog crop at 30 and 30.48 cm (exact floors: 30 / 10 stays 3); `defaultFreePlants`; `plantingAreaM2` with the worked examples of §3.5; `withCount` returns no count for the default and clamps; `sameDensity` (`{9,1}` = `{36,4}`, absent = absent, absent ≠ any).
- **Rounding:** `{1,4}` split into four squares gives 4 × 1 plants (documented, §3.2); `{36,4}` split 1 + 3 gives 9 + 27.
- **Classic continuity:** a classic planting forecasts the same area with and without a count (the 2-cell tomato set to 3 plants); classic placement warnings are unchanged in PR 1 (`placementValidation.test.ts`, `plannerNeighbours.test.ts` untouched).
- **Invariance (property tests in `plantings.test.ts`):** for random plantings with counts, every key writer (`fitToBed`, `resolveDoubleClaims`, `applyCellsWins`, `splitPlanting`, `onKeys`) keeps `plants / cells` and `grownAs`; `applyFields` drops the count on a crop change; the new `joinTarget` joins only equal densities and keeps the target's count; an older-build join (no count check) into a counted planting inherits the density.
- **Older builds and free beds:** a fixture with today's `main` logic (raw same-version load, auto-fill through `updateBed({ cells: [...bed.cells, ...new] })`, a tap through `setCell`) on a stored free bed changes only the touched cells and removes no other key; the stored free bed always has `hashCells(cells) === cellsSig` with full rows.
- **`grownAs` never leaks:** in a square bed, growing carrots resolve to 16 per square before and after `withPlantings`, merges and sanitising; a `grownAs` on a growing or planned planting (hostile input, older-build edit) is dropped by sanitising and ignored by `plantingLayout`; `copyPlantings` for duplicates and "Create a new bed" never carries one.
- **Layout switch:** classic → squares at the same size stamps `grownAs: "grid"` on history: every history planting keeps its plant number and area, growing carrots move to 16 per square, past-season forecasts and planned-against-actual figures are equal before and after, and no key changes. A second switch (squares → free at the same size) keeps the first `grownAs` and stamps `"squares"` on plantings cleared in between.
- **Size lock:** `setBedGrid` with a new effective size is refused on a bed with any planting (planned, growing or cleared alone) and allowed on an empty bed (paths by the centre rule, no widening); `updateBed` ignores grid fields; free-bed cap and budget are checked. A bed switched squares → *Grid* keeps its explicit `cellSizeCm` when the global size changes later; `gridUpdatedAt` without `cellSizeCm` is dropped on sanitising.
- **New bed with this grid:** creates an empty bed with the chosen grid and the suffix name; the old bed keeps every planting and its rename suggestion is shown; rotation hints for the new bed are empty.
- **Map swap:** for an old bed at 30° rotation and z 7, the new bed (other size) has the same centre (to 0.1 cm), rotation and z, and the old object is gone; a swap refused by `exceedsLimits` leaves the map unchanged with the old object in place; one undo removes the new bed and restores the old object exactly.
- **Layout stamp on shared ids:** A switches classic → squares, then clears X (no `grownAs`, square era); an older build B edits X's note (newer `updatedAt`, no `grownAs`); A merges B: X keeps no `grownAs` (square-era reading) and B's note; B's own unsynced cleared planting Y gets `grownAs: "grid"`; both directions give the same garden. `setBedGrid` leaves `updatedAt` of stamped plantings unchanged.
- **Handover blocks:** a handover onto an existing block with `grownAs` creates a new block; onto one without, it extends as today.
- **Layout-only merge:** A switches the layout, B clears a planting under the old layout; both merge directions give identical gardens, B's planting gets the old layout as `grownAs` with its `updatedAt` kept, no keys change and no count is written.
- **Size race merge:** A changes the size of an empty bed and plants; B, unsynced, plants on the old grid. Merging A←B, B←A and a relay A→B→A all give identical gardens: B's plantings converted once by overlap with their totals kept, A's crops intact, collisions settled by `resolveDoubleClaims`; a planting present on both sides takes the winner's keys; equal stamps merge exactly as today, including different global sizes on the two devices. An older-build merge in between pins the residual risk of §6.3 (cut keys) and that the next new-build merge restores A's grid.
- **No behaviour change (stage 1):** `metricsConsistency`, `forecastArea`, `forecast`, `sufficiency`, `analytics` stay green without edits; a fixture with every plant-number label compares old and new counts on classic beds.
- **Sanitising:** hostile counts, `grownAs`, layouts, sizes, `gridUpdatedAt`, `w`/`h` (`1e7`, `NaN`, negative, strings, prototype keys); a free bed above the cap becomes classic with all keys; a free bed whose `layout` is dropped keeps every planting intact.
- **Budget (stage 3):** placing, resizing, a long note, `duplicateBed` and `duplicateGarden` that would push a free bed past 256 KB (or all free beds past 1 MB) are refused and change nothing; `promotePlanting` (full and partial), `clearPlanting`, undo through `setBedPlantings`, `replaceGarden` and a garden-file import over the budget pass with the warning toast; shrinking and neutral writes pass; sanitising never trims for size.
- **`updateBed` resize:** a free bed resized past 2,000 cells from the planner dialog and from the map dialog is refused unchanged and keeps `layout`.
- **Merge and sync:** counts and `grownAs` follow `updatedAt`; an older-build snapshot round trip keeps counts, `grownAs` and free beds.
- **Planner garden file:** export and re-import of a garden with a square and a free bed keeps `layout`, `cellSizeCm`, counts, `grownAs` and plantings; a hostile file is sanitised through `addBed` and `importedBedPlantings`.
- **Sharing:** templates with `cs`, `l`, row densities and `r`; an old template imports as today; a link bed above 10,000 cells is refused; an `r` rectangle larger than the bed or the planting cap generates no keys beyond them.
- **Budgets (`sizeBudget.test.ts`):** a free-bed user (6 beds of 6 × 1.2 m at 10 cm, 3 full cycles a year for 10 years) stays under 1.75 MB at rest, projection included; forecasts and bed use for a full 2,000-cell free bed under 50 ms (§10).
- **Component tests:** the inspector's count field in both forms (whole and uneven density, keyboard, − / +, default hint), `BedDialog` offering a new bed only on a changed effective size of a bed with plantings and showing cap and budget reasons, the large-bed confirmation, `FreeBedCanvas` keyboard moves and live-region text.
- **E2E (Playwright):** square bed: create 4 × 8 ft at 1 ft, place carrots, change to 9, check the forecast and the dashboard plant count; free bed: place garlic, resize to a row with the keyboard, reload, check size and count; phone viewport for both (`mobile-overflow.spec.ts` pattern).
- **i18n:** keys in all five locales, `_many` in es/fr, no `{{count}}` outside plural keys, the glossary rows.

## 13. Implementation plan (small, independently mergeable PRs)

### PR 1: shared model, helpers, per-bed size in every reader (no change for existing data)
Types, `plantCounts.ts`, sanitising (counts, `grownAs`, bed fields, bed caps), `joinTarget`/`applyFields`, `setBedGrid` with the size lock, the `updateBed` filter and cap, the merge grid rule, `bedPlantAreas`/`forecastPlanting` via `plantingAreaM2`, `bedCellCm` in every size reader, `validatePlacement` caller and on the map, plant-number labels via `plantsInPlanting`, `bedUseByMonth` by area, the garden file's bed fields, the link and large-bed limits. Classic beds keep their cell radii, so classic data gives the same numbers and warnings everywhere (§12). No UI to create square or free beds yet. About 20 files, mostly mechanical. Owner side (or anyone): it unblocks both contributors.

### PR 2: square beds with counts (#141)
`layout: "squares"` in the bed dialog with square size, count badges and dot patterns in `BedGrid`, the inspector's count field, `PlantInfoPanel`, density note, auto-fill step 1, sharing `cs`/`l`/row densities, i18n and glossary. Suits jseadragon.

### PR 3: free beds with rectangle plantings and counts (#125)
- **3a:** `layout: "free"` in the model and dialog, the byte budget and cell cap in every growing action, the read-only `FreeBedCanvas` (SVG, one group per planting; free beds never render through `BedGrid`), map drawing per planting, `freeCells` by area, size and speed budgets.
- **3b:** the editor: place, move, resize, rotate, split into rectangles, keyboard and live region, inspector fields, plants per station, per-planting neighbour analysis, sharing `r`, i18n.

Suits jc-23.

### PR 4: intercropping
Its own design first (§11).

PR 2 and PR 3 depend on PR 1 only and can be built in parallel.

## 14. Open questions for the contributors

1. **(jseadragon) Default per square:** the spacing rule gives 1/4/9/16 (§3.4) and differs from the SFG books for lettuce, parsley and onion. Is that good enough as a default, or do you want a curated `perSquare` value per crop in `plants.json` (47 entries, used before the formula)? *Answered (jseadragon, #125): keep the formula as the fallback; a later follow-up may add an optional spacing override per variety, so one variety keeps its spacing across seed lots.*
2. **(both) Yield of dense crops:** the footprint cap gives an SFG tomato 0.74 kg (§3.5). The alternative is today's bed cap only, which borrows area from empty squares. Recommendation: keep the footprint cap and revisit together with per-plant yields in `plants.json`. *Answered (jseadragon, #125): cap at the area of the crop's own squares, as built (§3.5).*
3. **(jseadragon) Crops over several squares:** `{ plants: 1, cells: 4 }` already expresses "1 zucchini on 4 squares". Is a tool for that in PR 2, or a follow-up? *Answered (jseadragon, #125): built as a follow-up in #184 (two corners place one plant over a rectangle, `Planting.onePlant`).*
4. **(jc-23) Station count:** the area rule gives 5 garlic in your 120 × 20 cm row; how does your fork count stations? If it uses rows (a row narrower than the row spacing is one row), we can switch `defaultFreePlants` to that, given the orientation is stored or inferred. *Answered (#125): the direction is stored on `Planting`, never inferred (§3.4).*
5. **(both) Bed statistics:** should `BedStats` show "Plants" in square and free beds instead of "Species"? *Answered (#125): yes; classic beds unchanged.*
6. **(jc-23) Intercropping yields:** full yield for every crop of a three-sisters planting, or a share you set per planting?
7. **(jc-23) Free-bed size and grid:** is 2,000 cells (20 m² at 10 cm) per free bed enough for your beds, and is 10 cm fixed for you? 5 cm would need a lower minimum and quadruples the cells, so the cap would have to drop to 5 m².
8. **(both) Who builds what:** PR 1 first, then PR 2 (jseadragon?) and PR 3 (jc-23?) in parallel. Please say which you want to take. *Answered (jseadragon, #125): the maintainer built PR 2 (#167) and PR 3 (#168, #174), jc-23 added the free-bed pictures (#173); jseadragon followed up with #184.*
9. **(both) Rotation across a bed replacement:** a bed created with "Create a new bed with this grid" starts without rotation hints. Is that fine, or should it inherit the old bed's history for hints, by map overlap or by an explicit link (`Bed.replaces?: bedId`, read only by the rotation checks)? *Answered (jc-23): an explicit link, so rotation hints survive. Built as `Bed.replaces` (§3.6, "Rotation across a replacement").*

## 15. Pre-existing issues found while designing

1. **Bed width and height are never capped on untrusted input.** A backup, garden file or shared link with `w: 1e7` makes `BedGrid` render millions of cells. PR 1's `bedSide`/`bedCells` caps fix it for every path, links are limited to 10,000 cells, and the planner asks before rendering any bed above 10,000 cells, so a large legitimate bed (the dialog allows up to 250,000 cells at a 10 cm grid) is slow only after the user agrees. `BedGrid` virtualisation is out of scope.
2. **`gridCellSizeCm` from a backup is not range-checked** (`dataImport.ts` l.235). A value of `0` or a string makes `(gridCellSizeCm / 100) ** 2` zero or `NaN` in every forecast. Recommendation: the Settings range (10–100), else keep the current value, in PR 1.
3. **`calculateBedScore` is O(n²) and unused outside tests** (`placementValidation.ts` l.155). Recommendation: delete it in PR 1.
4. **`BedGrid` cells can be 32 px** (`MIN_CELL`, l.193), below the 44 px touch target rule. Not changed here; square beds put their controls in the inspector, not in the cell.
5. **The planner's garden file bypasses `normalizeGardens`** (`GardenPlanner.tsx` l.632–656): bed fields go to `addBed` unchecked. PR 1 sanitises them in `addBed` (§9).

## Critical files for implementation

- src/types/garden.ts, new src/lib/plantCounts.ts
- src/lib/plantings.ts (`sanitizePlanting`, `normalizeGardens` bed step, `joinTarget`, `mergeGarden` grid rule)
- src/store/gardenSlice.ts (`applyFields`, `updatePlanting`, `setCell`, `updateCell`, `updateBed`, new `setBedGrid`, `addBed`, the budget check in `updateBedIn`)
- src/lib/metrics.ts (`bedPlantAreas`), src/lib/sufficiency.ts (`forecastPlanting`), src/lib/analytics.ts (`bedUseByMonth`)
- src/lib/site.ts (`bedFootprintCm`), src/components/site/SiteBedContents.tsx and its callers, src/components/site/SiteMapPage.tsx
- src/components/planner/PlannerDialogs.tsx, GardenPlanner.tsx (garden file, `validatePlacement`), usePlanActions.ts, BedEditor.tsx, BedGrid.tsx, CellInspector.tsx, PlantInfoPanel.tsx, BedCropList.tsx, BedStats.tsx, new FreeBedCanvas.tsx
- src/lib/placementValidation.ts, src/lib/bedRecommendation.ts, src/lib/season.ts, src/lib/lifecycle.ts, src/components/layout/CommandPalette.tsx
- src/lib/sharing.ts, src/lib/dataImport.ts, src/hooks/useBackendSync.ts
- docs/GLOSSARY.md, public/locales/{de,en,es,fr,sv}/translation.json, src/test/sizeBudget.test.ts
