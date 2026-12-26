# Design: intercropping (stage 4 of plant counts and free beds, issue #125)

Status: proposal, reviewed (2 rounds) · Base: `main` at `96f3506` (PR 1 shared model #166, square beds #167, free beds part 1 #168; free beds part 2, the editor, not merged yet) · Target file: `docs/design/intercropping.md` · Sketch it replaces: [`plant-counts-and-free-beds.md`](plant-counts-and-free-beds.md) §11

jc-23 in #125: corn, beans and squash on the same ground ("three sisters"). Today **at most one growing planting per key** rules that out: `resolveDoubleClaims` enforces it in this build and in every older build that normalises. This document turns the §11 sketch (a second layer `Bed.intercrops?: Planting[]`) into a model, closes the one real hole it has with older builds (§5.2) and stages the work in four PRs. As in the parent document, §2 marks what is decided and what is proposed.

## 0. Where things stand (what I read)

- **Model** (`src/types/garden.ts`): `Planting` (l.79–117) documents "At most one growing planting per cell key" (l.76) and "id unique across all gardens" (l.77). `Bed.cells` is the persisted projection of the growing plantings, `cellsSig` its hash (l.138–144). `count` and `grownAs` are on `Planting` (l.108, l.114); `cellSizeCm`, `layout`, `gridUpdatedAt` on `Bed` (l.152–156).
- **Projection and claims** (`src/lib/plantings.ts`): `deriveCells` (l.209) projects growing plantings, first claim wins; `resolveDoubleClaims` (l.484) clears or hands over every second growing claim on a key; `withPlantings` (l.254) derives `cells` and `cellsSig`; `fitToBed` (l.261) drops growing and planned keys outside the bed or on paths.
- **Unknown fields survive older builds:** `shapeGardens` spreads each bed (l.738–742); `sanitizePlanting` copies every non-prototype field (l.318–322); `withPlantings` spreads the bed; `updateBed` strips only `cells`, `plantings`, `cellsSig`, `id` and the grid fields before spreading (`gardenSlice.ts` l.411–413). A new bed field therefore travels through every older build's normalise and bed write.
- **Older builds and bed fields in a merge:** `mergeGarden` (l.1092) takes the **local** bed (`target = grid ? grid.bed : bed`, l.1100) and only merges `plantings` (l.1098). An older build that merges keeps its own copy of any unknown bed field and drops the remote one. `mergeBedGrid` (l.1008) is the only rule that takes bed fields from the remote side, and only the grid unit (l.975).
- **Sync** (`src/hooks/useBackendSync.ts`): a device with no local change **adopts** the server snapshot wholesale (l.257–258, `applySnapshot(data, "adopt")` → `normalizeGardens(remote)`, l.132–133); with local changes it merges (l.252–254 → `mergeGardenStates`). The payload is `COLLECTION_KEYS` plus `settings` (`buildPayload`, l.94–100); the backend stores unknown top-level keys verbatim (`SyncPayloadSchema … .loose()`, `backend/src/schemas.ts` l.62–73). Deletions do not propagate through merges (`plantings.ts` l.1088–1091), only through adopt.
- **Duplicates by older builds:** `cloneBed` (`gardenSlice.ts` l.282–286) JSON-clones every bed field except `plantings`, `cells`, `cellsSig`, so this `main` would copy an `intercrops` array **with its ids and its history** into `duplicateBed` (l.639) and `duplicateGarden` (l.587). `dedupeIds` (l.753) repairs duplicate planting ids, but only in `normalizeGardens`, and a same-version load is not normalised (`store/index.ts` l.100–108, `merge` l.153). Plan task ids are `"<plantingId>:<kind>:<n>"` (`planTasks.ts` l.27, l.76), so a duplicated id merges the tasks of two beds.
- **Size lock:** `setBedGrid` refuses a new cell size only when `b.plantings.length > 0` (`gardenSlice.ts` l.441).
- **Lifecycle actions** take `(gardenId, bedId, id)` and run pure functions over `b.plantings`: `promoteInPlantings` + `resolveDoubleClaims` (l.875–885), `clearInPlantings` (l.887), `clearBedPlantings` (l.894), `turnIntoPlanInPlantings` (l.901), `endGardenSeason` by ids (l.907). Undo restores `b.plantings` through `setBedPlantings` (l.703). Promoting asks to clear the growing occupants of the keys (`usePlantingLifecycle.ts` l.57, `lifecycle.ts` `occupantsOf` l.66).
- **Readers of `bed.plantings`:** 146 uses in 34 files. The ones that matter here: plan tasks (`planTasks.ts` `gardenPlanTasks` l.164–172), rotation (`rotation.ts` `bedRotation` l.89, l.106), issues (`occupancy.ts` `BedIssueCache` l.428, `bedIssues` l.507, same-key time overlap l.522–546, `rotationIssues` l.592), `suggestPlannedDate` (l.688), forecasts of plans (`sufficiency.ts` l.400, `forecastPlanting` l.339), analytics (`analytics.ts` attribution l.119, `bedUseByMonth` l.320–338, which already counts a key held twice once, `gardenAnalytics` l.515), `useTaskActions.ts` l.21, sharing (`sharing.ts` l.31).
- **Readers of `bed.cells` (main layer only by construction):** `bedPlantAreas` (`metrics.ts` l.116), so `plantedAreaByPlant`/`getForecastYield`; `getHarvestReady` (`season.ts` l.263); `freePlantings` in `FreeBedCanvas` (l.81); `takenKeys` (`freeBeds.ts` l.86); the plant-number labels of PR 1.
- **Area rule** (`plantCounts.ts` `plantingAreaM2`, l.229): classic = keys × `plantAreaM2` (never less than a cell per key); squares and free = `min(plants × spacing area, footprint)`.
- **Free-bed budget:** `freeProjectionBytes` (l.355) measures `JSON.stringify(bed.cells)`; `freeBedRefusal` (l.379) compares before/after in `updateBedIn` (`gardenSlice.ts` l.329–360). Intercrops have no projection, so today they would not count at all.
- **Planner cell** (`BedGrid.tsx` l.114–209): all four corners are taken: top-left (count badge, handover dot), bottom-left (plan badge, l.186–193), top-right (warning, l.199–202), bottom-right (notes, l.204–207). Planned plans use a dashed outline, selection a ring, conflicts a box shadow. The middle of the bottom edge is free.
- **Guilds:** `three-sisters` (`data/guilds.ts` l.17–34) places corn, bean and pumpkin in **separate** cells of a 3 × 3 block.
- **Glossary:** companions are de *Pflanzpartner*, sv *samodling* (`GLOSSARY.md` l.34), so sv *samodling* is taken. Two de strings still say "Mischkultur" for companion hints and guilds (`de/translation.json` l.260, l.2617): off-glossary leftovers. "Mischkultur" is the common German word for growing crops together on one bed, and the owner calls this feature that.
- **Readers found in review** (classified in §4): `PlannerDialogs.tsx` l.79/l.84 (`hasPlantings` drives the size lock and *replace*) and l.96 (shrink check), `PlantingDateDialog.tsx` l.46 (`occupantsOf` on promote), `usePlanActions.ts` l.94–169 (undo snapshots), `CellTimeline.tsx` l.110, `useCellTimeInfo.ts` l.41 and l.71, `planTime.ts` `gardenSeasons` l.57, `lifecycle.ts` `plansDueBy` (l.378) and `historySeasonCount` (l.411), `BedOverviewCard.tsx` l.48, `plantsOnRows` (`Dashboard.tsx` l.83, `GardenMap.tsx` l.138, `SiteOverview`), `Dashboard.tsx` `uniquePlantIds` l.87, `PlantDetail.tsx` l.274.

## 1. Goals and non-goals

**Goals:** several growing crops on the same keys on purpose; every layer counts for yield, rotation, tasks and analytics; older builds, backups and sync partners neither clear nor lose intercrops; classic, square and free beds.

**Non-goals:** intercrops on the property map (the a11y label names them, the drawing stays main-only); moving a planting between layers; a "same ground" variant of the three-sisters guild (Q2); relay cropping as a concept of its own (a later intercrop is just an intercrop with a later date).

## 2. Decisions at a glance

| Question | Decision | Status |
|---|---|---|
| Where intercrops live | `Bed.intercrops?: Planting[]`, absent or empty = none. Same `Planting` type, same invariants except the claim rule | Proposed (from §11) |
| Not chosen: a marker on `plantings` | Older builds run `resolveDoubleClaims` on `plantings` at every normalise and would clear one of two overlapping crops (§3.2) | Decided by the code |
| Not chosen: nested in the main planting | Lifecycles differ (corn cleared before squash), and older builds copy nested data into both halves of every split and into handover blocks (§3.2) | Decided by the code |
| Projection | None. `deriveCells`, `cellsSig`, `bed.cells` stay main-only | Proposed |
| Older-build merges | Their merge drops remote intercrop edits. New builds **never adopt intercrops from a snapshot written by an older build**: they union them (§5.2) | Proposed |
| Yield | Each intercrop: `min(plants × spacing area, footprint)` in every layout, no share with other layers, no bed cap; main layer unchanged | jc-23's answer to Q6; formula proposed (§6) |
| Rotation, tasks, analytics | Every layer counts | Proposed |
| Must an intercrop overlap a main planting? | Created on top of one, but not an invariant: it may stand alone later | Proposed (§4) |
| Caps | 500 intercrops per bed; at most 3 growing intercrops on one key (action time) | Proposed (§10) |

## 3. Model

### 3.1 Types

```ts
export interface Bed {
  // … unchanged …
  /**
   * Plantings that share ground with the main layer on purpose (intercropping).
   * Same invariants as `plantings`, except that their keys may overlap anything.
   * Never projected into `cells`. Absent = none (an empty array is not stored).
   */
  intercrops?: Planting[];
}
```

`Planting` does not change. An intercrop carries `count`, `grownAs`, `dismissedTasks`, `successionOf` (within its layer) exactly like a main planting.

### 3.2 Why a bed field and not something on `plantings`

- **Overlapping plantings in `plantings` with a flag:** an older build loads a newer state un-normalised, but every sync merge, import and migration runs `normalizeGardens`, whose step 4 is `reconcileBed` → `resolveDoubleClaims` (l.837). One of the two growing crops loses its keys; the result is pushed and adopted by the newer device. That is data loss on the first older-build sync.
- **Nested in the main planting** (`Planting.intercrops`): older merges would carry it per planting by `updatedAt`, which is attractive, but `splitPlanting` (l.875), every handover block in `resolveDoubleClaims` (l.539–541) and `applyFields` spread the planting, so one intercrop ends up in several plantings, and clearing the corn would freeze the squash in a cleared planting.
- **A bed field** is never read by the claim rule, the projection or `applyCellsWins`. Its only weakness is the merge in older builds (§0), which §5.2 closes on the newer side.

### 3.3 Invariants (enforced by sanitising and the store actions, pinned by tests)

1. Every element satisfies the `Planting` invariants of `garden.ts` l.67–77 except "at most one growing planting per key": intercrop keys may overlap main keys and each other.
2. Planting ids are unique across **both** layers of all gardens. `dedupeIds` (exported for the load-time check, §5.1) runs in **two passes**: first every main layer in today's order, so main ids are renamed exactly as today and never because of an intercrop; then every intercrop layer, whose duplicates (of main ids or of each other) are renamed.
3. Growing and planned intercrop keys are inside the bed and not on a path (`sanitizePlanting` with the bed's size, `fitToBed`); history keeps up to `historyKeys`, as for main plantings.
4. `grownAs` only on cleared intercrops (`withoutStrayGrownAs` applies to the layer).
5. `bed.cells` and `cellsSig` never depend on intercrops.
6. `intercrops: []` is never stored; the field is deleted instead (older builds then carry nothing).

## 4. Readers and writers to change

**One helper**, `src/lib/layers.ts` (new, pure):

- `bedIntercrops(bed)`: `bed.intercrops` if it is an array, else `[]`.
- `allPlantings(bed)`: `plantings` then intercrops, memoised per bed object (WeakMap, as `nonGridPlantings` in `sufficiency.ts` l.272).
- `findPlanting(bed, id): { planting, layer: "main" | "intercrop" } | null`, memoised per bed (one id map), so callers ask `findPlanting(bed, id)?.layer === "intercrop"`; no separate `isIntercrop`.
- `withIntercrops(bed, list)`: `fitToBed`, stray `grownAs` removed, cap, field deleted when empty. **No** `resolveDoubleClaims`.
- `withLayers(bed, plantings, intercrops)`: `withPlantings` for the main layer (unchanged), `withIntercrops` for the other.
- `layeredPlantings(bed): { planting, layer }[]` (PR 4b), memoised per bed: the one rule for readers that count both layers. The main layer as it is, then every intercrop that `findPlanting` resolves to itself; an intercrop whose id a main planting or an earlier intercrop holds (an unrepaired older-build duplicate) counts nowhere. `intercropSet(bed)` (the counted intercrop objects) and `currentPlantIds(bed)` (rows plus growing intercrops) derive from it.

**Store** (`gardenSlice.ts`), all through `updateBedIn` so the budget check sees both layers:

- `updatePlanting`, `deletePlanting`, `postponePlanting`, `skipPlanting`, `promotePlanting`, `clearPlanting`, `turnIntoPlan`, `setPlanTasksDismissed`: find the layer with `findPlanting` and run the same pure function on that array. On the intercrop layer, promote skips `resolveDoubleClaims` and `usePlantingLifecycle` skips the occupant question (l.57).
- New `addIntercrop(gardenId, bedId, plan: NewPlan | NewGrowing)`: keys through `planKeys`, refused when a key would carry a fourth growing intercrop (§10). Returns the id.
- `clearBed` and `endSeason` include intercrops (the end-season dialog offers growing plantings of both layers).
- `setBedPlantings(gardenId, bedId, plantings, intercrops?)`: undo snapshots of intercrop actions pass both; `undefined` leaves intercrops as they are, so today's callers are untouched.
- `updateBed` strips `intercrops` like `plantings`. `setBedGrid`'s size lock checks both layers (`allPlantings(b).length > 0`), and its layout stamp stamps cleared intercrops too.
- `cloneBed`/`copyPlantings`: intercrops copied like plantings (growing and planned only, fresh ids, `successionOf` remapped within the layer); the clone must strip `intercrops` from the JSON-cloned rest.
- Garden file (`GardenPlanner.tsx` l.691–717): `importedBedPlantings` for each layer, written through `setBedPlantings(…, intercrops)`.
- Bed dialog (`PlannerDialogs.tsx`): `hasPlantings` (l.79) becomes `allPlantings(bed).length > 0`, so the size lock and *replace* (l.84) also apply to a bed with only intercrops; the shrink check (l.96) also looks at planned intercrops.
- Promote dialog (`PlantingDateDialog.tsx` l.46): no occupant list for an intercrop; for a main planting it stays `occupantsOf(bed.plantings, …)` (intercrops are never occupants).
- Undo (`usePlanActions.ts` l.94–169, `GuildPicker`): snapshots and the `guardUndo` identity check cover both layers; intercrop actions restore through `setBedPlantings(…, plantings, intercrops)`.

**Readers that count every layer** (switch to `allPlantings`): `gardenPlanTasks`, `useTaskActions` (via `findPlanting`), `bedRotation`, `BedIssueCache.rows`, `bedIssues`, `plannedPlantingForecasts`, `buildAttributionIndex`, `gardenAnalytics`, `bedUseByMonth` (counts a key once already), `gardenSeasonsList`, `planTime.ts` `gardenSeasons` (l.57), `lifecycle.ts` `plansDueBy` and `historySeasonCount`, `useCellTimeInfo.ts` (l.41, l.71) and `CellTimeline.tsx` (l.110; intercrop rows marked), HarvestLog's planting picker, `SeasonTimeline`/`BedTimeline` (intercrop rows marked), `PlannedThisWeek` on Heute, `PlantDetail.tsx` l.274 (where this crop grows).

Readers that need a layer they cannot look up cheaply take it as a parameter (PR 4b): `forecastPlanting(p, bed, ctx, occOf, layer?)` and `plantingIssues(bed, p, ctx, layer?)`. Without it the layer comes from `findPlanting` (a planting that is not stored counts as main); `plantingIssues(…, "intercrop")` checks a prospective intercrop (4c's add flow); analytics passes the layer so it never rebuilds an id map per planting.

**Readers that stay main-only on purpose:** `deriveCells`, `hashCells`, `resolveDoubleClaims`, `joinTarget`, `applyCellsWins`, `plantingsAt`/`bedAt` (they model one crop per key and feed the main layer's density and overlap shares, which intercrops must not change), `takenKeys`/`findFreeSpot`, `suggestPlannedDate` for main plans (an intercrop does not block ground).

**Readers that add intercrops explicitly:** `plantedAreaByPlant` (adds `intercropAreas`, §6), `getHarvestReady` (growing intercrops as extra entries), plant-number labels: `plantsOnRows` gets a sibling `plantsInBed(bed, …)` = rows plus `plantsInPlanting` of growing intercrops, used by `Dashboard.tsx` l.83, `GardenMap.tsx` l.138 and `SiteOverview` (so "3 corn, 9 beans, 4 pumpkins"); `plantsByCrop` likewise for `BedCropList` and `BedOverviewCard.tsx` l.48 (occupancy stays main-only, it measures ground); `Dashboard.tsx` `uniquePlantIds` (l.87) adds growing intercrop crops. Also (PR 4b): frost risk (`frostRiskByBed` and the weather alerts' planted crops: growing intercrops with their planting date, the same harvest-window check as rows), the plant number of `BedEditor` and the planner header (`plantsInBed`), `PlantDetail`'s year-plan contexts, `SeasonTimeline` (current crops include growing intercrops; a crop row is marked when it stands in the bed only as an intercrop), and the "in the garden" sets of `PlantList`, `SeedInventory` and `PreservationGuide` (`currentPlantIds`).

**Follow-ups (still main-only, small):** `useSowingAgenda` and `GardenPlanner`'s agenda `plantIds` (crops already in a bed), `TaskCalendar` "generate tasks" (per crop of `bed.cells`), `CommandPalette` bed rows (cell count per crop), `weather/frost.tsx` "anything planted" check, `generateWateringAdvice`'s planted beds.

**Standing alone.** An intercrop starts on top of a main planting (§8), but corn may be cleared before the squash, and a merge may remove the main crop. Requiring overlap would mean deleting or promoting data on a lifecycle event, which older builds would not do anyway. So an intercrop may stand alone; it is drawn the same way, and older builds show that ground as empty and may plant there, which is a valid state for the new build.

## 5. Compatibility

### 5.1 What an older build does

| Data | Older build (any version with plantings) |
|---|---|
| Bed with intercrops | Shows the main layer only. Carries `intercrops` through normalise, edits, resize, undo, export (unknown bed field, §0). Never resolves claims in it |
| Resize or path on intercrop keys | `fitToBed` only touches `plantings`; intercrop keys outside the bed stay until the next new-build write or normalise. New readers filter unusable keys, as `plantingsAt` does |
| Merge (both changed) | Keeps its **own** `intercrops` and drops the remote copy (§0). Closed on the newer side, §5.2 |
| `duplicateBed` / `duplicateGarden` | Copies intercrops with the same ids and history (`cloneBed`, §0). Repaired by `dedupeIds`, see below |
| Size change on a bed with only intercrops (this `main`) | Allowed by the old lock (l.441): intercrop keys are read on the new grid. Needs a bed whose main layer is empty, accepted and named |
| Size race in its merge | `mergeBedGrid` converts main plantings only; intercrops keep old-grid keys. Needs a concurrent size change, accepted |
| End of season | Clears main plantings only; intercrops stay growing until the user clears them in a new build |
| Planner garden file from a new build | `handleImport` lists bed fields explicitly and imports plantings only (`GardenPlanner.tsx` l.707–717), so intercrops are dropped. Accepted: the import creates a new copy of the garden, the source keeps them |

**Duplicate ids at load.** Because a same-version load is not normalised, the store's `merge` (`index.ts` l.153) runs `dedupeIds` when a linear scan finds a planting id twice (both layers, all gardens). That is deterministic, cheap and repairs older-build duplicates before plan tasks are generated. `gardenPlanTasks` also skips an id it has already seen, as a last-resort guard.

### 5.2 The merge hole and how it is closed

Sequence without a fix: device A (new) adds beans as an intercrop and pushes. Device B (older) has its own changes, merges, keeps its old `intercrops` (none) and pushes. A has no local change since its push and **adopts** B's snapshot: the beans are gone on every device. This needs only one older device that edits something, not a concurrent intercrop edit, so it cannot be left as a named residual.

**Fix: snapshots say whether their writer knows intercrops.**

- `buildPayload` adds a top-level `caps: ["intercrops"]`. The backend stores it verbatim (`.loose()`); older builds do not send it, because their `buildPayload` only lists their own keys.
- `caps` comes from the server and is untrusted: the writer counts as intercrop-aware only when `Array.isArray(data.caps) && data.caps.includes("intercrops")`. Anything else (absent, a string, an object) counts as an older writer, which only ever leads to the safe union.
- `applySnapshot(data, "adopt")` for an older writer: every bed present on both sides gets `withIntercrops(bed, mergePlantings(local, remote))` after `normalizeGardens(remote)`, so `fitToBed`, the 500 cap and stray-`grownAs` removal apply; then `dedupeIds` (two passes) over the result. Everything else is adopted as today. An older writer cannot create, edit or delete an intercrop, so its snapshot is never authoritative for them.
- **The restored intercrops must be pushed.** Today the adopt path sets `lastPushedRef` to the post-adopt payload (`useBackendSync.ts` l.260), and `push` skips a body equal to it (l.303), so the union would stay on this device until the next edit and the server would keep the older snapshot. `applySnapshot` therefore returns `{ restored: boolean }` (true when the union added or changed any intercrop); when it is true the pull sets `lastPushedRef.current = ""` instead, so the next push goes out and the server snapshot carries the intercrops and `caps` again.
- `mergeGarden` (merge mode, also merge import) unions `intercrops` by id with `mergePlantings` (newer `updatedAt` wins, `dismissedTasks` unioned), then `fitToBed` with the merged bed; no `resolveDoubleClaims`. `mergeBedGrid` applies steps 2 and 3 to both layers (its `fromOlder` uses each layer's maps).
- **Accepted residual:** an intercrop deleted on a new device C can come back when an older device B still holds it, pushes, and A adopts with the union. Merges already resurrect deleted plantings (`plantings.ts` l.1088); deleting an intercrop is rare next to clearing it, which is a status change and merges correctly.
- **Overwrite import** of a backup is the user's explicit choice and stays a plain adopt, also for older backups (they carry intercrops verbatim if they were taken after a new build wrote them).

### 5.3 Backups, export, persist

- No persist version bump (it would not stop older builds, parent §0). `gardens` is already in `PERSISTED_KEYS`; no new top-level key.
- Export v2 unchanged: intercrops are a bed field inside `gardens`. The CLAUDE.md checklist "Adding a New Data Type to Export/Import" does not apply; `normalizeGardens` sanitises intercrops on every import path (bed step: `sanitizePlanting` per element with the bed's size, `capPlantings` with the intercrop cap).
- `caps` is a payload field only, never persisted and never exported.

## 6. Yield and forecasts

jc-23 answered Q6 of the parent document: "each crop is credited with its own number of plants × its spacing area", and Q2 (the footprint cap of square and free beds): "Keeping the footprint cap is fine." **Rule**, both answers together: an intercrop's area is `intercropAreaM2(p, plant, bed, grid) = min(plantsInPlanting × spacing area, usable keys × cell area)`, **in every layout**. That is `plantingAreaM2`'s square/free branch; in classic beds the per-cell floor of `plantAreaM2` would credit a squash on 9 cells of 30 cm with 9 × 1.62 m², so it is not used for intercrops.

- **No share with other layers:** the main layer's area, density pass and time-overlap shares stay as they are (`plantingsAt` and `bedAt` are main-only), and intercrops take no share from each other. A three-sisters bed therefore yields more than its corn alone, which is the point of the method.
- **No bed cap** for intercrops; the footprint cap bounds each one, so a bed yields from at most (1 + its intercrop layers) × its area, with at most 3 growing intercrops per key (§10).
- **Where:** `forecastPlanting` takes the intercrop branch when its `layer` parameter says so, else when `findPlanting(bed, p.id)?.layer === "intercrop"`: area from `intercropAreaM2`, no density pass, no overlap share, harvest months from `occupancy` as today. `plantedAreaByPlant` adds `intercropAreas(bed)` for growing intercrops after `bedPlantAreas`, whose one-row-per-`cells` contract (`calculateSufficiency`) stays untouched.

Worked example, classic 3 × 3 bed at 30 cm (0.81 m²), corn main, beans and pumpkin as intercrops on all 9 cells, no counts:

| Planting | Plants | Area m² | kg |
|---|---|---|---|
| Corn (main, today's rule, bed cap) | 9 | min(9 × 0.225, 0.81) = 0.81 | from its kg/m² as today |
| Beans (intercrop) | 9 | min(9 × 0.04, 0.81) = 0.36 | 0.36 × bean kg/m² |
| Pumpkin (intercrop) | 9 | min(9 × 2.0, 0.81) = 0.81 | 0.81 × pumpkin kg/m² |

Nine pumpkins on 0.81 m² is the default "one plant per cell" of classic beds; the footprint cap keeps the yield sane, and the inspector's count field (PR 2) sets the real number. A per-intercrop yield share is Q1.

## 7. Conflicts, warnings, rotation

- **Deliberate overlaps:** the same-key time-overlap issues (`occupied`, `overlap`, `tight`, `occupancy.ts` l.522–546) are skipped for every pair in which at least one planting is an intercrop. `BedIssueCache` keeps a set of intercrop ids for this.
- **New issue `intercropSameCrop`** (warning): an intercrop shares keys and time with a planting of the same crop in either layer (two bean layers would double the yield).
- **New issue `intercropAntagonist`** (warning): it shares keys and time with an antagonist in either layer, checked both ways (`antagonists` in `plants.json`; beans and onion, for example). Companion pairs get no message, so three sisters stay quiet.
- **Neighbour analysis:** the classic 8-neighbourhood (`placementValidation.ts`) stays main-only. The free-bed editor's per-planting analysis (3b) takes growing intercrops as sources too, but skips pairs that share keys (the two checks above cover those).
- **Rotation:** every layer counts as predecessor and is checked itself (`bedRotation`, `rotationIssues` via `BedIssueCache.rows`). Beans as an intercrop after beans as a main crop warn like any legume after a legume.
- **`sameSeasonFamily` and intercrops (PR 4b):** the rule is about succession within a season (brassica after brassica). A pair in which at least one planting is an intercrop and which stands at the same time (shares a day) is no succession, so it gets no `sameSeasonFamily`; `intercropSameCrop` speaks for a same-crop pair. A same-family crop that follows after the other was cleared still gets it, in either layer.
- **Which planting warns:** both plantings of a pair get `intercropSameCrop` / `intercropAntagonist`, like `overlap`, so the main crop's cell shows it before intercrops can be selected (4c).

## 8. UI

### 8.1 Classic and square beds (`BedGrid`, `CellInspector`)

- **Drawing:** all four corners are taken (§0), so the intercrop chip sits **centred on the bottom edge** (`-bottom-1 left-1/2 -translate-x-1/2`): the first growing intercrop's icon in a 16 px white pill, `+n` for more (11 px text) only from 56 px cells, between the plan badge and the notes badge without covering either; from 44 to 56 px the chip shows the icon only, and cells under 44 px show a 6 px dot. The count is always in the inspector and the accessible name. Planned intercrops fade the badge like planned main crops. The badge follows the planner's month view (intercrops in range, through `plantingsAt` over the intercrop layer).
- **Selection:** a tap selects the cell's main crop as today. The inspector gets a section **"Intercrops here"**: one 44 px row per intercrop on that cell (icon, name, status, date), each selecting it. A selected intercrop opens the same inspector with an "Intercrop" label and "Back to main crop"; its cells get an inset sky ring (`ring-inset`), distinct from the main selection ring, the dashed plan outline and the conflict shadow. Colour is never the only cue (badge shape and icon carry it).
- **Adding:** "Add intercrop" in the inspector of a main planting opens the plant palette in intercrop mode (title "Intercrop on corn"), then the existing date dialog: sow now (growing) or a planned date. Keys: all keys of the selected main planting, or "Only this cell". Disabled with the reason when a key already holds 3 growing intercrops.
- **Editing keys:** "Remove from this cell" (split off, then remove) and "Delete"; painting intercrop keys is a follow-up.
- **`BedCropList`:** intercrops under their own subheading.
- **Phone / tablet / desktop:** no new layout. Phone: inspector and palette in the existing bottom sheet; tablet and desktop: side pane.

### 8.2 Free beds (`FreeBedCanvas`)

- **Source:** the canvas groups come from `freePlantings(bed.cells)` (`FreeBedCanvas.tsx` l.81 on `main`, l.158 on the editor branch `feat/free-beds-editor`), i.e. main only. Intercrops get `freeIntercrops(bed)`: one `FreePlanting` per growing intercrop built from the planting itself (`mergeRects(usable keys)`, plant, variety, count), with a `layer: "intercrop"` flag on `FreePlanting`.
- **Drawing (4d, read-only part works on `main`):** each intercrop as its merged rectangles (`mergeRects`) with a 2 px dashed outline in the crop colour, no fill, icon at the top-right inside, drawn after the main layer. Hit areas: the outline (12 px) and the icon (44 px); a tap inside the area selects the main planting below, the inspector's "Intercrops here" selects the intercrop. `BedCropList` is the reliable way to select a small one.
- **Hooks into the 3b editor (not merged yet):**
  - Two collision points, both skipped for intercrops: the canvas's `takenFor` (editor branch l.193), which feeds `moveReach`/`resizeReach`/`rotateRect` (l.232–297), returns only paths for an intercrop; and the store's `setPlantingKeys` (editor branch `gardenSlice.ts` l.178, growing-overlap refusal l.835) resolves the layer with `findPlanting` and, for intercrops, keeps bounds, paths, the 1,024-key cap, the 3-layer cap and the budget but not the overlap refusal. Main plantings ignore intercrops in `takenFor` too.
  - `splitIntoRects` works within the planting's layer.
  - Roving tab order: main plantings, then intercrops; arrow keys, Shift + arrows and `R` act on the selected intercrop as on any planting.
  - The live region names the layer ("Beans, intercrop, 120 × 60 cm, 12 plants").
  - "Add intercrop" places over the main planting's rectangle; "Plants" and "Plants per station" work unchanged.
  - The per-planting neighbour analysis takes intercrops as described in §7.
- **As built (PR 4d):** the 3b editor is on `main` now (`FreeBedCanvas.tsx`, `gardenSlice.ts` `setPlantingKeys`/`splitPlantingIntoRects`, `freeBeds.ts` `splitIntoRects`); `FreeBedPicture` (overview card, print, Heute) draws the outlines too, and print lists intercrop crops on a legend line of their own. Details that the points above leave open:
  - What is drawn: Now, the growing intercrops (`freeIntercrops`), plus a selected plan (faded); a month view, every intercrop of that month (the same set as `intercropMarks`). A print of a month draws that month's intercrops.
  - While a main planting is selected for editing, the outlines of the intercrops on it take no press, so its edge handles stay usable where the outlines lie on its edges (they do after "Add intercrop"); its handles are drawn in a last layer above every intercrop (as are a selected intercrop's, above another intercrop on the same ground), and an intercrop icon there takes only its own box, not the 44 px around it; the icons and "Intercrops here" still select them. Arrow keys between plantings with the same centre (an intercrop over its whole main planting) follow the list order: right and down to the next, left and up to the previous.
  - Intercrops whose largest rectangles share the top-right corner (two added on the same ground, as in a three-sisters bed) put their icons side by side (`intercropIconLayout`, canvas and picture): one size for all of them (the smallest of theirs), the first in the layer's order on the corner, each further one an icon to the left, then on the next line, inside the smallest of their rectangles; when they do not fit, the size shrinks to the minimum, and icons that still do not fit are not drawn (outline, crop list and "Intercrops here" still select them). Their hit areas end halfway between neighbouring icons, so none covers another icon, and keep 22 px outwards (a shared icon's hit area is therefore narrower than 44 px; the outline and the lists remain full-size targets); an icon too small to draw on such a corner takes no press there; a conflict mark sits as a small badge on its own icon. A dragged intercrop's icon stays at its own corner. "Intercrops here" orders intercrops that start on the same day by the order they were added (`IntercropMark.order`), not by id.
  - A selected intercrop drags by its whole area; a tap inside it without a drag goes to the ground below (the main planting there, or that cell), as any tap inside an unselected intercrop does. Escape goes back to the main crop first.
  - "Intercrops here" in a free bed lists the intercrops on any key of the inspected main planting, not only on the tapped 10 cm key; "Add intercrop" always covers the whole planting (no "Only this cell"), its toast names the size; "Remove from this cell" is not offered. The intercrop inspector shows the planting's size and the free-bed fields (position, size, plants, plants per station, rotate, split).
  - A move onto keys that already hold three other growing intercrops is refused with its own message (`intercropFull`).
  - Sharing: `ir` rectangles `[x, y, w, h, plantId, plants?]`, read at most `min(500, 3 × cells, linkBedCells)`; a rectangle that would put a fourth intercrop or the same crop twice on a key is dropped whole.

### 8.3 Keyboard and screen readers

- A cell's accessible name appends the intercrops: "Corn, with beans and pumpkin as intercrops" (list formatted with `Intl.ListFormat` in the locale).
- Every new control is a button or field in tab order; no new grid shortcuts. Adding announces "Beans added as intercrop on 9 cells" in the planner's polite live region.

## 9. i18n and glossary

New keys in de, en, es, fr, sv; `{{count}}` keys with `_one`/`_other` and `_many` in es and fr (`i18n.test.ts` l.114):

- `planner.intercrop.label`, `.add`, `.addTitle` ("Intercrop on {{plant}}"), `.onlyThisCell`, `.backToMain`, `.removeFromCell`, `.listTitle` ("Intercrops here"), `.cropListTitle`, `.layerFull` ("At most 3 intercrops on one cell"), `.added_*` ("{{plant}} added as intercrop on {{count}} cells"), `.a11yCell` ("{{plant}}, with {{list}} as intercrops"), `.a11yFree_*`
- `validation.intercropSameCrop`, `validation.intercropAntagonist` ("{{plant}} and {{other}} inhibit each other on the same ground"; plant names stand alone)

PR 4c renames the two off-glossary de strings to the companion term: `featurePlan` (l.260) "…mit Hinweisen zu Pflanzpartnern", the guild hint (l.2617) "Bewährte Pflanzgemeinschaften – …". Glossary rows (to be checked by native speakers):

| Concept (en) | de | es | fr | sv | Not used |
|---|---|---|---|---|---|
| intercrop (a planting sharing ground with the main crop) | Mischkultur | cultivo intercalado | culture intercalaire | medgröda | de *Mitkultur*, *Zwischenfrucht* (catch crop), *Untersaat*; es *cultivo asociado*; fr *culture associée* (collides with *associations*); sv *samodling* (companions, l.34), *mellangröda* (catch crop) |
| main crop | Hauptkultur | cultivo principal | culture principale | huvudgröda | – |

## 10. Limits and sanitising

| Limit | Value | Why |
|---|---|---|
| `intercropsPerBed` | 500 | three sisters in every bed for decades; sanitising and merges drop the oldest history first (`capPlantings`), while `addIntercrop` refuses at 500 so a user action never deletes history |
| growing intercrops per key | 3 | three sisters plus one; bounds rendering and the issue index. Action time only (`addIntercrop`, `setPlantingKeys`); a merge may exceed it and nothing is deleted, the badge then shows `+n` |
| keys | as main plantings | growing/planned inside the bed, history `historyKeys`; free beds 1,024 per planting |
| sharing link rows `ic` | ≤ 3 × `w` × `h` and ≤ `linkBedCells` | untrusted input |

Sanitising (bed step of `normalizeGardens`, after the main plantings): not an array → field deleted; each element through `sanitizePlanting` with the bed's size; cap; stray `grownAs` removed; empty → deleted. Ids colliding with the main layer are renamed by the second pass of `dedupeIds`; main ids are renamed only by the first pass, exactly as today.

## 11. Storage budget and performance

- **Size:** intercrops have no projection, so they cost about 120 B plus 8.6 B per key (parent §4.2). Free beds: `freeProjectionBytes` becomes `freeBedBytes(bed)` = projection plus `JSON` bytes of the growing and planned intercrops, memoised per array; history is not counted, like main history. Caps unchanged (256 KB per bed, 1 MB for all).
- **`sizeBudget.test.ts`:** the parent's free-bed user plus one full-bed intercrop per year in two of six beds for ten years (about 125 KB more) stays under 1.9 MB.
- **Work:** `allPlantings` is memoised per bed; intercrop forecasts are O(keys) each (no density pass, no overlap share); the issue index grows by at most 3 × the growing keys. `BedGrid` builds a key → intercrops map once per render (`useMemo`). Merges add one `mergePlantings` per bed.

## 12. Sharing links

The template stays `v: 1`. Per bed an optional `ic: [x, y, plantId, density?][]` for the growing intercrops of classic and square beds, built and grouped on import like `cells` rows (one intercrop per crop and density); free beds get `ir` rectangles in 4d, next to 3b's `r`. Older importers ignore both and create the main layer only. Rows outside the bed or above the limits are dropped before any key is generated.

## 13. Test plan

- **Model (`layers.test.ts`):** `allPlantings`, `findPlanting`, `withIntercrops` (no claim resolution, `fitToBed`, empty → deleted, cap, stray `grownAs`).
- **Projection untouched:** a bed with overlapping intercrops has the same `cells` and `cellsSig` as without them.
- **Older builds:** a fixture with today's `main` logic: raw load, `normalizeGardens`, auto-fill, resize, `duplicateBed`, undo and a merge of a bed with intercrops keep every intercrop; the duplicate's ids are repaired by the load-time `dedupeIds`; no plan task id appears twice.
- **§5.2:** A adds, older B merges and pushes without `caps`, A adopts → intercrop kept; with `caps` from a new C that deleted it → deleted. Merge both directions and relay A→B→A give identical gardens. `caps` as a string, object or `["x"]` counts as an older writer.
- **Adopt union, then push (`useBackendSync` test):** after an adopt that restored an intercrop, `applySnapshot` returns `restored: true`, `lastPushedRef` is `""` and the next push sends a body with the intercrop and `caps`; an adopt that restored nothing leaves the push skipped as today.
- **Adopt union limits:** a union of 400 local and 400 remote intercrops on one bed is capped at 500 (oldest history first); union keys outside the bed are fitted; ids are deduped.
- **Dedupe determinism:** a state with duplicate main ids gives the same main ids with and without intercrops present (pass one unchanged from today); an intercrop with a main id is renamed, never the main planting; the result is the same on repeated runs and at load and normalise.
- **Grid rule:** layout switch stamps cleared intercrops; size lock refuses a bed with only intercrops; size race converts intercrops like main plantings.
- **Bed dialog:** on a bed with only intercrops, a new effective cell size offers *Create a new bed with this grid* (no plain save), and a shrink that cuts a planned intercrop shows the existing warning.
- **Lifecycle:** promote, clear (full and partial), skip, postpone, turn into plan, end season and undo on intercrops; promote never asks about occupants and never touches the main layer.
- **Tasks:** an intercrop gets sowing, harvest and clear tasks like a planting; dismissals survive a merge.
- **Yield:** the worked example of §6; main-layer forecasts identical with and without intercrops; `metricsConsistency`, `forecastArea`, `sufficiency` unchanged for beds without intercrops.
- **Issues:** no `occupied`/`overlap` between layers; `intercropSameCrop`, `intercropAntagonist`; rotation sees a legume intercrop of last season.
- **Sanitising:** hostile `intercrops` (object, huge arrays, keys outside, prototype keys, ids equal to main ids).
- **Budget:** an intercrop that pushes a free bed past 256 KB is refused; clear and promote warn.
- **Components:** inspector section and add flow, badge and `+n`, accessible names, `FreeBedCanvas` outlines and selection.
- **E2E:** classic bed, corn, add beans and pumpkin as intercrops, reload, forecast and dashboard plant counts; phone viewport.
- **i18n:** keys in five locales, `_many` in es/fr, glossary rows.

## 14. Implementation plan (small PRs)

1. **PR 4a, model and safety (no UI, so no data yet):** type, `layers.ts`, sanitising, `dedupeIds` over both layers plus the load-time check, `mergeGarden`/`mergeBedGrid`, `caps` and the adopt union, store actions with layer dispatch, `addIntercrop`, `setBedPlantings` extension, `cloneBed`, size lock, free-bed budget, garden file. It must land and ship before any UI, so that every build that can show intercrops also protects them.
2. **PR 4b, readers:** forecasts and `intercropAreaM2`, plant-number labels, harvest-ready, tasks, rotation, issues, analytics, timelines.
3. **PR 4c, classic and square UI:** badge, inspector section, add flow, a11y, `BedCropList`, sharing `ic`, i18n, glossary.
4. **PR 4d, free beds:** outlines in `FreeBedCanvas` (can start on `main`) and in the still `FreeBedPicture` (overview card, print, Heute; main layer only until then), the 3b hooks of §8.2 once 3b is merged, sharing `ir`.

4b and 4c can run in parallel after 4a; 4d needs 4a and 3b.

## 15. Open questions

1. **(jc-23) Yield share:** full credit per intercrop with the footprint cap (§6), per your Q6 answer. Should an optional per-intercrop share follow later, if three-sisters forecasts turn out too high?
2. **(both) Three-sisters guild:** keep the 3 × 3 side-by-side pattern, or add a "same ground" variant (corn as main, beans and pumpkin as intercrops on the same block)?
3. **(jc-23) Layers per key:** is 3 growing intercrops per key enough for your beds?
4. **(both) "Make main crop":** when the corn is cleared, should a standing intercrop be movable to the main layer (so older builds see it), or is that not worth the merge rule it needs?
5. **(native speakers) Terms:** de *Mischkultur* (and the two renamed companion strings), sv *medgröda*, fr *culture intercalaire* (§9).
6. **(owner) Property map:** draw an intercrop badge on bed contents, or keep the map main-only?
