# Design: property map (issue #125 item 1, roadmap Phase 6)

Status: proposal · Base: the seasonal-planning stack through #137 (`feat/season-analytics`, HEAD `51fcfa3`, persist v7, export v2) plus the units/currency PR #129 · Assumes merged first: Phase 2 (#129) and Phase 3 PR 1–2 (#130, #131: `normalizeGardens`, `mergeGarden`, `guardUndo`/`syncEpoch`) · Target file: `docs/design/property-map.md`

## 0. Where things stand (what I read)

- **Bed geometry** (`src/types/garden.ts`): `Bed.width`/`height` count **cells**. The real size is `width × gridCellSizeCm`, and `gridCellSizeCm` is **one global setting** (`settingsSlice`, default 30, synced and exported in `settings`). It is not a per-garden or per-bed value.
- **`Bed.x` / `Bed.y` are not positions.** No reader uses them except as an order:
  - `GardenPlanner.tsx` l.562 `addBed(..., { x: 0, y: beds.length })`;
  - `gardenSlice.duplicateBed` l.375 `y: g.beds.length`;
  - `sharing.ts` l.67 `x: 0`;
  - `GardenMap.packBeds` says so in its comment ("`bed.x/y` is only their order").
  - Exception: `dashboard/starterGarden.ts` writes cell coordinates that look real for its **three** beds: raised bed `(0,0)` 4×6, vegetable bed `(5,0)` 6×4, herb pot `(0,7)` 2×2, each one cell apart. Bed order in every view is the **array order**.
- **Dashboard map** (`components/dashboard/GardenMap.tsx`, 268 lines):
  - `packBeds()` places beds in shelf rows with one cell size `u` (6–30 px) for all of them.
  - It draws icons from 18 px per cell and family-colour dots below that. Pins are harvest/task/frost (`useFrostRisk`, `taskGroup`).
  - Each bed is a `<Link to="/planner?bed=<id>">` with a full aria-label. DESIGN_SYSTEM §"Garden map" documents it.
- **Photos** (`lib/photoStore.ts`):
  - IndexedDB `gardener-photos/photos` holds blobs. Records keep refs `photo:<Date.now36>-<counter36>`, but the **IndexedDB key is the ref without the `photo:` prefix** (`photoId()` strips it), so keys look like `lzx3k-1`.
  - Those ids are **only unique per device**: two devices can produce the same ref for different blobs.
  - Writes use `put` (overwrite). There is no `navigator.storage.persist()` call anywhere.
  - Journal photos are **neither in the JSON backup nor in sync** (`dataExport.ts` exports only the ref strings; `nativeStorage.ts` says photos are not mirrored).
  - `resizeImage(file, maxW, maxH, quality)` is a private function in `GardenJournal.tsx` l.36.
- **Persistence** (`store/index.ts`):
  - `STORE_VERSION = 7` (8 on the task-generation branch).
  - `PERSISTED_KEYS` is the whitelist.
  - `migratePersistedState` runs `normalizeGardens` for `version < 7`.
  - `normalizeGardens` (`lib/plantings.ts` l.735) spreads unknown garden fields through (`shapeGardens` keeps `...g`).
- **Sync** (`hooks/useBackendSync.ts`, `lib/plantings.ts` `mergeGarden` l.875, `mergeGardenStates` l.925):
  - The client pushes whole snapshots. In the both-changed case `mergeGarden` keeps the **local garden fields wholesale** (`{ ...local, beds }`), so any new garden-level field would be local-wins unless the merge handles it.
  - Backend: `express.json({ limit: "5mb" })`, `SyncPayloadSchema` is `.loose()`, gardens are stored twice (snapshot + `gardens` table), auth is `createAuth(GARDENER_TOKEN)` on `/api/*`.
  - One `express-rate-limit` limiter (100 requests/min per IP) covers **all** of `/api/` (`backend/src/index.ts`).
  - There is **no media/blob route**.
- **Shell and mobile chrome** (`components/layout/`):
  - `AppShell` is `h-dvh overflow-clip`; `<main>` is the scroll container with `p-4 pb-safe-nav sm:pb-6 md:p-6 lg:px-8 overflow-y-auto`.
  - `BottomNav` is fixed at the bottom on phones (`sm:hidden`). `QuickAdd` is a fixed 56 px FAB at `right-4 bottom-safe-nav`, hidden on `HIDDEN_ON = ["/planner", "/settings", "/companions", "/import"]`; on a page listed in `QUICK_ACTIONS` it opens that page's own add dialog through `useOpenAddOnNavigate`.
  - Android back (`lib/native.ts`): closes the first `dialog[open]`, else `history.back()`, else exits at `#/`. Anything that is not a `<dialog>` and not a history entry (a mode, a selection, a non-dialog sheet) is skipped by back.
- **Settings slice:** there is **no** `dismissedHints` (or similar) key; `PERSISTED_KEYS` lists every persisted setting explicitly.
- **Test setup:** `fake-indexeddb` is **not** a dependency; jsdom has no `createImageBitmap` and no canvas encoder.
- **Undo** (`hooks/useUndo.ts`):
  - A per-component stack holds max 20 entries. `guardUndo` captures `syncEpoch`; `useGuardUndo` adds the stale toast `planner.undoStale`.
  - Insert-only restores (`restoreBed`, `restoreGarden`) stay unguarded. `GardenPlanner` binds Ctrl/Cmd+Z at l.230.
- **DnD** (`GardenPlanner.tsx` l.468):
  - Sensors: `MouseSensor {distance: 4}`, `TouchSensor {delay: 180, tolerance: 8}`, `KeyboardSensor`.
  - `BedGrid` sets `touchAction: "pan-x pan-y pinch-zoom"`.
  - Installed: `@dnd-kit/core` 6.3, `sortable`, `utilities`. There is no gesture or pan-zoom library.
- **Sun** (`lib/sunlight.ts`):
  - `getSunPosition(date, lat, lon)` returns `altitude`/`azimuth` in radians, with `azimuth` measured **from south**, and `azimuthDeg` **from north, clockwise** (SunCalc v2).
  - Also present: `getDaylightInfo`, `getMonthlyDaylight`. Nothing geometric yet.
- **Units** (`lib/units.ts`, `lib/format.ts`, `ui/UnitInput.tsx`):
  - Storage is metric. `MetricUnit` includes `"cm"` and `"m"`, with `toDisplay`/`fromDisplay`.
  - Formatters: `formatLength(cm)` (cm/m ↔ in/ft), `formatDimensions(wCm, hCm)`, `formatArea(m²)`.
  - `UnitInput` stores metric unrounded.
- **Reusable UI:**
  - `planner/PlannerDialogs.tsx` `BedDialog` + `bedToDraft`/`draftToBed` (the bed create/edit dialog);
  - `ui/Menu`, `ui/SegmentedControl`, `ui/IconButton`, `ui/Modal`, `ui/EmptyState`, `ui/DatePicker`, `ui/charts/scale` `useElementWidth`, `ui/plot` `PLOT_BACKDROP`;
  - the planner's mobile bottom sheet pattern (`[data-planner-sheet]`);
  - `cyrb53` (private in `lib/plantings.ts` l.50).

## 1. Goals and non-goals

### Goals
1. A **site layer per garden**: a scaled plan in real units, with beds at their true size and position plus the other things on the property (pots, fruit trees, shrubs, greenhouse, buildings, paths, water sources, irrigation lines, fences, free labels).
2. An optional **aerial image** under the plan. It lives in IndexedDB, is scaled from two reference points with a known distance, and can be offset and rotated.
3. **Direct manipulation** with mouse, touch (pinch zoom, long-press drag) and keyboard, plus an equivalent **list view** for precise and accessible editing.
4. **One bed, two views:** a bed created on the map exists in the planner and vice versa. A tap on a bed leads to the planner.
5. A **first sun step**: the sun path and shadow direction for a chosen date, plus shadow footprints of objects with a height. The data model carries heights and `northDeg` so shading beds becomes possible later.
6. Becomes the **dashboard overview** for gardens that have a map. `packBeds` stays as the fallback.
7. Works in the static Pages build, in Docker with sync, and in the Capacitor app. Stays within the localStorage budget.

### Non-goals (Phase 6)
- Fetching satellite tiles or geo-referencing by lat/lon. No network calls, no licensing questions, and the static build stays offline.
- Showing the planner's time view (`?at=`) on the map: the map shows current crops (`bed.cells`).
- Real-time multi-user editing and CRDTs. Merge stays per object, last write wins (§15).
- Computing sun hours per cell or feeding shade into `placementValidation`. That is a follow-up (§9.3); Phase 6 only stores what it needs.
- Rotating the planner grid. Rotation is a map property only.
- Per-garden or per-bed cell sizes. `gridCellSizeCm` stays global (§19 Q6).
- Syncing **journal** photos. The backup `media` section (§14) is built so they can join later.

## 2. Decisions at a glance

| Question | Decision |
|---|---|
| Where the layer lives | `Garden.site?: SiteLayer`, inside `gardens`. No new `PERSISTED_KEYS`, and it travels with export, sync, duplicate and delete. |
| Bed positions | Move into the site layer as `kind: "bed"` objects that **reference** `bedId`. Their size is **derived** (`width × gridCellSizeCm`), never stored. `Bed.x/y` stay as legacy ordinals, are written as today and are read only once by the `initSite` heuristic. |
| Persist version | **No bump.** `site` is optional and absence means "no map". The untrusted paths (import, sync, templates, restore) sanitise it inside `normalizeGardens`. |
| Storage units | Centimetres, rounded to 0.1 cm. Degrees clockwise, rounded to 0.1°. Shown through `useFormat` / `UnitInput`. |
| Object origin | `x, y` = the object's local origin. That is the top-left corner (before rotation) for rectangles and beds, and the centre for circles and points. Line points are relative to it. Rotation is about the origin. The UI rotates about the visual centre by adjusting `x, y`. |
| Rendering | **SVG**, `viewBox` in cm. During a gesture, pan and zoom are a CSS `transform` (with `will-change: transform`) on an HTML wrapper around the `<svg>`; the matrix is committed to the root `<g>` once at gesture end. No canvas, no new dependency. |
| Drag | dnd-kit `useDraggable` for moving (same sensors as the planner), with dnd-kit's `attributes` overridden for the roving tab stop. Plain pointer capture for rotate and resize handles and for vertex editing. A second finger cancels a pending drag and pinches. |
| Aerial image | Validated by magic bytes and header dimensions **before** decoding, always re-encoded (EXIF and GPS stripped), ≤ 3072 px long edge, JPEG 0.82, plus a 768 px thumbnail under the derived key `ref + "-t"`. Stored in the existing photo IndexedDB under a **source-addressed** ref `photo:site-<h>` with `h = hash(sourceHash, PROCESSING_VERSION)`. **First write wins**: an existing key is never overwritten. |
| Image in backups | Yes. An additive `data.media[]` section (base64) holds site images and thumbnails. `EXPORT_VERSION` stays 2; `exportAllData`/`importAllData` become `async`. |
| Image in sync | Not in the snapshot (5 MB limit). `/api/media/:id` routes come in a Docker-only follow-up PR. Until then another device shows a "pick the same file" placeholder; re-picking the same file derives the **same ref**, so the store does not change. |
| Merge | Per object, newer `updatedAt` wins; a tie goes to the side with the smaller stable content hash (deterministic, not "local"). **Tombstones** for deleted objects and a **site tombstone** (`Garden.siteRemovedAt`) for "Delete map". Undo re-stamps with `now`. Bed objects get deterministic ids `so-bed-<bedId>`. |
| Limits | Enforced **at action time**: 500 objects, 5,000 points, 256 KB per site, 1 MB for all sites. Only writes that grow a measure past its cap are refused; neutral and shrinking writes always pass. `sanitizeSite` only applies much higher hostile-input caps, so a merge never silently deletes data. |
| Heights | No implicit defaults. `heightAboveGroundCm` absent = no shadow; per-kind values are only input placeholders. |
| Dashboard | `GardenMap` renders a read-only `SiteRenderer` (from the thumbnail) when the garden has a map with at least one placed bed, otherwise `packBeds` as today. |

## 3. Data model

### 3.1 Types (new `src/types/site.ts`, re-exported from `types/garden.ts`)

```ts
export type SiteObjectKind =
  | "bed" | "pot" | "tree" | "shrub" | "greenhouse" | "building"
  | "path" | "water" | "irrigation" | "fence" | "label";

/** Site coordinates: centimetres, origin top-left of the plan, x right, y down (SVG). */
export type SitePoint = [x: number, y: number];

interface SiteObjectBase {
  /** Unique within the garden's site. Beds: "so-bed-<bedId>" (deterministic, §15); others "so-<uuid>". */
  id: string;
  kind: SiteObjectKind;
  /** Local origin in cm (0.1 cm). Rect kinds and beds: top-left corner before rotation. Circle/point kinds: centre. Line kinds: origin of `points`. */
  x: number;
  y: number;
  /** Clockwise degrees about (x, y), normalised to [0, 360), 0.1° precision. */
  rotationDeg: number;
  /** Stacking order; render sorts by (z, id). Defaults per kind in DEFAULT_Z. */
  z: number;
  /** User name, ≤ 100 chars (beds use bed.name instead and never store one). */
  name?: string;
  notes?: string;            // ≤ 2,000 chars
  locked?: boolean;          // not draggable; edits only via the inspector
  /** ISO timestamp of the last real change; merge tie-breaker (§15). */
  updatedAt: string;
}

export interface SiteBedObject extends SiteObjectBase {
  kind: "bed";
  bedId: string;             // footprint = bed.width/height × gridCellSizeCm, derived
}

export interface SiteRectObject extends SiteObjectBase {
  kind: "greenhouse" | "building";
  widthCm: number;
  heightCm: number;          // depth on the plan
  /** Height above ground, for shadows (§9). Optional; absent = no shadow (no implicit default). */
  heightAboveGroundCm?: number;
}

export interface SiteRoundObject extends SiteObjectBase {
  kind: "pot" | "tree" | "shrub";
  diameterCm: number;        // pot rim / crown diameter
  heightAboveGroundCm?: number;
  /** Optional catalog/custom plant (e.g. apple). The kind stays "tree" ("Baum"/"Tree"),
   *  not "fruit tree": an oak or a walnut is a tree too. Label: "Baum · Apfel" when set. */
  plantId?: string;
}

export interface SiteLineObject extends SiteObjectBase {
  kind: "path" | "irrigation" | "fence";
  /** ≥ 2 points relative to (x, y), ≤ 500 points. */
  points: SitePoint[];
  /** Path width, hose/fence drawing width. Defaults: path 60, irrigation 2, fence 5. */
  widthCm: number;
  closed?: boolean;          // fence around the property
  heightAboveGroundCm?: number; // fences, for shadows
}

export interface SiteMarkerObject extends SiteObjectBase {
  kind: "water";
  waterKind?: "tap" | "rain_barrel" | "pond" | "well";
  capacityL?: number;        // rain barrel; stored metric (l), shown via formatVolume
}

export interface SiteLabelObject extends SiteObjectBase {
  kind: "label";
  text: string;              // ≤ 200 chars, user content
  fontSizeCm?: number;       // world-scaled text; default 50
}

export type SiteObject =
  | SiteBedObject | SiteRectObject | SiteRoundObject
  | SiteLineObject | SiteMarkerObject | SiteLabelObject;

export interface SiteImage {
  /** "photo:site-<h>", h = hash(sourceHash + "|p" + PROCESSING_VERSION) (§5.1). Derived from the
   *  ORIGINAL file, not the re-encoded blob, so the same file gives the same ref on every device
   *  even though JPEG encoders differ. IndexedDB key = ref without "photo:". Never overwritten.
   *  The 768 px thumbnail is not a field: its ref is always thumbRefOf(ref) = ref + "-t". */
  ref: string;
  /** sampleHash(original file) (§3.3): lets another device re-pick the same file (§5.6). */
  sourceHash: string;
  /** Image pipeline version the ref was derived with (1 in Phase 6). */
  processing: number;
  mime: "image/jpeg" | "image/png" | "image/webp";
  bytes: number;
  widthPx: number;
  heightPx: number;
  /** Scale from calibration; null until calibrated (image then shown at 1 cm/px, flagged). */
  cmPerPx: number | null;
  calibration?: { a: SitePoint; b: SitePoint; distanceCm: number }; // a, b in image px
  /** Placement of the image's top-left corner in site cm, clockwise rotation about it. */
  x: number;
  y: number;
  rotationDeg: number;
  opacity: number;           // 0.2–1, default 0.85
  hidden?: boolean;
  locked?: boolean;          // default true after calibration
}

export interface SiteLayer {
  version: 1;
  objects: SiteObject[];
  /** Tombstones of deleted objects: id → ISO deletion time. ≤ 256, oldest dropped (§15). */
  removed?: Record<string, string>;
  /** Clockwise angle from "map up" to true north; 0 = north up (default; most aerial images). */
  northDeg: number;
  /** Grid snap step in cm. Presets: 10/50/100 (metric), 15.24/30.48/91.44 (imperial). */
  snapStepCm: number;
  snap: boolean;
  /** Optional property outline extents for "fit"; else derived (siteBounds). */
  boundsCm?: { width: number; height: number };
  image?: SiteImage | null;
  /** LWW stamp of northDeg, snapStepCm, snap, boundsCm. */
  updatedAt: string;
  /** LWW stamp of `image` (set, replaced, re-placed, or cleared to null). */
  imageUpdatedAt?: string;
}

// types/garden.ts
export interface Garden {
  // ...unchanged...
  /** Property map (docs/design/property-map.md). Absent = this garden has no map. */
  site?: SiteLayer;
  /** Site tombstone: ISO time of the last "Delete map". Kept after a later "Create map"
   *  so a stale remote site cannot resurrect (§15.2). Merged as max(local, remote). */
  siteRemovedAt?: string;
}

export interface Bed {
  // ...unchanged...
  /** Legacy ordinal written by older code (planner order), NOT a position.
   *  The map reads garden.site; initSite() reads x/y once as cell coordinates when they do not overlap (§3.3). */
  x: number;
  y: number;
}
```

`DEFAULT_Z` (bottom to top): image (not an object) < `path` 100 < `irrigation` 150 < `bed` 200 < `greenhouse`/`building` 250 (translucent fill, so beds inside stay visible) < `pot` 300 < `tree`/`shrub` 400 (translucent crowns) < `fence` 450 < `water` 500 < `label` 900. "Bring to front" sets `z = max + 1`, "Send to back" sets `z = min − 1`. Gaps are harmless; ties sort by `id`, so the order is deterministic after merges.

**Heights, decided: no implicit defaults.** An object without `heightAboveGroundCm` casts no shadow, and nothing writes a height the user did not enter. `HEIGHT_PLACEHOLDER_CM` (building 600, greenhouse 250, tree 400, shrub 150, fence 150, pot 40) is used **only** as the placeholder text of the inspector's optional height field ("e.g. 4 m"). Reason: a guessed 6 m shadow drawn as fact is worse than no shadow, and the §9.3 follow-up must only compute shade from real data. The sun layer shows "3 objects without height cast no shadow" with a link to the list view.

### 3.2 Why beds move into the site layer, with a derived size

- `Bed.x/y` hold ordinals (0, 1, 2 …), not coordinates, so there is nothing to migrate. Reusing them as positions would break older builds' ordering assumptions and give no rotation.
- A derived size keeps **one source of truth**. A resize in the planner (`BedDialog`), and even a change of `gridCellSizeCm`, shows up on the map without a sync step. Because the origin is the bed's top-left corner (cell `0-0`), new columns and rows grow right and down in the bed's frame, which is how the planner grid grows.
- A separate object with a `bedId` keeps the site's merge independent of `mergeGarden`'s "local bed fields win".

### 3.3 Pure functions (new `src/lib/site.ts`)

```ts
export interface SiteCtx { beds: Map<string, Bed>; gridCellSizeCm: number }

export function bedFootprintCm(bed: Bed, gridCellSizeCm: number): { widthCm: number; heightCm: number }
export function objectShape(o: SiteObject, ctx: SiteCtx): Shape | null  // local-frame geometry; null for orphan bed refs
export function objectPolygon(o: SiteObject, ctx: SiteCtx): SitePoint[]  // world polygon (circles: 16-gon, lines: buffered)
export function objectBounds(o: SiteObject, ctx: SiteCtx): Rect           // rotated AABB in world cm
export function siteBounds(site: SiteLayer, ctx: SiteCtx): Rect           // objects ∪ image ∪ boundsCm, min 10 × 10 m
export function centreOf(o: SiteObject, ctx: SiteCtx): SitePoint
export function rotateAboutCentre(o: SiteObject, deg: number, ctx: SiteCtx): Pick<SiteObject, "x" | "y" | "rotationDeg"> // deg = the new absolute angle
export function resizeRect(o: SiteRectObject, handle: Corner, worldPt: SitePoint, opts: { keepRatio: boolean }): SiteRectObject
export function snapValue(v: number, stepCm: number): number              // round(v / step) × step, then 0.1 cm
export function snapToEdges(moving: Rect, others: Rect[], tolCm: number): { dx: number; dy: number; guides: Guide[] }
export function snapAngle(deg: number, step = 15): number
export function nearestInDirection(fromId: string, dir: "up" | "down" | "left" | "right", site: SiteLayer, ctx: SiteCtx): string | null
export function autoLayoutBeds(beds: Bed[], gridCellSizeCm: number, origin: SitePoint, now: string): SiteBedObject[] // now: the placements' updatedAt
export function initialSite(garden: Garden, gridCellSizeCm: number, now: string, opts?: { snapStepCm?: number }): SiteLayer // 50 cm default; initSite passes 30.48 for imperial
export function cloneSite(site: SiteLayer, bedIdMap: Map<string, string>, now: string): SiteLayer
export function sanitizeSite(input: unknown, garden: Garden, now: number): SiteLayer | undefined // now: ms, for the future-stamp clamp
export interface SiteSide { site?: SiteLayer; siteRemovedAt?: string }
export function mergeSite(local: SiteSide, remote: SiteSide, liveBedIds: Set<string>, now: number): SiteSide // untrusted sides: sanitised before and after
export function mergeSanitizedSites(local: SiteSide, remote: SiteSide, liveBedIds: Set<string>, now: number): SiteSide // mergeGarden: sides already sanitised, result not re-sanitised (the final normalise caps it)
export function clampCoord(v: unknown): number                          // world coordinate, ±2 km at 0.1 cm (actions, duplicateBed)
export function isSafeKey(id: string): boolean                          // false for Object.prototype members (ids, tombstone keys)
export function objectContentHash(o: SiteObject): string                  // cyrb53 of canonical JSON (sorted keys); merge tie-break
export function siteByteSize(site: SiteLayer): number                    // UTF-8 bytes of JSON.stringify(site)
export type SiteLimitCause = "objects" | "points" | "bytes" | "total" | null;
/** Action-time caps (§3.4). `cause` = the first cap the site is at or over, in this order; null = room left. */
export function siteLimits(site: SiteLayer, allGardens: Garden[]): {
  objects: number; points: number; bytes: number; totalBytes: number; cause: SiteLimitCause;
}
/** Would a write from `before` to `after` be refused? (grows a measure AND the result is over that cap) */
export function exceedsLimits(before: SiteLayer | undefined, after: SiteLayer, allGardens: Garden[]): SiteLimitCause
export function siteImageRefs(gardens: Garden[]): Set<string>            // every live ref plus thumbRefOf(ref)
export function calibrate(a: SitePoint, b: SitePoint, distanceCm: number): number | null // cmPerPx or null when |ab| < 20 px
export function siteObjectLabel(o: SiteObject, ctx: SiteCtx, fmt: Formatter, t: TFunction): string // lands in PR 2 with its i18n keys and its aria-label tests
```

`initialSite` decides where beds start out:
1. **Ordinal pattern** (`x === 0 && y === index` for every bed, in array order: what `GardenPlanner`, `duplicateBed` and `sharing.ts` write) → step 3. This check is explicit, because one-cell-high beds in the ordinal pattern would not overlap and would otherwise be taken as coordinates.
2. Otherwise, if every bed's `x, y` read as **cell coordinates** gives rectangles that are pairwise separated by **at least one cell** (the starter garden: `(0,0)` 4×6, `(5,0)` 6×4, `(0,7)` 2×2, each one cell apart), they are used, times `gridCellSizeCm`. Touching or overlapping rectangles fall through to step 3, so beds are never placed edge to edge without an aisle.
3. `autoLayoutBeds` shelf-packs them in planner order: 50 cm aisles, rows ≤ 12 m wide. This is `packBeds`'s idea in centimetres.

The result is deterministic.

Hashes move from `plantings.ts` into a new `src/lib/hash.ts`:
- `cyrb53(str, seed)` (unchanged) and `hashBytes(bytes: Uint8Array): string` (cyrb53 over bytes with two seeds, 106 bits, 21 base36 chars);
- `sampleHash(file: Blob, dims: { w: number; h: number }): Promise<string>` = `hashBytes(size ‖ w ‖ h ‖ first 1 MiB ‖ last 1 MiB)`, with `w × h` from the header (§5.1 `sniffImage`). It reads at most 2 MiB, so a 40 MB file costs a few ms on the main thread and no worker is needed. It is the `sourceHash`. Mixing in the header dimensions makes an accidental match between two different images of the same byte size and the same first/last MiB still less likely (the middle of the file is not hashed), at no extra read cost.
- **cyrb53 is not collision-resistant**, and a crafted file can be made to collide. That is acceptable because no security decision rests on it: the guard is the **never-overwrite rule** (`putPhotoWithId` uses IndexedDB `add`, the server `INSERT … ON CONFLICT DO NOTHING`), so a colliding or forged ref can never replace an existing blob; at worst it is ignored. `crypto.subtle` SHA-256 is **not** used, even when `isSecureContext`: two hash functions would give the same file two refs depending on how the app was opened (HTTPS vs Docker over LAN HTTP), which breaks the cross-device ref.

### 3.4 Store actions (new `src/store/siteSlice.ts`, actions only, operating on `gardens`)

```ts
export interface SiteSlice {
  initSite: (gardenId: string) => boolean;                    // initialSite(); no-op if site exists; keeps siteRemovedAt; false when refused (total cap)
  /** Removes `site` and sets `siteRemovedAt = now` (site tombstone, §15.2). Returns the site for undo. */
  deleteSite: (gardenId: string) => SiteLayer | undefined;
  /** Undo of deleteSite: puts the site back with site.updatedAt, imageUpdatedAt and every object's
   *  updatedAt re-stamped to now (so it beats the tombstone everywhere), and drops its own tombstones. */
  restoreSite: (gardenId: string, site: SiteLayer) => void;
  /** Returns null (no write) when exceedsLimits() refuses it; the UI disables Add before that (siteLimits().cause). */
  addSiteObject: (gardenId: string, obj: NewSiteObject) => string | null;
  /** false when refused: only patches that add content (name, notes, label text, points, plant, height, water fields) are checked against the caps. */
  updateSiteObject: (gardenId: string, id: string, patch: SiteObjectPatch) => boolean;
  /** One write for a whole gesture (drag end, keyboard drop, multi-move). */
  moveSiteObjects: (gardenId: string, moves: Array<{ id: string; x: number; y: number; rotationDeg?: number }>) => void;
  removeSiteObjects: (gardenId: string, ids: string[]) => SiteObject[]; // writes tombstones
  /** Undo: puts objects back by id (replacing) with updatedAt = now, deletes their tombstones from
   *  `removed`, and removes `dropIds` (objects the undone action created) WITH tombstones, so neither
   *  side of a later both-changed merge reverts the undo (§15.2). */
  restoreSiteObjects: (gardenId: string, objects: SiteObject[], dropIds?: string[]) => void;
  placeBed: (gardenId: string, bedId: string, at: SitePoint) => boolean; // id so-bed-<bedId>; moves an existing placement
  updateSiteSettings: (gardenId: string, patch: Partial<Pick<SiteLayer, "northDeg" | "snapStepCm" | "snap" | "boundsCm">>) => void;
  setSiteImage: (gardenId: string, image: SiteImage | null) => boolean; // false for an invalid record; not checked against the caps (~400 B)
  /** UI pre-check for duplicateGarden: false when the cloned site would push the total over 1 MB. True for a newer-version map: it is never copied, so no limit applies (the toast says the copy has no map). */
  canCloneSite: (gardenId: string) => boolean;
  updateSiteImage: (gardenId: string, patch: Partial<Omit<SiteImage, "ref" | "sourceHash">>) => boolean;
}
```

- Every action stamps `updatedAt` (object, site or `imageUpdatedAt`) and `garden.updatedAt`, and rounds coordinates (0.1 cm, 0.1°). Undo actions are no exception: **undo is a new change stamped `now`**, never a restore of old timestamps, because an old timestamp loses every merge against the state it undoes once that state was pushed.
- Actions return the state unchanged when nothing changed, the same pattern as `updateBedIn`.
- **Limits at action time, one rule:** a write is refused **only if it grows the measure and the result is over the cap**. Measures: objects (500), points (5,000), serialized bytes per site (256 KB), serialized bytes of all sites (1 MB). Concretely:
  - writes that keep or shrink every measure (move, rotate, lock, delete, shortening notes, removing a vertex, undo of an add) **always pass**, even on a site that is over a cap (e.g. after a merge, §13), so the user can always tidy up;
  - growing writes (`addSiteObject`, `placeBed`, line drawing, vertex insert, longer notes/name/label text, `initSite`, `cloneSite`) are checked with `exceedsLimits(before, after, gardens)` on the would-be result; on refusal the state is unchanged and the action returns `null`/`false`;
  - undo (`restoreSite*`) always writes: the restored state was within limits before, and undo must not fail.
  - The UI reads `siteLimits(site, gardens).cause`: *Add* and *Insert point* are disabled with a visible hint that **names the cap that applies** (texts per cause in §7.1: objects, points, bytes, or `total` when the per-site measures are fine but all maps together are at 1 MB).
  - **Text fields** (name, notes, label) are not measured per keystroke: the input keeps its own draft, and `siteByteSize` runs **debounced (300 ms) and on blur/save**; the field's `maxLength` (100 / 2,000 / 200) is the per-keystroke guard. When the debounced check finds that the longer text would cross a cap, the field shows the hint inline and *Save* is disabled; the store write happens only on save. `siteByteSize` itself is O(site JSON) (≈ 1 ms for 256 KB), so the debounce is about not doing it 10× per second on phones.
- **Unknown fields** are dropped by the actions' object builders and capped by `sanitizeSite` (§13).

Integration with `gardenSlice`:
- `addBed` returns the new bed id, or `null` when the garden does not exist (nothing is written) (`=> string | null`; today's callers ignore the value or pass a garden they just created).
- `deleteBed` removes the `so-bed-<bedId>` object in the same `set`. No tombstone is needed: the bed itself is gone.
- `restoreBed(gardenId, bed, index, placement?)` re-inserts the placement **insert-only**, only when no object for that bed exists. It therefore stays unguarded like today (`useUndo.ts` doc).
- `GardenPlanner` l.488–492 captures the placement before deleting.
- `duplicateBed` places the copy beside the original (`x + footprint.width + 50`, same `y` and rotation) when the original is placed.
- `duplicateGarden(id, opts?: { withSite?: boolean }) => { id: string; siteCopied: boolean }` (default `withSite: true`) uses `cloneSite` with the old→new bed id map. The return type changes from `string`; the two callers are updated in PR 1: `GardenPlanner.tsx` l.707 (garden `Menu`) and `src/test/store.test.ts` l.318. `siteCopied` is false when the garden had no map, when `withSite: false`, or when the action's own re-check of the total cap fails (it then drops the site, never a partial copy).
  - **Flow in `GardenPlanner`'s garden menu** (*Duplicate garden*): if the garden has a map and `canCloneSite(id)` is false, it first asks with the existing `confirm` from `useToast` (DESIGN_SYSTEM rule 7, no custom `Modal`): `await confirm(t("site.duplicateWithoutMap"), { confirmLabel: t("site.duplicateWithoutMapAction"), danger: false })`, message "All maps together would exceed their size limit, so the map cannot be copied. Duplicate the garden without its map?", button "Duplicate without map". Cancel → nothing happens. Then `duplicateGarden(id, { withSite })`, `closeBed()`, and the toast: `planner.gardenDuplicated` when `siteCopied` or the garden had no map, else `site.gardenDuplicatedWithoutMap` ("Garden duplicated without its map", `info`). The image refs are shared, which is safe because blobs are immutable (never overwritten) and GC counts references across all gardens. The copy does not inherit `siteRemovedAt`.
- `replaceGarden` and `restoreGarden` carry `site` along. They spread the garden already.

## 4. Coordinate system and units

- **World:** centimetres, origin at the plan's top-left, `x` right, `y` down, so SVG user units equal cm. Values are clamped to ±200,000 cm (a 2 km square), which is enough for a 10 ha smallholding with margin.
- **North:** `site.northDeg` is the clockwise angle from screen-up to true north. The "Set north" tool drags a compass needle or takes a number (0–359°). New maps start at 0 with the hint "Most aerial images are north-up".
- **Precision:** positions and sizes are stored at 0.1 cm and angles at 0.1°. `snapStepCm` is the exception: 0.01 cm, because the imperial presets (15.24, 30.48, 91.44) have two decimals.
  - Snapping computes `round(v / step) × step` from the origin, so imperial steps (15.24 cm) never drift: 100 steps give exactly 1524.0 cm.
  - Integer-ish values keep the JSON short (§16).
- **Display (Phase 2):**
  - Positions, sizes and distances use `formatLength(cm)` and `formatDimensions(wCm, hCm)`. The readout switches from cm to m at 1 m, and from in to ft at 3 ft.
  - Areas (inspector "≈ 12 m²") use `formatArea`, and rain-barrel capacity uses `formatVolume`.
  - Inputs are `UnitInput unit="m"` for positions, sizes and the calibration distance, and `unit="cm"` for pot diameter, path width and label size. `UnitInput` returns unrounded metric, and the slice rounds to 0.1 cm.
- **Scale bar:** bottom-left, it picks a "nice" length (1, 2 or 5 × 10ⁿ) of the user's unit (m or ft) that spans 60–140 px, and is labelled with `formatLength`.
- **Snap presets** (`SegmentedControl`, 3 options per system):
  - metric 10 cm / 50 cm / 1 m;
  - imperial 6 in / 1 ft / 3 ft (stored as 15.24 / 30.48 / 91.44).
  - A new map defaults to 50 cm or 1 ft by `unitSystem`.

## 5. Aerial image

### 5.1 Import flow
1. "Add aerial image" opens `<input type="file" accept="image/jpeg,image/png,image/webp">`. The journal already relies on a file input, and it works in the Capacitor WebView: gallery or camera. HEIC is deliberately **not** in `accept`: the iOS picker then transcodes gallery photos to JPEG itself, which is the most reliable path on iPhones. `accept` is only a hint (desktop file dialogs, "All files", drag and drop), so step 2 decides.
2. **Validate before decoding** (new `src/lib/image.ts` `sniffImage(file)`, reads the first 64 KB only):
   - size ≤ 40 MB, else a toast;
   - **magic bytes** decide the type, never `file.type` or the extension: JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`, WebP `RIFF????WEBP`, and HEIC/HEIF (`????ftyp` with brand `heic`/`heix`/`mif1`/`msf1`) is recognised **only to give a precise message**. Anything else, **SVG included** (script-capable, and it has no pixel size), is rejected with "This file type is not supported. Use JPEG, PNG or WebP";
   - **dimensions from the header**: JPEG = first SOF0–SOF15 marker (skipping APPn/DQT/DHT segments by their lengths; SOF4/8/12 are not SOFs), PNG = IHDR, WebP = `VP8 ` / `VP8L` / `VP8X` chunk. Reject over **60 MP** (or a side over 20,000 px) **without decoding**. A header that cannot be parsed is rejected, not decoded "to see";
   - **HEIC, decided: rejected outright** with "HEIC images are not supported here. On iPhone, choose the photo from the gallery (it is converted automatically); on a computer, export it as JPEG." Reasons: only Safari decodes HEIC, its dimensions need a box-tree walk (`ispe`) to check before decoding, and on iOS, the only place HEIC is common, the picker already delivers JPEG because `accept` excludes HEIC. Supporting it would add a parser and fixtures for a path almost nobody reaches.
3. **Always re-encode; the original is never stored.** Downscale to ≤ **3072 px** on the long edge and encode JPEG at quality 0.82. PNG input stays PNG only when it has transparency and the result is under 3 MB (also re-encoded through canvas).
   - Re-encoding through a bitmap drops **all metadata: EXIF, GPS coordinates, camera serials, XMP**. An aerial screenshot or drone photo with the property's GPS position therefore never reaches the backup or the server. The import help text says so ("Location data in the file is removed").
   - Typical result: 0.8–1.8 MB.
   - At 3072 px, a 300 m wide property gets about 10 cm/px; the 2 km cap gets about 65 cm/px. Both are fine for a plan.
   - **Thumbnail:** the same bitmap is also encoded at ≤ **768 px** long edge, JPEG 0.8 (≈ 60–150 KB), stored under `thumbRefOf(ref)` = `ref + "-t"` for the dashboard (§11) and the list view. It is **derived, not a field**: no metadata to sync or sanitise, no way for the two refs to disagree. `useSiteImage(ref, { thumb: true })` resolves `ref + "-t"` and falls back to `ref` when the thumbnail is missing (old data, a backup without it), then generates the thumbnail once in the background.
4. The shared helper moves out of `GardenJournal.tsx` into new `src/lib/image.ts`:
   - `resizeImage(file, maxW, maxH, quality, opts?: { keepPng?: boolean })` uses `createImageBitmap(file, { imageOrientation: "from-image" })` (EXIF rotation) with `resizeWidth`/`resizeHeight` where supported, and falls back to a two-step canvas downscale (Safari).
   - **Choosing the path (feature detection, once per session, cached):** `supportsResizeOnDecode()` decodes an **embedded 2 × 2 PNG** (a ~70-byte base64 constant turned into a `Blob`, the same kind of input the real path gets) with `createImageBitmap(blob, { resizeWidth: 1, resizeHeight: 1 })` and checks that the result is `1 × 1`. Browsers that ignore the option return `2 × 2`; browsers without the options bag throw — both mean the canvas path. A `Blob` is used rather than `ImageData` because some engines honour the resize options for one source type and not the other. Checking `"resizeWidth" in ImageBitmapOptions` is not possible (it is a dictionary, not an interface), and UA sniffing is avoided.
   - **Belt and braces:** on the resize path, if a real decode returns a bitmap **larger than requested** (either side over `resizeWidth`/`resizeHeight` + 1), the bitmap is `close()`d immediately, the session cache flips to "canvas path", and the file goes through the canvas fallback (with its 16 MP header check); it is never drawn at the unexpected size.
   - **Canvas fallback cap:** when `resizeWidth` is unsupported, the full-size bitmap must fit a canvas. iOS limits canvas area to about **16.7 MP**, so on the fallback path the cap is 16 MP (not 60), checked from the header before decoding, with the message "This image is too large for this device (max 16 MP)".
   - The journal switches to it unchanged (it gains the magic-byte check, not the pipeline change).
5. **Ref and storage:**
   - `sourceHash = sampleHash(original, headerDims)` (§3.3); `ref = "photo:site-" + hash(sourceHash + "|p" + PROCESSING_VERSION)` (cyrb53 with two seeds, 21 chars); thumbnail key `ref + "-t"` (derived); `processing = PROCESSING_VERSION` (1).
   - The ref depends on the **original file**, not on the re-encoded bytes. Encoders differ between browsers and WebViews, so hashing the output would give one file different refs on different devices, and each re-pick would sync a new ref and orphan the old one. `PROCESSING_VERSION` is bumped only when the pipeline changes in a way that should yield a new blob (size cap, format).
   - Stored with `putPhotoWithId(ref, blob)`: a new `photoStore.ts` export that strips `photo:` (the IndexedDB key is `site-<h>`) and uses **`add`, not `put`**. An existing key is **never overwritten** (first write wins); a `ConstraintError` counts as success. The same rule holds on backup import and on the server's `PUT` (§14, §15.3).
   - It reuses the existing DB and store: no IndexedDB version bump, and `resolvePhotoSrc`/`getPhoto` work as they are.
6. **Durability:** after the first successful site-image write, the web build calls `navigator.storage.persist()` once (no prompt in Chromium for installed PWAs; Firefox may ask; the result is ignored). On **native** (`isNativeApp()`), site images and thumbnails are additionally mirrored to `Filesystem` (`Directory.Data`, `site-images/<key>.jpg`, the same plugin `nativeStorage.ts` already uses), because WebView IndexedDB can be cleared by the OS; `useSiteImage` falls back to the file and re-adds it to IndexedDB. `docs/MOBILE.md` gets the matching paragraph (its "move to Filesystem if flaky" note becomes true for site images).

### 5.2 Calibration (two reference points)
- Calibration mode is a full-canvas overlay with the image only (objects hidden).
- The user taps point A and point B. Each one gets a draggable handle, and on touch a 4× loupe shows while dragging, because a fingertip covers the target.
- A `UnitInput unit="m"` asks "Distance between the points" (example 10).
- `cmPerPx = distanceCm / |AB|px`. The result is rejected when |AB| < 20 px, the distance is ≤ 0, or `cmPerPx` falls outside 0.1–500. The dialog shows the result as "1 px ≈ 9.8 cm" through `formatLength`.
- `calibration` is stored, so recalibrating starts from the old points.
- Recalibrating with objects already placed **keeps the objects in world cm** and rescales the image about its top-left. That is correct when the objects were placed by real measurements; the alignment step below fixes the offset.

### 5.3 Placement, rotation, offset
- **First image on an empty map:** `x = y = 0`, `rotationDeg = 0`, so the image defines the frame.
- **Image added to a map that has objects:** it is centred on `siteBounds`. An **"Align image"** mode then makes the image the only draggable thing:
  - drag to offset;
  - a rotation handle (15° snap, Alt or "Free" toggle for 0.1°);
  - numeric `x`, `y` and rotation fields.
  - Objects stay put and are shown at 50% opacity as the reference.
- `opacity` slider and `hidden` toggle in the layer panel. The image is `locked` by default after calibration.

### 5.4 Size limits

| | Limit |
|---|---|
| Input file | ≤ 40 MB; ≤ 60 MP and ≤ 20,000 px per side from the header; ≤ 16 MP on the canvas fallback path |
| Input types | JPEG, PNG, WebP by magic bytes; HEIC rejected with a specific message (the iOS picker delivers JPEG); SVG and everything else rejected |
| Stored blob | Always re-encoded, no metadata. ≤ 3072 px long edge, typically ≤ 2 MB; hard cap 6 MB (else re-encode at 0.7) |
| Thumbnail | ≤ 768 px long edge, JPEG 0.8, ≈ 60–150 KB |
| Images per garden | 1 (replacing deletes nothing at once; §5.5 GC) |
| localStorage cost | ~400 B of metadata in `site.image` |

### 5.5 Lifecycle and garbage collection
- Replacing or removing an image only changes `site.image` (an undo toast puts the old metadata back). The blob is **not** deleted right away, because undo toasts and the other device may still need it.
- `gcSiteImages()` (new, in `lib/photoStore.ts`) runs once per app start after hydration, idle-scheduled. It iterates the IndexedDB **keys** (which carry no `photo:` prefix, §0), considers only keys matching `^site-[0-9a-z]{8,32}(-t)?$`, and deletes those whose `"photo:" + key` is not in `siteImageRefs(state.gardens)`, which returns every live `ref` **and** `ref + "-t"` for each, so a thumbnail lives exactly as long as its image. On native it deletes the matching `site-images/` files too.
  - Journal keys (`<time36>-<counter36>`, no `site-` prefix) never match the pattern and are never touched.
  - Undo toasts do not survive a reload, so start-up GC is safe.
- `deleteGarden` therefore needs no blob handling.

### 5.6 Image missing on this device
- `useSiteImage(site.image)` resolves the ref to an object URL (same pattern as `useResolvedPhoto`) and reports `"loading" | "ready" | "missing"`.
- When the image is missing:
  - The image's rectangle shows as a hatched placeholder at its calibrated size, so objects still line up with the frame.
  - A banner says "The aerial image is not on this device", with the actions *Choose image* and *Remove image*.
  - *Choose image*: if `sampleHash(file, headerDims) === sourceHash`, the file is processed and stored **under the existing `ref` and `ref + "-t"`** (with `add`, so nothing is overwritten) and the **store is not touched**: no new ref, no `imageUpdatedAt` stamp, nothing to sync, nothing orphaned, and calibration and placement stay as they are, without asking. Only `useSiteImage` re-resolves. Otherwise (a different file) a confirm offers to keep the placement or recalibrate; that is a real image change with a new ref and stamp.
  - **iOS transcoding fallback:** the iOS photo picker hands the web view a **transcoded JPEG** of a HEIC original (or a differently compressed copy), so the "same" photo picked on an iPhone and on a desktop has different bytes and no `sourceHash` match. The confirm therefore compares the **aspect ratio** of the new file with `widthPx/heightPx` of the stored image: within 1%, *Keep placement* is the preselected primary action with the text "This looks like the same image in a different format. Keep the calibration?", and the calibration is rescaled by `k = newWidth / oldWidth`: `cmPerPx' = cmPerPx / k`, and the stored calibration points `calibration.a` / `.b` (image px) are multiplied by `k`, so recalibrating later starts from the same physical points; `distanceCm` is unchanged. The new file gets its own ref (a real change, synced); the old blob is GC'd once unreferenced.
  - With the backend media follow-up (§15.3), the image is fetched automatically before this banner appears.

## 6. Rendering

### 6.1 SVG, decided
- **SVG** gives DOM focus, ARIA per object, Tailwind classes and dark mode through `currentColor`/`fill-*`, hit testing, and dnd-kit compatibility (it measures with `getBoundingClientRect`, which works on SVG elements).
- Canvas would need hand-written hit testing, focus management, a parallel accessibility tree and theme plumbing.
- About 200 objects plus 20 beds × 60 crop icons stays well inside what SVG handles, if we keep crop icons cheap (below) and keep React out of the pan/zoom path.

### 6.2 Structure (`src/components/site/`)
- `SiteMapPage.tsx`: route `/map`, toolbar, layer panel, inspector, Map | List switch.
- `SiteCanvas.tsx`: the editor `<svg>` with `useSiteViewport`, the dnd-kit context, selection and handles.
- `SiteRenderer.tsx`: pure and memoised. It draws the image, objects and beds and is shared by the editor and the dashboard overview (`interactive={false}`).
- `SiteObjectShape.tsx`: one memo component per object kind, keyed on object identity, footprint and an LOD bucket.
- `SiteBedContents.tsx`: crops in their cells, memoised per bed on `bed.cells`, `bed.paths` and the LOD bucket.
- `SiteHandles.tsx`: rotation, resize and vertex handles, sized in screen px.
- `SunOverlay.tsx`, `SiteLegend.tsx`, `ScaleBar.tsx`, `CompassRose.tsx`, `UnplacedBedsTray.tsx`, `SiteObjectList.tsx`, `SiteInspector.tsx`, `CalibrateImage.tsx`.
- `useSiteViewport.ts`, `useSiteDrag.ts`, `useSiteImage.ts`, `useSiteKeyboard.ts`.

### 6.3 Pan and zoom (`useSiteViewport(svgRef, contentBounds)`)
- **State:** `view = { s: px per cm, tx, ty }`. World→screen is `matrix(s,0,0,s,tx,ty)` on one root `<g>`.
- **During a gesture** nothing inside the SVG changes between commits (below). The `<svg>` sits in an HTML wrapper `<div class="origin-top-left">`, and each `requestAnimationFrame` writes only the **delta** since the last commit to that div's CSS `transform` (`translate(...) scale(...)`). That is a compositor-only change: the browser moves the already-rasterised layer, with no SVG re-layout or re-paint, which matters on Android where re-transforming a `<g>` with 1,200 `<use>` nodes re-paints them every frame.
- **Overscan:** the `<svg>` is rendered **1.5× the viewport** in each dimension and offset by −25% (`left/top: -25%` inside an `overflow-hidden` canvas box), with the world matrix shifted to match. A pan of up to a quarter viewport in any direction, or a pinch-out to 0.67×, therefore shows already-painted content instead of blank edges.
- **Cost, corrected:** the overscan's raster cost is **permanent**, not gesture-only: the browser paints 2.25× the viewport area on every SVG repaint (LOD change, selection, store updates), whether or not a gesture runs. Accepted, because the content is cheap (no filters, `<use>` icons, LOD) and repaints are rare outside gestures; the §6.4 target is measured with overscan on. `will-change: transform` only controls **layer promotion**: set while a gesture runs so the wrapper is composited as its own layer (GPU memory for a 2.25× layer), removed afterwards.
- **Commits (adaptive):** the combined matrix is committed to the root `<g>`'s `transform` and the wrapper's delta reset to identity in the same frame
  - at gesture end (pointer up; 120 ms debounce for wheel), followed by the React `view` update and one re-render of LOD-dependent parts (labels, handle sizes, icon versus dot);
  - **during a gesture only when needed**: when the accumulated translation reaches **half the overscan margin** (12.5% of the viewport width or height, so painted content never runs out) or the accumulated scale leaves **0.8–1.25×** (beyond that a zoom-in looks blurry and a zoom-out approaches the overscan edge), and **at most once per 250 ms**. A slow pan or a small pinch then commits **never** until gesture end; a fast fling commits about 4× per second. Mid-gesture commits are attribute writes only, no React render.
- **Gestures:**
  - wheel with `ctrlKey` (trackpad pinch, Ctrl+wheel) zooms about the cursor; a plain wheel pans;
  - one pointer on the background pans;
  - the pan/pinch handler listens for `pointerdown` on the **`<svg>` root** (capture phase, passive), so it also sees pointers that start **on an object**: a quick one-finger swipe on an object pans (dnd-kit's 180 ms touch delay has not activated), and a pinch whose fingers land on objects still zooms;
  - **it does not take the pointer away from dnd-kit:** on `pointerdown` it only records the pointer; it never calls `preventDefault()` there (that would suppress the compatibility `mousedown` that dnd-kit's `MouseSensor` listens for) and never captures at once. `setPointerCapture` is called only
    - for a pointer that started on the **background** (no object under it), or
    - for a **touch** pointer once it has moved past the pan threshold (8 px, the `TouchSensor` tolerance, so the pending drag is already cancelled by dnd-kit itself), or for the second touch pointer of a pinch;
    - a **mouse** pointer that started on an object is never captured by the viewport: it belongs to `MouseSensor` (drag after 4 px). Mouse panning starts on the background, or with the middle button / Space+drag anywhere;
  - two pointers pinch-zoom about their midpoint and pan with it;
  - **second finger during the drag activation delay:** when a second pointer goes down while dnd-kit's `TouchSensor` is still pending (the 180 ms long-press), the pending drag is cancelled (decided: a `PinchAwareTouchSensor extends TouchSensor`). It touches **no private member except one call**:
    - its constructor wraps the `props` it receives before calling `super`: `onStart`, `onEnd` and `onCancel` (the public `SensorProps` callbacks dnd-kit passes) are replaced by functions that first call `removeSecondTouchListener()` and then the original;
    - after `super(...)` it adds one `touchstart` listener on `document` (`{ capture: true, passive: true }`); when `event.touches.length > 1` it calls the inherited `handleCancel()` (dnd-kit 6.3 types it `private`, so this is the **single `// @ts-expect-error`**), which in turn runs the wrapped `onCancel` and removes the listener;
    - `detach` is **not** overridden; on activation (wrapped `onStart`), end and cancel the listener is gone, so a second finger after activation is ignored as intended;
    - a guard test fails if a dnd-kit upgrade renames `handleCancel` on `TouchSensor.prototype`. It is used in place of `TouchSensor` in `useSensors` and the gesture becomes a pinch. A second finger **after** a drag activated is ignored by the viewport (the drag wins; the pan is suspended as in §7.2);
  - double-tap or double-click zooms in ×2;
  - `+` / `−` / `0` (fit) keys work when the canvas has focus;
  - visible `IconButton`s Zoom in / Zoom out / Fit, each with an `aria-label`, so nobody depends on pinch.
- **Zoom range:** from "fit `siteBounds` + 10%" ÷ 4 up to 4 px/cm (a 30 cm cell = 120 px).
- **Touch:** the editor SVG sets `touch-action: none`, so the browser does not scroll or zoom the page underneath. The dashboard overview is **not** interactive (no gestures, normal scrolling); its only targets are listed in §11 (bed links to the planner, header link to the map).
- **Capacitor:** pointer events cover Android and iOS WebViews. No native plugin is needed.
- **Android back, decided: modes and selection live in the URL.** `lib/native.ts` closes only an open `<dialog>` and otherwise calls `history.back()`; a mode or a non-dialog sheet would be skipped and back would leave the page. So the map page keeps its transient UI state in search params, read back as the source of truth:
  - `?mode=draw&kind=path`, `?mode=calibrate`, `?mode=align`, `?mode=north`;
  - `?sel=<objectId>` (selection; the mobile inspector sheet is open exactly when `sel` is set);
  - `?view=list`.
  - **When an entry is pushed and when it is replaced** (so back undoes one *step*, never one click):

    | Transition | History |
    |---|---|
    | no selection → selection (tap, Enter, list *Show on map*) | **push** (`state.siteStep = "sel"`) |
    | selection A → selection B (tap another object, arrow-key focus move, `Home`/`End`) | **replace** |
    | a drag or keyboard pick-up that selects the dragged object | **replace** (a drag is not a navigation step; without a prior selection, back after a drag therefore leaves `/map` instead of only deselecting; Esc or a background tap deselects) |
    | entering a mode (Draw, Calibrate, Align, North) | **push** (`state.siteStep = "mode"`); selection is cleared in the same entry |
    | leaving a mode or deselecting (Esc, *Done*, *Cancel*, background tap) | `navigate(-1)` when the current entry has the matching `siteStep`, else **replace** the param away |
    | Map ↔ List | **replace** |
    | `?focus=<bedId>` from the planner | consumed and **replaced** by `?sel=` |
  - Back then pops at most "sheet → mode → page", on Android, in the browser and with the mouse back button alike, and the history never accumulates one entry per tapped object. Drag previews and the viewport are **not** in the URL.
  - The inspector `Modal` on desktop/list view is a `<dialog>`, so back closes it through the existing handler.

### 6.3a Page layout on phones (escape from the shell)
- **Decided: a `fullBleed` route flag in `AppShell`.** `AppShell`'s `<main>` scrolls and pads (`p-4 pb-safe-nav sm:pb-6 md:p-6 lg:px-8 overflow-y-auto`). The router is a `HashRouter` with `<Routes>` (no data-router `handle`/`useMatches`), so the flag is a pathname list in `layout/navigation.ts`, `FULL_BLEED_ROUTES = ["/map"]`, read in `AppShell` the way `QuickAdd` reads `HIDDEN_ON`. On those routes `<main>` gets `overflow-hidden p-0 pb-safe-bottomnav sm:pb-0` instead of the padding and `overflow-y-auto`:
  - **New utility `pb-safe-bottomnav`** in `src/index.css`, next to the existing safe-area utilities: `padding-bottom: calc(3.5rem + 1px + env(safe-area-inset-bottom))` = BottomNav's `min-h-14` + its `border-t` + the gesture bar. `pb-safe-nav` is **not** reused: it is `calc(8rem + env(...))` because it also reserves 4.5rem for the floating QuickAdd button over scrolling content, which would leave a 4.5rem gap between the map toolbar and BottomNav;
  - the page box therefore ends exactly at BottomNav's top edge on phones, and at the bottom of the screen from `sm` (BottomNav is `sm:hidden`);
  - `SiteMapPage` is `flex h-full flex-col overflow-hidden`: toolbar rows plus a `flex-1 min-h-0` canvas. No viewport-unit arithmetic, no negative margins;
  - *(PR 2)* the bottom inset is read through one variable, `:root { --safe-bottom: env(safe-area-inset-bottom) }`, by `pb-safe`, `pb-safe-bottomnav`, `bottom-safe-nav` and the FAB's inline `bottom`: the pieces that must line up read one value, and the E2E test simulates a 34 px gesture bar by overriding it (`env()` cannot be set from a test);
  - `<main>` stays the focus target of the skip link and keeps `tabIndex={-1}`; its scroll-to-top on route change is a no-op on `/map`.
- **BottomNav stays** (the map is a normal page). The map's mobile toolbar is the last row of the page box, not `fixed`, so it sits **directly** above BottomNav (no gap, no overlap; E2E checks the bounding boxes); zoom buttons and the scale bar sit in the canvas's top-right / bottom-left corners.
- **QuickAdd FAB, decided: on `/map` it calls the page's add menu directly.**
  - A small `QuickAddContext` (provided by `AppShell`, new `layout/quickAddContext.ts`) holds one optional registration `{ handler: () => void; bottomOffset: number; hidden: boolean }`. `SiteMapPage` registers it with `useQuickAddRegistration({ handler: openAddMenu, bottomOffset: toolbarHeightPx, hidden: Boolean(mode || sel) })` while mounted (cleared on unmount). The page owns the toolbar, so it measures its own height (one `ResizeObserver` on its own toolbar ref) and passes the number; the shell does no DOM queries. `QuickAdd`'s click handler checks it first: when a handler is registered it is called **without navigating**, so there is no history entry, no `location.state` round trip, and the search params (`?sel=`, `?view=`) are kept. Otherwise the existing behaviour (own action or sheet) runs.
  - **No `QUICK_ACTIONS` entry.** "Add to map" is an own action only: it does not appear in the global QuickAdd sheet or in the `CommandPalette` (which also maps `QUICK_ACTIONS`), because adding a map object only makes sense on the map of the active garden, and a garden without a map would land on the empty state. So no `hintKey`/`tone` is needed and `useOpenAddOnNavigate` is not used on `/map`.
  - To avoid two add buttons on phones, the mobile toolbar has no *Add* item (desktop keeps it in the top toolbar). When a registration exists, `QuickAdd` adds `bottomOffset` to its `bottom-safe-nav` position (inline `style.bottom = calc(4.25rem + var(--safe-bottom) + ${bottomOffset}px)`) and renders nothing while `hidden` is true (a mode or the inspector sheet is open, where it would cover *Done*/*Cancel*).
  - **Pre-existing bug, fixed separately in PR 0 (§18):** `useOpenAddOnNavigate` consumes the flag with `navigate(location.pathname, { replace: true, state: null })`, which **drops `location.search`** (e.g. `/tasks?filter=…` loses its filter when opened through QuickAdd). PR 0 changes it to `navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null })`, with a test.

### 6.4 Level of detail and performance (target: 200 objects, 1,200 crop cells, 60 fps pan on a mid-range phone)
- Beds:
  - crops as **plant icons** from 18 px per cell (same threshold as `GardenMap`);
  - family-colour dots from 5 px;
  - an untextured soil rect below that.
- Plant icons are emitted once per plant as `<symbol id="pi-<plantId>">` in `<defs>` and drawn with `<use href>`, so 1,200 icons cost 1,200 light nodes, not 1,200 SVG strings.
- Strokes use `vector-effect="non-scaling-stroke"`. Labels are counter-scaled (`font-size = 12 / s`) and hidden below the size at which they would collide (label LOD bucket).
- The soil texture is one `<pattern>`, and there are no SVG filters or drop shadows, which are expensive on Android.
- **Drag preview** lives in local state (`preview: Map<id, Pose>`) and renders only the dragged objects. The store gets **one write per gesture**, because every store `set` re-serialises the whole persisted state (about 1 MB for heavy users) through `safeLocalStorage`.
- `DndContext` gets **`autoScroll={false}`**: dnd-kit's auto-scroll would scroll ancestors (`<main>`) during a drag; the map pans itself, and with the layout escape (§6.3a) there is nothing to scroll.
- `SiteObjectShape` and `SiteBedContents` are `React.memo` with explicit comparators (object identity, footprint, LOD bucket, selected/focused flags); dnd-kit's `transform` from `useDraggable` is **not** read by them (the preview is applied by a thin wrapper `<g>` that only the dragged object re-renders).
- As built (PR 2): `useDraggable` reads dnd-kit's context, which changes on every pick-up and drop, so it sits in a thin `DraggableObject` child of the memoised `SiteObjectNode`; the node hands it the shape, outline and focus ring as `children`, so on a pick-up only these 500 thin `<g>` wrappers re-render and React does not descend into the shapes (the node itself renders only for the dragged object). Labels are built per node from a `labelOf` callback memoised on the object; `labelOf` changes only with the beds, the bed status or the language, because the page's `ctx` follows `garden.beds` (not the garden, whose identity changes with every map edit), `useSiteBedStatus` keeps its map while its content is equal, and `usePlantName` is a stable callback. An edit of one object re-renders that object's node only; a selection change the old and new selection only (tests in `siteMapPage.test.tsx`, counted by the `node` render probe).
- Test (§18 PR 2): render-count assertions (a `vi.fn()` counter injected via a test-only `onRender` prop, or React Profiler `onRender`) on `SiteObjectShape` **and** `SiteBedContents`: panning and zooming mid-gesture render **0** times; the gesture-end commit renders at most once per LOD bucket change; dragging one object re-renders only that object's wrapper and **0** `SiteBedContents`; selecting re-renders only the old and new selection.

### 6.5 Look (DESIGN_SYSTEM)
- Beds reuse `GardenMap`'s `FRAME`/`SOIL` semantics: earth border, wooden frame for raised beds, water-tone glass outline for greenhouse/polytunnel/cold frame. They are drawn as SVG strokes.
- Each kind has a distinct shape **and** a Lucide icon at its centre when there is room. Colour is never the only cue (rule 2):

| Kind | Look | Icon |
|---|---|---|
| greenhouse | water-tone outline, 15% fill | `Warehouse` |
| building | gray-500 roof hatch | `House` |
| pot | earth ring | `Flower2` |
| tree | translucent `garden` crown, trunk dot | `TreeDeciduous` |
| shrub | smaller crown, scalloped edge | `Shrub` |
| path | gray-200 band | none |
| irrigation | water-tone dashed line | `Droplets` at endpoints |
| fence | gray-600 line with posts every 2 m | none |
| water | water-tone disc | `Droplet` |
| label | text in a pill | none |

- Selection: a `garden-600` outline with handles. Focus: a 2 px `garden-500` ring drawn as an extra rect, because `outline` on SVG `<g>` is inconsistent across browsers.
- Dark mode: tinted fills, no full-saturation fills on dark surfaces (the existing pin rule).

## 7. Interaction

### 7.1 Modes and toolbar
- Desktop: top toolbar. Mobile: a bottom bar with `min-h-11` targets.
- Toolbar items: **Add** (`ui/Menu` with the 11 kinds and their icons; on phones this is the QuickAdd FAB, §6.3a), **Select/Pan** (mobile toggle), **Snap** toggle plus step, **Layers** (image, sun, labels), **Undo**, **Map | List** (`SegmentedControl`).
- When `siteLimits(site, gardens).cause` is not null, *Add* (and the FAB on `/map`) is disabled with the visible hint for that cause (not a tooltip only), the same texts as §3.4: `objects` "This map is full (500 objects)", `points` "This map has reached its point limit (5,000 points)", `bytes` "This map has reached its size limit", `total` "All maps together have reached their size limit (1 MB)"; each followed by what frees space ("Delete objects or notes", for `total` "… also on other gardens' maps").
- Adding a point or round kind places it at the viewport centre, selected, so it can be dragged at once. A bed opens `BedDialog` first, then places the new bed at the centre.
- Line kinds enter **Draw mode**:
  - a tap or click adds a vertex (snapped);
  - a live segment follows the pointer;
  - *Done* (button or Enter, at least 2 points) finishes; *Cancel* (button or Esc) aborts;
  - "Close shape" for fences when the last point lands within 20 px of the first.

### 7.2 Moving (dnd-kit)
- `DndContext` inside `SiteCanvas` with the planner's sensors:
  - `MouseSensor { distance: 4 }`;
  - `TouchSensor { delay: 180, tolerance: 8 }`. A quick one-finger swipe on an object pans the map because the drag never activates (the pan handler on the svg root sees it, §6.3), and a long press drags. A second finger during the delay cancels the pending drag and pinches (§6.3). That resolves the pan/drag/pinch conflict;
  - `KeyboardSensor` with `keyboardCodes: { start: ["Space"], end: ["Space", "Enter"], cancel: ["Escape"] }` and a custom `coordinateGetter` (§8).
- Each object `<g>` uses `useDraggable({ id, disabled: locked })`. `setNodeRef` takes the SVG element, cast.
- **dnd-kit's `attributes` are overridden**, not spread as-is: `useDraggable` returns `tabIndex: 0`, `role: "button"` and `aria-roledescription: "draggable"` for every object, which would put 200 tab stops in the map and announce every object as "draggable button". Each object renders `{...attributes}` first and then overrides:
  - `tabIndex={isRovingStop ? 0 : -1}` from the roving state (§8);
  - `role="button"` (kept: the object is activatable with Enter);
  - `aria-roledescription={t("site.a11y.objectRole")}` ("Kartenobjekt" / "map object") instead of "draggable";
  - `aria-pressed` and `aria-disabled` removed (locked state is in the `aria-label`);
  - `aria-describedby` kept (dnd-kit's shared instructions node, with our i18n text).
  - `listeners` are spread unchanged.
- `onDragMove`:
  1. `world = start + delta / s`;
  2. grid snap of the object's origin (bed or rect corner, circle centre) when `snap` is on;
  3. edge snap: `snapToEdges` against the rotated AABBs of objects within the viewport, tolerance `8 px / s`, with guide lines shown.
  - Holding Alt (desktop) or the *Snap* toggle (mobile) skips snapping.
- `onDragEnd` calls one `moveSiteObjects` and one undo entry. `onDragCancel` drops the preview.
- The viewport pan is suspended while a dnd-kit drag is active (`onDragStart` sets a ref the pan handler reads).

### 7.3 Rotation and resize (pointer capture, not dnd-kit)
- **Rotation handle:** a 32 px circle (44 px hit area) 28 px above the object's top centre in its own frame.
  - Angle: `atan2` from `centreOf(o)`, snapped to 15° unless Alt or "Free" is on.
  - Uses `rotateAboutCentre`, so the object turns in place.
  - Lines and labels rotate too. Beds rotate on the map only (the planner grid stays axis-aligned).
- **Resize:**
  - rect kinds: 4 corner handles (Shift keeps the ratio);
  - round kinds: one radius handle on the right;
  - lines: vertex handles. A midpoint "+" inserts a vertex; a long press or right-click on a vertex offers *Delete point*, and the shape keeps at least 2 points;
  - minimum sizes: 10 cm (rect side, diameter), 20 cm path width.
- **Beds have no resize handles**, because their size belongs to the planner. The inspector offers **"Change size"**, which opens `BedDialog` (the planner's create/edit dialog, rule 6) and calls `updateBed`. The map follows because the size is derived.
- Handles render in screen px (`size / s`) above everything, only for the selected, unlocked object.

### 7.4 Selection
- A tap or click selects, a background tap deselects, and Esc deselects.
- The inspector shows the object: side panel on desktop, the planner's bottom-sheet pattern on mobile.
- **Multi-select is optional for PR 3.** Shift/Ctrl-click and a mobile "Select several" toggle, moving as a group. The data path supports it already (`moveSiteObjects` and `removeSiteObjects` take arrays, and undo snapshots arrays), so it can land later without model changes.

### 7.5 Inspector (`SiteInspector.tsx`, same dialog for create and edit)
- Fields:
  - kind icon and name (`Input`; beds show the bed name read-only plus an "Open in planner" primary button);
  - X and Y from the plan's top-left (`UnitInput unit="m"`);
  - size (`UnitInput`s per kind) and rotation (text field with `inputMode="decimal"`, "°" in the label);
  - kind-specific fields: plant (`PlantCombobox`, optional) for tree/shrub/pot, water kind (`ui/ChoiceTiles` with 4 tiles Tap / Rain barrel / Pond / Well, each with an icon, 4 → 2 × 2 on phones; DESIGN_SYSTEM rule 9: 4 non-scale options are tiles, not `Select` or `SegmentedControl`), capacity (`UnitInput unit="l"`, only for rain barrel), `heightAboveGroundCm` (`UnitInput unit="m"`, `optional`, empty by default with `HEIGHT_PLACEHOLDER_CM` as placeholder, hint "for shadows");
  - notes; lock toggle; *Bring to front* / *Send to back*;
  - Delete (`variant="danger-ghost"`, left in the footer).
- **Pot → bed:** "Plan crops here" turns a pot into a 1×1 `container` bed at the same centre. It creates the bed with `containerConfig.volumeLiters` estimated from the diameter, swaps the object (one undo entry), and leaves the planner to do the rest.

### 7.6 Undo
- `SiteMapPage` owns one `useUndo()` stack (max 20, every entry guarded by `guardUndo`/`syncEpoch`).
- Each committed gesture or edit pushes `{ label, undo: () => restoreSiteObjects(gid, before, createdIds) }`:
  - `before` = the affected objects as they were (deep copies of their **content**; their old `updatedAt` is discarded);
  - `createdIds` = objects the action added;
  - settings and image edits snapshot `site` scalars and `image` and undo with `updateSiteSettings` / `setSiteImage`.
- **Undo is a forward change.** `restoreSiteObjects`, `restoreSite`, `updateSiteSettings` and `setSiteImage` stamp `now` and clear the matching tombstones (§3.4). Restoring the old `updatedAt` would make the undo lose a later both-changed merge against the very state it undoes, if that state was already pushed: the other side holds the newer stamp, so the edit would come back. The `syncEpoch` guard still refuses undo across an adopt or merge, as everywhere else; the re-stamp covers the case where only a **push** happened in between, which does not bump the epoch.
- Keyboard: Ctrl/Cmd+Z on the page (as `GardenPlanner` l.230), ignored while typing in a field.
- Deleting shows a toast with Undo through `guardUndo` (rule 7: no confirm for single objects; **confirm** for "Delete map" and "Remove image").
- Removing a bed from the map ("Unplace") only removes the placement, never the bed, and its toast says so. Deleting the bed itself stays a planner action.

## 8. Accessibility

- **Tab stops in the editor:** toolbar → canvas background (`tabIndex=0`, `role="application"` with `aria-roledescription` "map editor" and an `aria-label` "Property map · Garden name · 23 objects") → the objects group (**one roving tab stop**: the selected object, else the first in reading order; every other object has `tabIndex=-1`, overriding dnd-kit's `tabIndex: 0`, §7.2) → zoom controls → Map | List. Handles are not tab stops (their actions have keys: `R`, inspector fields).
- **Canvas background keys:** arrows pan by 10% of the viewport, `+`/`−`/`0` zoom and fit.
- **Object keys (not picked up):**
  - arrow keys move **focus** to the nearest object in that direction (`nearestInDirection`);
  - **focus never scrolls the page:** every programmatic focus of an object (roving moves, `Home`/`End`, after Add/Delete, list *Show on map*) uses `element.focus({ preventScroll: true })`. Without it the browser would scroll the `overflow-hidden` canvas box (or `<main>`) to reveal the SVG element, shifting the whole map out of its frame with no way back. Instead, if the focused object's screen bounds are outside the viewport (minus a margin of 48 px, at most 4 % of the box, so a fitted plan is never panned for an object it already shows), `useSiteViewport.panTo(objectCentre)` pans the **view** so it is visible (instant under `prefers-reduced-motion`, else a 200 ms ease). Native Tab focus (the roving stop itself) goes through the same `onFocus` handler: `scrollTop`/`scrollLeft` of the canvas box are reset to 0 if the browser moved them, and the view pans instead;
  - `Home`/`End` go to the first and last object;
  - `Enter` opens it (bed → planner, other → inspector);
  - `Space` picks it up (dnd-kit KeyboardSensor);
  - `R` / `Shift+R` rotate +15° / −15° (`Alt` 1°), one undo entry per key press;
  - `Delete`/`Backspace` removes it with an undo toast;
  - `Esc` deselects.
- **Picked up:** arrows move by `snapStepCm` (Shift ×10, Alt 1 cm). `coordinateGetter` returns `current ± step × s` px, so `delta / s` equals the step exactly. `Space`/`Enter` drop (one `moveSiteObjects`), `Esc` cancels.
- **Screen reader text:**
  - dnd-kit `accessibility.screenReaderInstructions` and `announcements` are replaced with i18n strings that carry formatted lengths: "Picked up Hochbeet Süd. 4,5 m from the left, 3 m from the top." / "Moved to 5 m, 3 m." / "Dropped." / "Cancelled, back at 4,5 m, 3 m."
  - Each object's `aria-label` comes from `siteObjectLabel`, joined with " · " (bed names are free text, so no prepositions, glossary rule):
    - beds: name · "Bed" · size (`formatDimensions`) · plant count (`count` plural) · harvest/task/frost state as on `GardenMap` · rotation when ≠ 0;
    - other kinds: kind · name · size · position.
  - An `aria-live="polite"` line announces mode changes ("Draw path: tap to add points, Done to finish") and zoom level ("Zoom 50%").
- **List view (`SiteObjectList.tsx`)** is a full alternative, not a summary:
  - a `ui/List` of every object grouped by kind, each with name, size, position and its bed link;
  - row actions are always visible (rule 8): *Edit* (the same `SiteInspector` as a `Modal`, with numeric X/Y/size/rotation, so everything the map does by dragging the list does by numbers), *Show on map* (switches to Map, centres, selects and focuses the object, with no animated pan under `prefers-reduced-motion`), *Open in planner* for beds, *Delete*;
  - "Unplaced beds" is a section with *Place* (at the centre of the plan) per bed.
  - It works at 400% zoom and reflow, where the canvas does not.
- **Focus management:**
  - after Add, focus goes to the new object; after Delete, to the next object in reading order, else the canvas;
  - leaving Draw or Calibrate mode puts focus back on the toolbar button that started it;
  - modals return focus as `ui/Modal` already does.
- Lint (`jsx-a11y`) stays green. The SVG gets `<title>` only on the root; objects use `aria-label`, not `<title>`, to avoid double announcements.

## 9. Sun and shade

### 9.1 First step (PR 5): sun path and shadow direction
- **Layer toggle "Sun"**, available when `locationLat/locationLon` are set; otherwise an inline hint links to Settings › Location.
- **Controls:**
  - date: `SegmentedControl` Today / Midsummer / Midwinter, plus a `DatePicker` "Other date …". Midsummer and midwinter swap for `locationLat < 0`;
  - time: a slider from sunrise to sunset in 15-minute steps, labelled with formatted times, with the solar noon tick marked.
- **Drawing:**
  - the sun path arc around the plan's bounds (azimuth from sunrise to sunset), with hour ticks and a sun marker at the chosen time;
  - a compass rose that follows `northDeg`;
  - the shadow direction as an arrow from the plan centre, labelled "Shadow of 1 m ≈ 2,3 m" through `formatLength`;
  - **shadow footprints** only for objects with an explicitly entered `heightAboveGroundCm` (no defaults, §3.1): the convex hull of the footprint polygon and the same polygon moved by the shadow offset. Rects and circles are convex, so this is exact for buildings, greenhouses and pots; trees and shrubs count as cylinders, an accepted approximation. Fences use a buffered line. Drawn as `gray-900/15`, under the beds' crops and over the soil.
- Polar day or night: text "The sun does not set" / "The sun does not rise", and no slider.

New functions in `lib/sunlight.ts` (pure, unit-tested):

```ts
export interface SunSample { time: Date; azimuthDeg: number; altitudeDeg: number } // azimuth from north, clockwise
export function getSunPath(date: Date, lat: number, lon: number, stepMinutes = 15): SunSample[]   // sunrise..sunset
/** Unit vector in site coordinates (x right, y down) pointing TOWARDS azimuth `azDeg` given the map's north. */
export function siteDirection(azDeg: number, northDeg: number): { x: number; y: number }
// = { x: sin(θ), y: −cos(θ) } with θ = (northDeg + azDeg) in radians
/** Where the shadow of a point at `heightCm` falls; null when altitude ≤ 2° (which bounds the length at 1 / tan 2° ≈ 28.6 × height). */
export function shadowOffsetCm(heightCm: number, sun: SunSample, northDeg: number): { dx: number; dy: number } | null
// length = heightCm / tan(altitude); direction = −siteDirection(azimuthDeg, northDeg)
export function shadowPolygon(footprint: SitePoint[], offset: { dx: number; dy: number }): SitePoint[] // convex hull
```

`getSunPosition`'s `azimuthDeg` is already north-based clockwise. That convention is used throughout, and the radian `azimuth` (from south) is never used here, so the two are not mixed.

### 9.2 What the data model already stores for later
`northDeg`, `heightAboveGroundCm` on buildings, greenhouses, trees, shrubs, fences and pots, and the real footprints of beds. That is everything a shade computation needs.

### 9.3 Follow-up (after Phase 6, not scheduled)
- `bedSunHours(bed, site, ctx, date): Map<CellKey, number>` samples `getSunPath` every 30 minutes and tests cell centres with point-in-polygon against the shadow polygons. That costs about 30 samples × 60 cells × 40 obstacles, roughly 72k tests per bed per date: cache it per date and run it off the render path.
- Then `placementValidation` can warn when a `sun: "full"` crop gets fewer than 6 hours, and `BedStats` can show "≈ 5 h sun in June".

## 10. Linking map and planner

- **Map → planner:** the inspector's primary *Open in planner*, `Enter` on a focused bed, double-click/double-tap, and the list's row action all navigate to `/planner?bed=<id>`, the existing deep link that `GardenMap` uses.
- **Planner → map:** the bed header's overflow `Menu` (`BedOverviewCard` and the open bed's header) gets *Show on map* (`/map?focus=<bedId>`, centres and selects the bed) when it is placed, or *Place on map* when the garden has a map but the bed is unplaced. Nothing is shown when the garden has no map.
- **Beds created on the map:** *Add › Bed* opens `BedDialog` (from `PlannerDialogs.tsx`, `draftToBed(draft, gridCellSizeCm)`) → `addBed` (now returns the id) → `placeBed(gid, id, viewportCentre)`, then the bed is selected. It is an ordinary bed and shows up in the planner at once.
- **Beds created in the planner** (or by import, sync, templates or the starter garden) have no placement and show up in `UnplacedBedsTray`:
  - a strip above the canvas reading "2 beds not on the map" with chips;
  - tapping a chip places that bed at the viewport centre, selected;
  - *Place all* uses `autoLayoutBeds` to the right of the current bounds.
- `activeGardenId` drives the map as it drives the planner. The garden picker is the existing one.

## 11. Replacing `dashboard/GardenMap`

1. **PR 5:** `GardenMap` chooses its mode:
   - `garden.site` with at least one placed bed → `<SiteRenderer interactive={false} fit="contain" maxHeight={narrow ? 340 : 250} thumb>`. The dashboard **always asks for the 768 px thumbnail** (`ref + "-t"`; decoding the 3072 px image costs ~36 MB of bitmap memory and noticeable time on every visit to Heute); the resolver falls back to `ref` when the thumbnail is missing and generates it once in the background;
   - otherwise `packBeds`, unchanged.
2. Shared code moves out of `GardenMap.tsx` into `dashboard/mapPins.tsx`: `useBedStatus(garden, now, harvestReady, frost)` (today's `status` memo), `Pin`, `PIN_ORDER`, and the aria-label builder. Both modes use them, so pins, legend and labels stay identical.
3. In site mode:
   - pins sit above each bed's **rotated AABB** top centre in screen space and never rotate;
   - non-bed objects are `aria-hidden` decoration;
   - the image shows at 40% opacity, controlled by the new setting "Show aerial image on Heute" (§11 item 4);
   - unplaced beds are listed under the plan as small links ("Not on the map: Kräuter, Topf 2").
   - **Tap targets, per element** (the overview is not interactive except for these):

     | Element | Target | Size rule |
     |---|---|---|
     | Each placed bed | SVG `<a href="#/planner?bed=…">` with the shared aria-label → planner | the bed's rotated footprint, padded with an invisible hit rect to **≥ 44 × 44 px** in screen space; where padded rects of neighbouring beds overlap, the smaller bed is drawn on top (it would otherwise be unreachable) |
     | Pins | part of the bed's link, `aria-hidden` | no own target |
     | Plan background, non-bed objects, image | **nothing** (no link, normal page scroll); avoids a full-card link that swallows the bed links | — |
     | Card header "Open map" | `Link` to `/map` | `min-h-11` text button |
     | Unplaced bed links under the plan | `Link` to `/planner?bed=…` | `min-h-11` inline links, wrapped |
     | "Create map" (gardens without a map) | `Link` to `/map` + dismiss `IconButton` (`aria-label`) | `min-h-11` / 44 px |

     A tap on a bed opens the planner, as in `packBeds` mode today; the map opens from the header link.
4. **New persisted settings** (there is no `dismissedHints` today, §0), both in `settingsSlice`, added to `PERSISTED_KEYS` in `store/index.ts` (else `partialize` drops them silently) and to the synced `SETTINGS_KEYS` only where noted:
   - `siteHintDismissed: boolean` (default `false`): the card header's secondary "Create map" link for gardens with beds but no map is dismissible; device-local, not synced, not exported (a hint, not data);
   - `showSiteImageOnDashboard: boolean` (default `true`): "Show aerial image on Heute" in Settings › Display; synced and exported with the other display settings.
   - No persist version bump: absent keys take the slice defaults on hydration.
   Card header: "Open map" (`/map`) in site mode, "Open planner" otherwise, plus that "Create map" link.
5. `packBeds` stays as the fallback for gardens without a map. Deleting it would force every user to build a map, so this is decided, not deferred.
6. DESIGN_SYSTEM §"Garden map" is rewritten for both modes. `CLAUDE.md` gets a "Property map" key pattern and the `site/` folder in the structure.

## 12. i18n

- New namespace `site.*` in all five locales (de/en/es/fr/sv). Key groups: `site.title`, `site.empty.*`, `site.kind.<kind>`, `site.add.*`, `site.inspector.*`, `site.image.*` (import, calibrate, align, missing), `site.sun.*`, `site.a11y.*` (instructions, announcements), `site.list.*`, `site.tray.*`, `site.undo.*`, `nav.map`.
- Counts use `count` plurals ("2 beds not on the map", "23 objects"). Lengths, areas and times are passed as formatted values. No unit literals next to placeholders (`i18n.test.ts` enforces it): `"{{distance}} from the left"`, never `"{{distance}} m"`.
- Verbs follow DESIGN_SYSTEM rule 13: "Add …" for objects, beds and the image; "Save" in dialogs.
- **Glossary** (added to DESIGN_SYSTEM rule 14):

| Concept | de | en | es | fr | sv |
|---|---|---|---|---|---|
| page / nav | Karte | Map | Mapa | Carte | Karta |
| bed | Beet | Bed | Bancal | Planche | Bädd |
| pot | Topf | Pot | Maceta | Pot | Kruka |
| tree (kind; plant optional) | Baum | Tree | Árbol | Arbre | Träd |
| shrub | Strauch | Shrub | Arbusto | Arbuste | Buske |
| greenhouse | Gewächshaus | Greenhouse | Invernadero | Serre | Växthus |
| building | Gebäude | Building | Edificio | Bâtiment | Byggnad |
| path | Weg | Path | Camino | Allée | Gång |
| water source | Wasserstelle | Water source | Toma de agua | Point d'eau | Vattenkälla |
| irrigation line | Bewässerungsleitung | Irrigation line | Línea de riego | Ligne d'irrigation | Bevattningsslang |
| fence | Zaun | Fence | Valla | Clôture | Staket |
| label | Beschriftung | Label | Etiqueta | Étiquette | Etikett |
| aerial image | Luftbild | Aerial image | Imagen aérea | Image aérienne | Flygbild |
| not on the map | Nicht auf der Karte | Not on the map | Fuera del mapa | Hors de la carte | Inte på kartan |

- Bed, greenhouse and path reuse the existing planner terms (es "Bancal", fr "Planche"/"Serre"/"Allée", sv "Bädd"/"Växthus"/"Gång"). **Pre-existing drift:** the locales already mix es "Bancal" (planner, dashboard) with "Cantero" (`environment.outdoor_bed`/`raised_bed`) and fr "Planche" with "Parcelle" (`outdoor_bed`). The map uses the majority terms (Bancal, Planche) and does not fix the drift; see §19 Q11.
- The `tree` kind is "Baum"/"Tree", not "Obstbaum": a walnut, an oak or a hedge tree belong on the map too. With a `plantId` the label reads "Baum · Apfel"; the Add menu's icon stays `TreeDeciduous`.
- French uses *vous*, German and Swedish *du*, Spanish *tú*.

## 13. Persistence and migration

- **No persist version bump.** `site` is an optional field inside `gardens`, so `PERSISTED_KEYS` is unchanged and existing states have no map, which is the correct state.
- **Older builds** (before Phase 6) on the same or another device:
  - Their garden writes spread the garden (`{ ...g, beds }`), so `site` survives their edits.
  - They do not know `siteRemovedAt`; their garden spread keeps it, and their both-changed merge keeps the local value (the same known gap as `site` below).
  - Their `deleteBed` leaves an orphan bed object. It is ignored when rendering (`objectShape` returns `null`) and pruned by `sanitizeSite` on the next normalise or merge.
  - Their `duplicateGarden` JSON-clones `site` with the old bed ids. The copy's bed objects are orphans and get pruned, so the copy has a map without beds placed. Accepted for the transition.
  - **Known gap:** an older build's both-changed sync keeps its local garden fields (`{ ...local }`) and drops a remote `site`; if it then pushes and this device later adopts, the map is lost. This is documented in the release notes ("update all devices before using the map"). It is the same transition trade-off the seasonal-planning design accepted for older builds.
- **`normalizeGardens` step 6** (new, after step 5): `garden.site = sanitizeSite(garden.site, garden, now)` for every garden, where the existing signature is extended, not replaced: `normalizeGardens(gardensInput, archivesInput, opts: { keepArchiveBeds?: boolean; now?: number } = {})`, with `const now = opts.now ?? Date.now()` read **once** per call. `mergeGardenStates(local, incoming, now = Date.now())` passes its `now` to **both** of its normalize calls (the incoming one with `keepArchiveBeds: true`, l.932, and the final one, l.948) and to `mergeSite`, so one merge uses one clock value. Every garden of one call gets the same `now` (one normalise run is internally consistent), and tests pass a fixed `now`; `siteRemovedAt` is kept when it is a valid ISO date, else dropped, and **clamped to ≤ now + 1 day** (see the future-date rule below). It runs on import, sync, template import, `restoreBed`/`restoreGarden` and in `migrate`. Rules:
  - not an object, or `version` not a positive integer → `site` removed. **Higher versions** (`version > 1`) are kept verbatim and the map shows "made with a newer version, update to edit", read-only, for forward compatibility, **but only if** the value is a plain object (not an array), nested at most 64 levels deep (checked iteratively; deeper values would overflow the stack in every later recursive walk) and its `JSON.stringify` is ≤ the 1 MB hostile-input cap; otherwise it is dropped like any hostile input. A newer site is never partially sanitised (that would corrupt it for the newer build) — it is either kept whole or dropped. The one sanctioned change to verbatim v2 data: `restoreSite` (undo of *Delete map*) re-stamps its top-level `updatedAt` to `now`, so the undo beats the delete's `siteRemovedAt` like a v1 undo does;
  - objects: unknown `kind` dropped; `id` a string ≤ 128 chars that is not an `Object.prototype` member (`__proto__`, `constructor`, `toString` …, which would hit the prototype in the tombstone record), else regenerated deterministically as `so-${hash(index|kind|x|y)}`; duplicate ids keep the first; tombstone keys in `removed` that are prototype members are dropped, and the merge reads tombstones as own properties only;
  - numbers finite and clamped (±200,000 cm, sizes 10–100,000 cm except line widths 1–100,000 cm (irrigation 2, fence 5 by default), `rotationDeg` mod 360, `z` an integer within ±10⁶), rounded to 0.1 (`snapStepCm` 1–10,000 at 0.01, `opacity` at 0.01);
  - strings truncated (name 100, notes 2,000, label text 200), and dates checked as ISO with EPOCH as the fallback;
  - **future dates clamped:** every `updatedAt`, `imageUpdatedAt`, tombstone time in `removed` and `siteRemovedAt` is clamped to **≤ now + 1 day** (the day allows for skewed device clocks). Without it, a single crafted or clock-broken stamp in year 9999 would win every LWW comparison forever, and a future `siteRemovedAt` would delete every map created before that date on every device. Clamping uses the local clock, so two devices may clamp the same hostile stamp to slightly different values; that only affects already-invalid data and settles once one clamped value syncs;
  - bed objects: `bedId` must exist in this garden, else dropped; id forced to `so-bed-<bedId>`; at most one per bed (the newer `updatedAt` wins, then the smaller original id); a non-bed object whose id starts with `so-bed-` gets a regenerated id, so it cannot shadow a placement;
  - lines: 2–500 points of finite numbers;
  - **two tiers of caps, decided:**
    - *Product limits* (500 objects, 5,000 points, 256 KB serialized per site) are enforced **at action time only** (§3.4). `sanitizeSite` and `mergeSite` never apply them: a merge of two sites that are each within limits may exceed them (e.g. 300 new objects on each device), and silently dropping objects inside a merge would delete user data on both devices at the next push. The merged site is kept whole; the UI then shows "This map is full" and disables *Add* until the user deletes enough.
    - *Hostile-input caps* in `sanitizeSite` (import, sync, templates, restore) are much higher and only stop abuse: **5,000 objects, 50,000 points, 1 MB serialized per site**. Beyond them the input is treated as hostile: objects are kept in `(updatedAt desc, id)` order until the cap is reached and the rest dropped, deterministically. Legitimate data cannot reach them (a merge at most doubles the product limits).
    - **Tombstones** are capped at 256 per site, newest kept; ties on the timestamp are broken by **id ascending** (the smaller id is kept), so every device evicts the same entries. **Eviction risk, documented:** a tombstone evicted after more than 256 later deletions can no longer suppress a stale copy of that object on a device that has not synced since; the object then comes back once. Accepted: it needs > 256 deletions between two syncs of one device, and the effect is a visible, deletable object, not data loss.
  - `image`: `ref` must match `^photo:site-[0-9a-z]{8,32}$`, `sourceHash` `^[0-9a-z]{8,32}$`, `processing` a positive integer, `mime` in the enum, `cmPerPx` null or within 0.1–500, `opacity` clamped to 0.2–1; otherwise the image is set to `null`;
  - **unknown fields: dropped.** Every object and the site header are rebuilt from the known fields of their kind; unknown keys are not carried along. Forward compatibility comes from `site.version` (a newer version is kept verbatim and read-only, above), not from smuggled fields, and dropping them keeps the byte budget (§16) computable. A newer **minor** addition must therefore bump `site.version` or be optional and harmless to lose;
  - `notes` ≤ 2,000 chars and the other strings as above, so the worst case per object is bounded (§16);
  - deterministic and idempotent for a given `now`: `sanitizeSite(sanitizeSite(x, g, now), g, now) ≡ sanitizeSite(x, g, now)`; it never reads the clock itself.

## 14. Export and import

- **Gardens:** `site` is inside each garden, so `buildExportData` needs no change for it. `EXPORT_VERSION` stays **2** (additive): older builds importing a new backup ignore `site` and keep everything else.
- **Media (new optional section):**

```ts
// GardenerExport.data
media?: Array<{
  ref: string;          // "photo:site-<h>" or "photo:site-<h>-t" (thumbnail)
  mime: "image/jpeg" | "image/png" | "image/webp";
  data: string;         // base64 of the stored (re-encoded, metadata-free) blob
}>;
```

- `exportAllData` becomes `async`: it collects `siteImageRefs(state.gardens)` (images and thumbnails), reads the blobs with `getPhoto`, and base64-encodes them in chunks to avoid call-stack limits on 2 MB strings. A missing blob is skipped and counted. The download file grows by about 1.35 × the blob size, typically 1–3 MB per mapped garden with an image.
- **`exportAllData` / `importAllData` become `async` — every caller changes** (current callers, from `grep -rn "exportAllData\|importAllData" src`):
  - `components/settings/DataManagement.tsx` l.34 (export) and l.59 (import): `await`, a busy state on the buttons while blobs are read/written, the success toast after the promise;
  - `components/dashboard/BackupHint.tsx` l.58 (export): `await` before the success toast. `exportAllData` itself sets `lastBackupDate`; it moves after the blob reads, so a failed export does not mark the backup as done (and `buildExportData` stays sync for tests and sharing);
  - `components/layout/CommandPalette.tsx` l.186 (export): `void exportAllData().then(toast success, toast error)` — today the success toast fires synchronously;
  - `components/dashboard/OnboardingWizard.tsx` l.200 (import "Backup wiederherstellen"): `await importAllData(json, "overwrite")`, step change after the promise;
  - tests: `src/test/dataExportImport.test.ts` and any other test calling them (`grep` again in PR 4, the list above is the code at `51fcfa3`).
  - Errors reject the promise; every caller shows the existing error toast. No caller is left fire-and-forget without a `.catch`.
- DataManagement shows "Includes 1 aerial image (1.4 MB)". Site images are **always included**: a map without its image is a poor restore, and there is one image per garden.
- Journal photos stay excluded for now. The same section is the place to add them later, opt-in because of size (§19 Q2).
- **Import** (`importAllData`, both modes):
  - Validate each media item:
    - `ref` regex (`^photo:site-[0-9a-z]{8,32}(-t)?$`) and referenced by a garden in the same file (unreferenced items are skipped: no free blob storage through backups);
    - `mime` in the enum and equal to the sniffed type;
    - `data` ≤ **8.0 M** base64 chars (= 6 MB decoded, 6 × 4/3 × 1,000,000 ≈ 8.0 M; thumbnails ≤ 400 K chars), checked **before** decoding;
    - magic bytes JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`, WebP `RIFF????WEBP`; SVG and anything else rejected;
    - header dimensions (§5.1 `sniffImage`) ≤ 3072 px long edge (768 for `-t`), checked without decoding;
    - `createImageBitmap(blob)` succeeds.
  - There is no content-hash check: the ref is derived from the original file (§5.1), which the backup does not contain. The **never-overwrite rule** is the integrity guard instead: `putPhotoWithId` uses `add`, so an item whose ref already exists on this device is skipped (counted as `mediaExisting`, not an error) and can never replace a blob, whether forged, colliding or simply re-encoded elsewhere.
  - Then `putPhotoWithId(ref, blob)`. Invalid items are skipped and reported in `ImportResult.stats.mediaSkipped`, never thrown.
  - Media writes are first-write-wins, so merge and overwrite behave the same.
  - **Overwrite** replaces gardens, sites included, and does not delete existing blobs: start-up GC (§5.5) reclaims unreferenced ones.
  - **Merge** goes through `mergeGardenStates` → `mergeGarden` → `mergeSite` (§15).
  - The import runs media writes **before** the store `set`, so the map never renders a ref whose blob is still being written.
- **CLAUDE.md "Adding a new data type to export/import"** is followed: `GardenerExport`, `buildExportData` (stays sync; a new `collectMedia()` adds the section in `exportAllData`), `ImportResult.stats` (`media`, `mediaExisting`, `mediaSkipped`), both import paths, `makeExport()` in `src/test/dataExportImport.test.ts`.
- `sharing.ts` templates (sharing a bed layout) **exclude** `site`. A template is a planting layout, not a property.

## 15. Backend sync and merge semantics

### 15.1 Snapshot
- `site` travels inside `gardens` in the snapshot. The backend Zod schema is `.loose()`, so **no backend change** is needed for it.
- Server disk use is 2× the site size (snapshot plus the `gardens` table), which is irrelevant at ≤ 256 KB per site (≤ 1 MB hostile cap, §16).
- `applySnapshot` already normalises remote gardens in both modes; step 6 sanitises remote sites.

### 15.2 Merge (`mergeSite`, called from `mergeGarden`)
`mergeGarden(local, remote, now = Date.now())` gains an optional `now`; existing two-argument callers keep working.

`mergeGarden` changes from `{ ...local, beds }` to `{ ...local, beds, ...mergeSite({ site: local.site, siteRemovedAt: local.siteRemovedAt }, { site: remote.site, siteRemovedAt: remote.siteRemovedAt }, new Set(mergedBeds.map(b => b.id)), now) }` with `now` from `mergeGardenStates` (read once per merge) (it sets `site` and `siteRemovedAt`, deleting the key when the result is `undefined`). That is the only change to the existing merge.

```
mergeSite(L, R, liveBedIds, now):
  removedAt := max(L.siteRemovedAt, R.siteRemovedAt)          // site tombstone
  for each side S: S.site := sliceAfter(S.site, removedAt)
      sliceAfter keeps the site only if lastChange(site) > removedAt, where
      lastChange = max(site.updatedAt, imageUpdatedAt, every object.updatedAt);
      and then keeps only objects with updatedAt > removedAt, the scalars only if
      site.updatedAt > removedAt (else defaults), the image only if imageUpdatedAt > removedAt
  both sides undefined → { site: undefined, siteRemovedAt: removedAt }
  a site with version > 1 whose updatedAt ≤ removedAt → dropped (a deleted newer map stays deleted)
  a remaining site with version > 1 on either side → kept verbatim (the newer updatedAt, then content, if both are);
      never sliced or merged; a stamp beyond now + 1 day counts as EPOCH here (a verbatim site keeps
      its stamp, so clamping alone would let year 9999 win every merge)
  one side undefined → the other side (sanitised against liveBedIds)
  scalars (northDeg, snapStepCm, snap, boundsCm): side with newer site.updatedAt
  image: side with newer imageUpdatedAt (null = removed); compared normalised (absent image = null,
      absent imageUpdatedAt = EPOCH) and written in that form when either side had one, so
      merge(A, B) deep-equals merge(B, A)
  removed: union, per id the later timestamp; capped at 256 newest (equal times: smaller id kept)
  objects: union by id
    both sides → newer updatedAt wins
    then drop every object whose removed[id] ≥ object.updatedAt
         (an object re-created or edited after the delete survives)
    drop bed objects whose bedId ∉ liveBedIds
  NO product caps here (§13): nothing is dropped for being "too many"
  ties (equal timestamps, including EPOCH from sanitising): the side whose value has the
    smaller stable content hash wins — objectContentHash for objects, cyrb53 of the
    canonical JSON of the scalars / the image otherwise; equal hashes = equal content
  identical copies of an object (the common case) skip the hash
  result sorted by (z, id), sanitised (hostile-input caps only); mergeGarden uses
    mergeSanitizedSites, which takes both sides as sanitised (normalizeGardens output) and
    leaves the result to mergeGardenStates' final normalise, so each site is sanitised twice per
    sync instead of about five times
```

- **Delete map does not resurrect.** Before, `deleteSite` produced `undefined` and "one side undefined → the other side" brought the remote copy straight back after the next both-changed sync. Now the deleting device carries `siteRemovedAt`; the remote site survives only with the parts changed **after** the delete (an object a second device added later is kept, everything older goes). `restoreSite` (undo) re-stamps everything with `now` (a newer-version site only its top-level `updatedAt`), so an undone delete beats its own tombstone on every device. "Create map" after a delete keeps `siteRemovedAt`; the new site's stamps are newer, so it survives, and stale copies of the old map stay suppressed.
- **Ties are deterministic and symmetric.** "Tie → local" made `merge(A, B)` and `merge(B, A)` differ whenever stamps were equal, which is common: `sanitizeSite` falls back to EPOCH for missing or invalid dates, older builds' writes keep stamps, and imports carry the exporter's stamps. A content-hash tie-break gives both devices the same winner, so the convergence claim below holds; equal hashes mean equal content, so the choice does not matter.

- **Why tombstones here when beds and plantings use a plain union:** deleting a shed and seeing it come back after a both-changed sync is confusing, and the cost is about 60 B per deletion, capped. Beds keep their documented union behaviour; a bed that comes back brings its placement along.
- **Deterministic bed-object ids** (`so-bed-<bedId>`): two devices that place the same bed independently produce the same id, so LWW picks one placement, with no duplicate and no special case.
- **Deterministic and commutative:** no random ids are drawn in `mergeSite` or `sanitizeSite`, and no rule depends on which side is "local". Two devices merging the same pair of states in either order produce deep-equal sites (tested, including all-EPOCH fixtures).
- Undo after a sync adopt or merge stays guarded by `syncEpoch`. Undo after a mere **push** (no epoch change) is allowed and safe because undo re-stamps with `now` (§7.6).

### 15.3 Media sync (follow-up PR, Docker only, §18 "PR 6")
- New `backend/src/routes/media.ts` behind the existing auth and rate limiter:
  - `HEAD /api/media/:id` → 200 or 404;
  - `POST /api/media/missing` `{ ids }` → `{ missing: string[] }` (batch check, see rate limits below);
  - `GET /api/media/:id` → the bytes with their stored `Content-Type`, `Cache-Control: private, max-age=31536000, immutable`;
  - `PUT /api/media/:id` with `express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "6mb" })` on that route only (the global `express.json` ignores image bodies).
- `:id` matches `^site-[0-9a-z]{8,32}(-t)?$`. The server cannot recompute the id (it is derived from the original file, §5.1), so it checks: magic bytes (JPEG/PNG/WebP only, SVG rejected, 415), `Content-Type` equal to the sniffed type, header dimensions (≤ 3072 px, ≤ 768 for `-t`, 422), size ≤ 6 MB (413), and a total media cap of 500 MB (507 when full).
- **Never overwrite:** `INSERT … ON CONFLICT(id) DO NOTHING`; a `PUT` for an existing id returns 200 without touching the stored bytes. First write wins, as on the client, so a colliding or forged id cannot replace another device's image. Trust boundary: anyone with `GARDENER_TOKEN` can already replace the whole snapshot, so media needs no stronger guarantee than that.
- New table `media(id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL, last_referenced_at TEXT NOT NULL)`.
- **GC with a grace period, decided:**
  - after each `POST /api/sync` (same transaction) the server extracts the refs from the new snapshot and sets `last_referenced_at = now` for every media row they name;
  - **ref extraction is tolerant:** it walks `gardens[*].site.image.ref` (and keeps `ref + "-t"` with it) defensively (missing, malformed, non-string and unknown-version values are skipped, never thrown), and additionally collects any string in `gardens` matching `^photo:site-[0-9a-z]{8,32}(-t)?$` so a newer client's layout change cannot make the server think an image is unreferenced;
  - rows **unreferenced for more than 30 days** (`last_referenced_at < now − 30 d`) are deleted, at most once per day. Immediate deletion is wrong: a device that has not synced for a week may still reference an image another device just replaced, an older build's push without `site` (§13 known gap) would otherwise wipe all images, and a fresh `PUT` may arrive before the snapshot that references it (`created_at` counts as a reference).
- **Rate limits:** the existing limiter allows 100 requests/min per IP for **all** of `/api/` (pre-existing, §0). A `HEAD` per ref after every push would eat into that budget and starve `/api/sync` for users with several gardens. So:
  - the client batches: `POST /api/media/missing` with `{ ids: string[] }` (≤ 100) returns the ids the server lacks, one request instead of N `HEAD`s; `HEAD /api/media/:id` stays for single checks;
  - the client remembers per device which refs the server has confirmed (`uploadedMedia`: a small IndexedDB record `{ serverUrl, serverSavedAt, entries: { [id]: confirmedAt } }`, not the store) and asks only for refs that are not confirmed. The cache is a hint, never the truth:
    - **TTL 7 days** per entry: older confirmations are asked again (one batched request), which also covers the server's 30-day GC from the other side;
    - **invalidated entirely** when the backend URL changes, when a pull returns `savedAt: null` (empty server: reset or new database) or a `savedAt` **older** than the one stored with the cache (server restored from a backup; `savedAt` is set on every push, `backend/src/routes/sync.ts`, so it never goes backwards on a healthy server);
    - **entry dropped on any 404** for that id (`GET`, `HEAD` or a `missing` answer that lists a cached id), and the next push re-uploads it;
  - `GET`/`PUT` run sequentially with backoff on 429.
  - The shared limiter itself is a pre-existing issue (§19 Q12).
- **Client:**
  - after a successful push, `uploadMissingMedia()` asks `POST /api/media/missing` for the refs not yet confirmed and sends a `PUT` for each missing one;
  - after adopt or merge, `fetchMissingMedia()` runs a `GET` for refs not in IndexedDB, in the background, and `useSiteImage` re-resolves when it finishes;
  - failures are silent apart from the §5.6 banner.

## 16. Size budget

Assumptions: 13-digit bed ids; `updatedAt` 24 chars; coordinates such as `1234.5`; JSON without whitespace.

| Item | ≈ bytes |
|---|---|
| Bed object `{"id":"so-bed-…","kind":"bed","bedId":"…","x":1234.5,"y":678,"rotationDeg":0,"z":200,"updatedAt":"…"}` | 150 |
| Rect / round / marker object with a name | 200 |
| Line object | 170 + 14 per point |
| Label (40-char text) | 210 |
| Notes on any object | + up to 2,000 chars = 2–6 KB in UTF-8 (ASCII … 3-byte scripts) |
| Tombstone | 60 |
| Site header + image metadata (with `processing`) | 500 |
| Unknown extra fields | 0 (dropped by `sanitizeSite` and never written, §13) |

| | Typical: 10 beds, 12 other objects, 3 lines × 10 points | Heavy: 60 beds, 110 others, 30 lines × 60 points, 256 tombstones, notes on 20 objects × 300 chars |
|---|---|---|
| Per garden | 10×150 + 12×200 + 3×310 + 500 ≈ **5.3 KB** | 9 + 22 + 30.3 + 15.4 + 0.5 + 6 (notes) ≈ **83 KB** |

**Why a byte cap is needed.** Counting only objects and points understated the worst case: 500 objects with full notes (2,000 chars) and names reach ≈ 1.2 MB in ASCII and ≈ 3.2 MB with 3-byte characters, which alone would blow the ~5 MB localStorage budget. So, decided:
- **Product cap per site: 256 KB** of `JSON.stringify(site)` in UTF-8 (`siteByteSize`), enforced at action time with the object and point caps by the one rule in §3.4 (growing writes refused while over the cap; neutral and shrinking writes always pass).
- **Product cap across all gardens: 1 MB** of sites in total, same rule, so ten mapped gardens cannot take half the quota. The hint names the total cap when another garden is the cause; `duplicateGarden` offers "Duplicate without map" (§3.4).
- **Worst case within product limits:** 256 KB per site, 1 MB in total. After a merge of two full devices a site can reach 512 KB (§13: merges never drop data); the hostile-input cap in `sanitizeSite` is **1 MB per site**, which bounds anything arriving from import or sync.
- Measured in UTF-8 bytes, the stricter of the localStorage quota (UTF-16 code units) and `express.json`'s 5 MB limit, as in seasonal planning §5.4.
- Together with the 10-year heavy gardens figure from seasonal planning (≈ 1.15 MB), the heavy site adds about 7%, and the 1 MB total cap keeps gardens + all sites ≤ 2.2 MB, under half the quota. Image bytes never touch localStorage.
- **Test:** `src/test/sizeBudget.test.ts` gains
  - a deterministic heavy site fixture with umlauts in names **and notes** (20 × 300 chars, plus one object at the 2,000-char limit with 3-byte characters), asserting ≤ 100 KB per garden;
  - the action-time cap: filling a site through `addSiteObject` / `updateSiteObject` with maximal notes stops at ≤ 256 KB and the refused write leaves the state unchanged;
  - the hostile cap: a 5 MB crafted site with unknown fields is ≤ 1 MB after `sanitizeSite` and carries no unknown keys.

## 17. Edge cases

| Case | Behaviour |
|---|---|
| Bed deleted in the planner | `deleteBed` removes its placement in the same write. The planner's undo toast (`restoreBed`, insert-only) puts both back. |
| Bed deleted by an older build or a merge | The orphan object is not rendered or listed, and is pruned at the next normalise or merge. |
| Bed resized in the planner | The footprint is derived and grows right/down in the bed's frame from its top-left corner. Overlaps are allowed and nothing is moved automatically. A bed overlapping another bed gets an info chip in the inspector ("Overlaps Kräuter"), never a block. |
| `gridCellSizeCm` changed in Settings | Every bed footprint rescales about its corner. Settings shows the hint "Bed sizes on the map change too" when the garden has a map. |
| Bed duplicated | The copy is placed next to the original when the original is placed, otherwise it is unplaced (tray). |
| Garden duplicated | `cloneSite` remaps bed ids and gives non-bed objects fresh `so-` ids. The image refs are shared (immutable blobs). If the copy would cross the 1 MB total, a confirm offers *Duplicate without map* (§3.4). |
| Map deleted, other device still has it | `siteRemovedAt` suppresses the stale copy at the next merge; only objects the other device changed after the delete survive (§15.2). |
| Map full after a merge | Kept whole (no silent deletion); "This map is full" hint, growing writes refused, moves/edits/deletes still allowed, until the user is under the cap. |
| More than 256 deletions between two syncs of one device | Oldest tombstones are evicted; a stale copy of such an object can come back once (§13, accepted). |
| Same aerial file picked on two devices | Same `ref` (derived from the original), first write wins on each device and on the server; nothing to sync, no orphan. |
| Garden deleted | The site goes with it, and the blob is GC'd at the next start if nothing references it. `restoreGarden` brings the site back with the garden; the blob still exists because GC only runs at start-up. |
| Garden without a map | `/map` shows `EmptyState` "Draw your property" with the primary *Create map* (`initSite`, beds auto-placed) and the secondary *Start from aerial image*. The dashboard uses `packBeds`. |
| Garden with no beds | *Create map* works and creates an empty site; the tray is hidden. |
| Very large property | Coordinates are clamped to 2 km; the zoom range adapts to `siteBounds`. The image keeps the 3072 px cap (coarser per px, documented). Labels and crop icons LOD out, and beds fall back to plain rects at low zoom. |
| Tiny objects at low zoom | The hit area is at least 44 px in screen space (an invisible enlarged hit shape), and selection is always possible through the list view. |
| Image missing on another device | §5.6: a placeholder at the calibrated size, re-pick by `sourceHash`, and auto-fetch with the media follow-up. |
| IndexedDB unavailable or evicted (private mode, Safari's 7-day eviction for non-installed web apps) | `navigator.storage.persist()` is requested after the first image (§5.1) to make eviction less likely; on native the `Filesystem` mirror restores the blob. Otherwise `putPhotoWithId` fails → toast "The image could not be stored on this device"; the map works without an image; a later load shows the §5.6 banner. |
| SVG, HEIC, or a header that cannot be parsed | Rejected before decoding with a specific message (§5.1). |
| Android back on the map | Pops `?sel=` (sheet), then `?mode=`, then leaves the page (§6.3). |
| Calibration nonsense | Points < 20 px apart, a distance ≤ 0, or `cmPerPx` outside 0.1–500 → inline error, nothing saved. |
| Uncalibrated image | Shown at 1 cm/px with a persistent warning chip "Not to scale: calibrate". Sun shadows are hidden until it is calibrated. |
| Location not set | The sun layer is disabled with a link to Settings. |
| Southern hemisphere or polar | SunCalc handles the arc; midsummer/midwinter swap; a polar day or night shows text only. |
| Planner time view (`?at=`) | The map always shows current crops; "Show on map" from a planned month opens the map at Now. |
| Locked objects | Not draggable and no handles; editable in the inspector; keyboard pick-up announces "Locked". |
| Undo after a sync adopt | `guardUndo` → toast `planner.undoStale` (shared key). |
| Map from a newer build (`site.version > 1`) | Kept verbatim and read-only, with the banner "Made with a newer version", if it is an object within the 1 MB serialized cap; otherwise dropped. |
| Stamps in the future (broken clock, crafted file) | Clamped to now + 1 day by `sanitizeSite`, so they cannot win merges or delete maps forever. |
| Very many objects in the list view | Grouped by kind with collapsible groups. 500 rows are fine without virtualisation. |

## 18. Implementation plan (independently mergeable PRs)

All PRs assume Phase 2 (#129) and seasonal planning PR 1–2 (#130, #131) are merged. Each PR keeps lint, type check, unit tests, build and E2E green, and adds translations in all five locales.

### PR 0: `useOpenAddOnNavigate` keeps the search params (pre-existing bug, independent)
- **Scope:** the one-line fix from §6.3a: consume the `openAdd` flag with `navigate({ pathname, search: location.search, hash: location.hash }, { replace: true, state: null })` instead of `navigate(location.pathname, …)`. No map code; it can merge before or alongside anything else.
- **Files:** `src/hooks/useOpenAddOnNavigate.ts`, a new `src/test/useOpenAddOnNavigate.test.tsx`.
- **Tests:** navigating to `/tasks?filter=open` with `state.openAdd` opens the dialog once and keeps `?filter=open` (and a `#hash`) after the flag is consumed; the history length is unchanged (replace); a reload does not reopen the dialog.
- **Risk:** very low; every page that uses the hook today keeps its behaviour, only the query string survives.

### PR 1: site model, pure geometry, store actions, merge and export (no UI)
- **Scope:**
  - `types/site.ts`; `Garden.site?`, `Garden.siteRemovedAt?`; `Bed.x/y` JSDoc.
  - `lib/hash.ts` (move `cyrb53`, add `hashBytes`, `sampleHash`; `plantings.ts` imports it unchanged).
  - `lib/site.ts`: everything in §3.3 except image processing and `siteObjectLabel` (moved to PR 2: it needs the `site.kind.*` / plant-count keys and the bed status shared with `GardenMap`, and its tests are PR 2's aria-label tests), including `objectContentHash`, `siteByteSize`, `siteLimits`.
  - `store/siteSlice.ts` wired into `store/index.ts`: action-time limits, undo re-stamping, site tombstone.
  - `gardenSlice`: `addBed` returns the id, `deleteBed` drops the placement, `restoreBed(…, placement?)`, `duplicateBed`/`duplicateGarden` handle the site.
  - `normalizeGardens` step 6 (`sanitizeSite`, hostile-input caps only, unknown fields dropped); `mergeGarden` calls `mergeSite` (site tombstone, content-hash tie-break, no product caps).
  - `photoStore.putPhotoWithId` with `add` semantics (no caller yet).
  - `fake-indexeddb` added as a **devDependency** (decided; it is not installed today) and imported in the tests that touch `photoStore` (`import "fake-indexeddb/auto"` per file, not globally, so other suites keep the jsdom default).
- **Files:** `src/types/site.ts` (new), `src/types/garden.ts`, `src/lib/site.ts` (new), `src/lib/hash.ts` (new), `src/lib/plantings.ts`, `src/store/siteSlice.ts` (new), `src/store/gardenSlice.ts`, `src/store/index.ts`, `src/lib/photoStore.ts`, `src/components/planner/GardenPlanner.tsx` (delete-bed undo passes the placement; garden-menu *Duplicate garden* l.707: `canCloneSite` → `confirm` → `duplicateGarden(id, { withSite })` → toast by `siteCopied`), `src/test/store.test.ts` (l.318 reads `.id`), `public/locales/*/translation.json` (`site.duplicateWithoutMap`, `site.duplicateWithoutMapAction`, `site.gardenDuplicatedWithoutMap`), `package.json` / lockfile (`fake-indexeddb`).
- **Tests:**
  - New `src/test/site.test.ts`:
    - `bedFootprintCm`, `objectBounds` for rotated rects, circles and lines;
    - `rotateAboutCentre` keeps the centre (property test over random poses);
    - `snapValue` has no imperial drift over 1,000 steps;
    - `snapToEdges` tolerance and guides;
    - `nearestInDirection`;
    - `initialSite` uses the starter garden's cell coordinates for **all three** beds (from `createStarterGarden`, not a hand-written fixture), packs the ordinal pattern **including one-cell-high beds** (which do not overlap), and packs touching rectangles;
    - `calibrate` bounds.
  - `sanitizeSite`: hostile shapes (non-arrays, `__proto__` keys, NaN/Infinity, 10k objects, 100k points, unknown kinds, unknown fields (dropped), orphan beds, duplicate bed objects, bad image refs, a 5 MB site) → sanitised to the hostile-input caps, no throw, idempotent.
    - **future stamps:** object `updatedAt`, `imageUpdatedAt`, tombstone times and `siteRemovedAt` in year 9999 are clamped to ≤ now + 1 day, with a **fixed `now` passed to `sanitizeSite` / `normalizeGardens`** (no fake timers needed; every sanitize/merge test passes a fixed `now`); a clamped stamp no longer beats a real edit made two days later, and a future `siteRemovedAt` no longer deletes a map created tomorrow + 2 days;
    - **newer version:** `version: 2` within 1 MB is kept deep-equal (not partially sanitised); `version: 2` over 1 MB, an array, or `version: "2"` → dropped;
    - **tombstone cap tie-break:** 300 tombstones with identical times keep the 256 smallest ids, the same on both argument orders of `mergeSite`.
  - `mergeSite`:
    - LWW per object; equal stamps (all-EPOCH fixture) resolved by content hash, **`merge(A, B)` deep-equals `merge(B, A)`**;
    - tombstone beats an older edit and loses to a newer one;
    - the same bed placed on two devices → one object;
    - an orphan pruned after the bed union;
    - **two simulated devices** produce deep-equal results;
    - **merge over the cap loses nothing:** two sites with 400 distinct objects each merge to 800 objects (no drop), and `siteLimits(...).cause` is `"objects"` afterwards;
    - **delete-map resurrection:** device A deletes the map and pushes; device B (unchanged site) merges → no site; device B with one object added after the delete → a site with only that object; A's undo (`restoreSite`) after its push → the site survives B's next merge;
    - no random id is drawn (spy).
  - `store.test.ts`:
    - every site action stamps `updatedAt` and rounds; `deleteBed` → `restoreBed` restores the placement (insert-only: no duplicate when a placement exists); `duplicateGarden` remaps bed ids;
    - **undo after push survives merge:** move an object (stamp t1), snapshot as "pushed remote", undo (`restoreSiteObjects`), then a both-changed merge with the pushed remote keeps the undone position; same for undoing a delete (tombstone lifted) and undoing an add (`dropIds` tombstoned);
    - `addSiteObject` at 500 objects returns `null` and leaves the state identical; notes that would cross 256 KB are refused;
    - **over-cap rule:** on a merged site with 800 objects / 300 KB, moving, rotating, deleting and shortening notes succeed, while adding, inserting a vertex and lengthening notes are refused; undo of a delete still writes;
    - **`siteLimits` causes:** returns `"objects"`, `"points"`, `"bytes"` and `"total"` for sites at each cap (checked in that order; a site at both 500 objects and the total reports `"objects"`), `null` with room left, and `totalBytes` summed over all gardens; `exceedsLimits` refuses a growing write only when the result is over a cap;
    - **total cap and duplicate:** with other gardens' sites at 1 MB in total, `siteLimits` on a small site reports `cause: "total"`; `canCloneSite` is false; `duplicateGarden(id, { withSite: true })` re-checks and creates the copy **without** a site (never a partial copy) and returns `siteCopied: false`; `duplicateGarden(id)` with room left copies the site and returns `{ id, siteCopied: true }`;
    - **duplicate flow (component, `GardenPlanner`):** with the total at the cap, *Duplicate garden* calls `confirm` with `site.duplicateWithoutMap` and `confirmLabel: site.duplicateWithoutMapAction`; cancelling creates no garden; confirming creates a garden without `site` and shows the toast "Garden duplicated without its map"; with room left no confirm appears and the usual `planner.gardenDuplicated` toast shows;
    - `normalizeGardens` reads the clock once: with `Date.now` spied, normalising 10 gardens calls it once (or zero times when `now` is passed).
  - `dataExportImport.test.ts`: v2 round trip with `site` and `siteRemovedAt`; merge import merges sites per object.
  - `sync.test.ts`: both-changed merge keeps both sides' new objects; an older-client snapshot without `site` merged → the local site is kept; a snapshot with `siteRemovedAt` newer than the local site removes it.
  - `sizeBudget.test.ts`: the §16 fixtures, notes included.
- **Risk:** low. No UI. `mergeGarden` gains a field; the existing merge tests must stay green unchanged.

### PR 2: map page, canvas and core editing
- **Scope:**
  - Route `/map` (lazy), sidebar entry in the Planning group, `shell.nav.map` (the existing `shell.nav.*` namespace).
  - `siteObjectLabel` in `lib/site.ts` (moved here from PR 1) with the `site.kind.*` and `site.a11y.*` keys.
  - `SiteMapPage` with an empty state and `initSite`; `SiteCanvas`/`SiteRenderer` (SVG, LOD, plant `<symbol>` defs); `useSiteViewport` (wheel, pinch, pan, double-tap, zoom buttons, keyboard zoom); scale bar and compass.
  - Add every **non-line** kind at the viewport centre (`ui/Menu`).
  - dnd-kit move with grid snap; keyboard focus navigation, pick-up, move and drop with i18n announcements.
  - `SiteInspector` (numeric X/Y/size/rotation, kind fields, lock, z-order, delete); `SiteObjectList` with all row actions; `UnplacedBedsTray`.
  - Map ↔ planner links (*Open in planner*, *Show on map*, *Place on map*).
  - `useUndo` with Ctrl/Cmd+Z; undo toasts through `guardUndo`.
  - `fullBleed` route flag (§6.3a), URL state for `mode`/`sel`/`view` with the push/replace table (§6.3), QuickAdd on `/map` calls the page's add menu through `QuickAddContext`, pointer capture only past the threshold, CSS-transform gestures, second-finger cancel of a pending drag, dnd-kit attribute override, `autoScroll={false}`, *Add* disabled at the limits.
- **Files:** `src/components/site/*` (new), `src/App.tsx`, `src/components/layout/Sidebar.tsx`, `src/index.css` (new `pb-safe-bottomnav` utility), `src/components/layout/AppShell.tsx` (`fullBleed` on `FULL_BLEED_ROUTES`, `QuickAddContext` provider), `src/components/layout/navigation.ts` (`FULL_BLEED_ROUTES`), `src/components/layout/quickAddContext.ts` (new), `src/components/layout/QuickAdd.tsx` (registration first: handler, `bottomOffset`, `hidden`; no DOM queries; no `QUICK_ACTIONS` change), `src/components/planner/BedOverviewCard.tsx` and the bed header menu, `public/locales/*/translation.json`, `src/test/conventions.test.ts` (baselines must not rise).
- **Tests:**
  - Component tests (Testing Library):
    - the empty state's action creates a map with beds placed;
    - list-view edit of X with `UnitInput` in imperial stores cm;
    - keyboard pick-up → `ArrowRight` ×3 → `Space` moves by 3 × the snap step (one store write, one undo entry);
    - `R` rotates by 15°;
    - an object's `aria-label` carries the formatted size and the plant count plural;
    - **no extra tab stops:** with 20 objects, `querySelectorAll('[tabindex="0"]')` inside the canvas returns exactly the background and the one roving object, and `userEvent.tab()` from the last toolbar item reaches the zoom controls in 3 presses; objects announce `aria-roledescription` "map object", not "draggable";
    - **render counts** (§6.4): `SiteObjectShape` and `SiteBedContents` render 0 times during a simulated pan/pinch, ≤ 1 per LOD change at gesture end, and dragging one object renders 0 `SiteBedContents`;
    - **Android back closes mode/sheet:** with `MemoryRouter`, selecting an object pushes `?sel=`; `history.back()` (what `lib/native.ts` calls) clears the selection and closes the sheet while staying on `/map`; entering Draw mode then back leaves Draw mode without creating an object; a third back leaves `/map`;
    - **`?sel=` history:** selecting A, then B, then C adds **one** history entry (push once, then replaces), so one back deselects; a drag that selects an object adds **no** entry; Map ↔ List adds none; Esc after a pushed selection calls `navigate(-1)` (history length back to the start);
    - **QuickAdd on `/map`:** one tap opens the kind menu through the registered `QuickAddContext` handler; the location (pathname, `?sel=`, `?view=list`) and the history length are unchanged; the FAB's inline `bottom` includes the page's `bottomOffset` and updates when the registration changes; it is hidden while `?mode=` or `?sel=` is set; after unmounting the page the registration is cleared and the FAB behaves as before; `QuickAdd` performs no `querySelector`; `/map` appears neither in the QuickAdd sheet nor in the `CommandPalette`;
    - **fullBleed layout:** on `/map`, `<main>` has `pb-safe-bottomnav` and no `p-4`/`overflow-y-auto`; other routes keep `pb-safe-nav` and `overflow-y-auto` (`FULL_BLEED_ROUTES`);
    - **roving focus does not scroll:** with an object outside the viewport, `ArrowRight` focuses it with `focus` called as `{ preventScroll: true }` (spy), the canvas box's `scrollTop`/`scrollLeft` and `<main>`'s scroll offset stay **0**, and the view's `tx`/`ty` change so the object is inside the viewport; an object already visible does not pan; under `prefers-reduced-motion` the pan is instant;
    - **mouse drag works with the pan handler attached:** a mouse `pointerdown` on an object followed by a 20 px move moves the object (one `moveSiteObjects`), the viewport `view` is unchanged, `setPointerCapture` was not called by the viewport, and no `preventDefault` happened on `pointerdown`; the same gesture starting on the background pans;
    - **second finger cancels the pending drag:** `PinchAwareTouchSensor` with a fake timer: touch on an object, second `touchstart` at 100 ms → no drag starts at 180 ms, the viewport zooms; the guard test fails if `handleCancel` no longer exists on `TouchSensor.prototype`;
    - **no listener leak:** with `document.addEventListener`/`removeEventListener` spied, the sensor's `touchstart` listener is removed after (a) a second-finger cancel, (b) activation by the long press, (c) a normal end without activation; after 20 such gestures the number of live `touchstart` listeners added by the sensor is 0; a second finger after activation does not cancel the drag;
    - **adaptive gesture commits:** a slow pan that stays under 12.5% of the viewport writes the root `<g>` `transform` **0** times until pointer up, then once; a fast 1 s pan across 2 viewports commits whenever half the overscan margin is reached but never more than once per 250 ms (≤ 4 commits + the final one); a pinch from 1.0 to 1.2 does not commit mid-gesture, a pinch to 1.3 does; each commit resets the wrapper's CSS transform, with **0** renders of `SiteObjectShape`/`SiteBedContents`; the overscanned `<svg>` is 1.5× the canvas box; `will-change` is present only during the gesture;
    - **text-field debounce:** typing 50 characters into notes calls `siteByteSize` at most twice (300 ms debounce + blur), and *Save* is disabled with the hint when the debounced check finds the cap would be crossed;
    - *Add* is disabled with the visible hint when the site is at 500 objects;
    - undo after `syncEpoch` changes shows `planner.undoStale`.
  - `i18n.test.ts` for the five locales and no unit literals.
  - New `e2e/site-map.spec.ts`:
    - create a map, drag a bed with the mouse (position changes), *Open in planner* lands on `?bed=`;
    - mobile viewport: long-press drag moves, a quick swipe **starting on an object** pans (bed unchanged), pinch zooms (two `touchscreen` pointers via CDP), a pinch whose first finger is on an object and whose second lands within 180 ms zooms and moves nothing;
    - mobile viewport (390 × 844, also with a simulated 34 px bottom safe area): the map fills the space between TopBar and BottomNav and `<main>` does not scroll; **bounding boxes:** the map toolbar's bottom edge equals BottomNav's top edge (± 1 px, no gap, no overlap), and the FAB's box does not intersect the toolbar's;
    - desktop: a mouse drag of a bed and a background drag-pan both work in the same session (pan handler and `MouseSensor` coexist);
    - the list view's *Show on map* focuses the object.
- **Risk:** medium, the largest UI piece. Mitigated by PR 1's tested model and because nothing existing changes behaviour.

- **Decided while implementing PR 2:**
  - **Layout.** Desktop: one header row with *Map | List*, the toolbar (*Add*, snap toggle, *Undo*) and the garden picker; the unplaced-beds strip below; the inspector is a 320 px side panel. Phones: *Map | List* and the picker on top, the toolbar as the page's last row (only one toolbar exists, chosen by a `(min-width: 640px)` media query), the inspector as a bottom sheet of at most 45 dvh that replaces the toolbar while an object is selected; the list view opens the inspector in a `Modal`. The selection is panned back into view when the sheet shrinks the canvas.
  - **Tab order:** header (*Map | List*, toolbar, picker) → unplaced strip → canvas background → the roving object → zoom buttons. *Map | List* comes before the toolbar in the DOM (§8 lists it last).
  - **Add on phones:** the FAB opens a `Modal` with the 8 point kinds as large tiles (the `ui/Menu` popover is for the desktop button). At a cap the desktop *Add* is a disabled button (the menu has no disabled trigger) and the FAB is shown disabled (`QuickAddRegistration.disabled`); the hint under the header gives the cause and the way out.
  - **Unplaced strip:** one row, scrolling sideways, a chip per bed that places it at the view centre and selects it; *Place all* from 2 beds. No collapse toggle (the row is already one line).
  - **Labels** ask for their text in a small dialog before they are placed (a label without text cannot be stored usefully).
  - **Planner links:** *Show on map* and *Place on map* both go to `/map?focus=<bedId>`; the map places an unplaced bed at the view centre, then replaces `?focus=` with `?sel=` and focuses it. Shown only when the garden has a map this build can edit (`version === 1`); a newer-version map shows a read-only notice instead of the canvas.
  - **Inspector:** a draft form with *Save* and *Cancel*; *Save* writes only the changed fields in one `updateSiteObject` and pushes one undo entry (`restoreSiteObjects` of the old object). A changed angle with an unchanged position turns about the centre (`rotateAboutCentre`). *Bring to front* / *Send to back* act at once (z = max + 1 / min − 1), already in PR 2. No name placeholder (no example fits every kind); the height placeholder is `HEIGHT_PLACEHOLDER_CM`. *Change size* on a bed opens `BedDialog`; *Remove from map* replaces *Delete* for beds.
  - **Keyboard moves** use dnd-kit's `KeyboardSensor` (Space picks up, arrows move by the snap step in screen px, Shift × 10, Alt 1 cm, Space/Enter drop, Esc cancel); announcements are i18n (`site.a11y.*`) and only for keyboard drags. `R` / `Shift+R` turn by 15° (Alt: 1°); a locked object announces that it cannot move.
  - **Undo** is the page's `useUndo` stack (moves, rotations, adds, places, removals, inspector saves); creating a bed from the map has no undo entry, as in the planner. Ctrl/Cmd+Z is ignored while a field or a dialog has the focus.
  - **Snap** is the grid toggle only (its step shown in the button); step presets, edge snapping and guides stay in PR 3. No *Select/Pan* toggle and no *Layers* yet: one finger on the background pans, a long press on an object drags it.
  - **Status in bed names** (ripe, tasks due, frost) uses the same sources as the dashboard map, with the cached forecast only (`useWeatherGlance`; nothing is fetched for the map).
  - **Back steps (review):** a history step is popped at most once per entry (`location.key`), and only the page's effect that drops a stale `?sel=` deselects a removed object; a delete from the inspector or the `Delete` key leaves exactly one *back* to the previous page.
  - **Focus (review):** closing the inspector panel or sheet (✕, *Cancel*, *Save*) focuses the object; after *Delete* / *Remove from map* the next object in reading order, else the canvas. A focus by mouse or touch (pressing an object) does not pan the view; only keyboard focus reveals. A pick-up stops a running reveal animation.
  - **Box resize (review):** when the canvas box changes size (the desktop panel or the phone sheet opens), the plan is fitted again only before any interaction (a selection, a move, a pan or zoom ends that). After it the view is derived from the last view the user or a reveal set: the world point under its centre stays at the box centre and the scale shrinks only as far as needed to keep what was visible visible (factor min(1, w / w₀, h / h₀)), so opening the inspector keeps the plan framed and closing it restores the view exactly (no drift, no ratchet). Only user pans, zooms, fits and gestures replace that reference; a reveal (`ensureVisible`, `panTo`) moves it by the same world distance and keeps its box size and scale; a reveal stopped midway (a pick-up) moves it only by the distance covered. `ensureVisible` re-reads the box size first because the selection's reveal runs before the `ResizeObserver` reports; a resize during a gesture is applied at the gesture's end. A history step's back guard is cleared when `location.key` changes, so Forward onto a selection can be closed again. A change asked for while a back is still pending (react-router commits locations in a transition) waits for it and is replayed on the entry the back reached; only the latest one is kept. A back that produces no location within 1 s releases the guard and drops the held change (running it could rewrite an entry the browser has left), unless the browser has reported it (`popstate`): then the entry is left for sure and the guard holds until the location arrives, however long the transition takes.
  - **Keys and wheel (review):** Ctrl/Cmd chords are never handled by the canvas or an object (reload, browser zoom, undo stay the browser's and the page's); rotation is matched by `e.code === "KeyR"` (Alt+R types "®" on a Mac). Ctrl+wheel zooms by `exp(−deltaY × 0.002)` with `deltaMode` lines (16 px) and pages handled, at most ×1.25 per event. A held Space is released on window blur and `visibilitychange`. A touch double tap zooms ×2 once; the browser's synthesised `dblclick` after a touch is ignored.
  - **Out of PR 2:** *Plan crops here* (pot → bed), the bed-overlap chip and *Start from aerial image* (PR 4).

### PR 3: direct manipulation: rotate, resize, lines, snapping, z-order
- **Scope:**
  - `SiteHandles` (rotation with 15° snap / free, rect and round resize, line vertex drag, insert and delete); Draw mode for path, irrigation and fence (closing for fences); `snapToEdges` with guides; *Bring to front* / *Send to back*; snap settings (step presets per unit system).
  - Optional: multi-select (Shift/Ctrl-click and the mobile toggle, group move and delete).
- **Files:** `src/components/site/SiteHandles.tsx` (new), `SiteCanvas.tsx`, `useSiteDrag.ts`, `lib/site.ts` (`resizeRect`, line ops), locales.
- **Tests:**
  - Unit: `resizeRect` per corner with rotation (the opposite corner stays fixed); line vertex insert and delete keep at least 2 points; `snapAngle`.
  - Component: Draw mode adds 3 points and *Done* creates one line object; Esc cancels and creates nothing; *Insert point* is disabled on a site at 5,000 points while *Delete point* works.
  - E2E: rotate a greenhouse with the handle to 30° (inspector shows 30°); draw a path with 3 clicks.
- **Risk:** medium-low. Pointer-capture code is isolated from dnd-kit; the main risk is the touch-gesture interplay, covered by the mobile E2E from PR 2 extended here.
- **Decided while implementing PR 3:**
  - **Snap is one switch.** The toolbar's snap toggle governs every kind of snapping: the grid for moves, 15° for the rotation handle, the grid step for rect sides and diameters, the grid for line vertices and drawn points, and edge snapping. Alt frees all of it for one gesture on desktop. There is no separate *Free* toggle (§7.3): on a phone the snap toggle is the free switch. The step presets (10 cm / 50 cm / 1 m; 6 in / 1 ft / 3 ft, whole feet shown in feet through `formatLength`'s `wholeFeet` option, also on the toggle) sit in a small menu next to the toggle, as radio items (`ui/Menu` items with `checked`: role `menuitemradio`, `aria-checked`, a check column every item reserves). A new map starts on 50 cm in metric and 1 ft in imperial. A step that is no preset of the current unit system (the map was made in the other one, or the unit system was switched) is kept as it is, never rewritten without the user: the menu lists it among the presets, checked, until another step is picked. A change to the toggle or the step is one undo entry.
  - **Handles** (`SiteHandles.tsx`) render after the objects, in world space, sized in screen px by the root group's `--k`, so a zoom step re-renders nothing. Each hit area is a 44 px circle, whatever the size of the visible handle: the rotation knob is 26 px (not 32 px); corners are 12 px squares; vertices are 14 px dots. The targets of the corners (and of the radius handle) are centred 14 px outside their corner on each axis, so they reach only about 3 px into the object: the body of a small object stays free to press and drag. The knob hangs 36 px above the top edge (not 28 px), or higher above a narrow rect, as far as needed for its target never to overlap a corner's (`rotateOffset`). Corner cursors follow the rotation (the nearest of the four resize cursors). A selected line shows its rotated frame (dashed), so the knob above it is visibly attached; a press and release without moving on the knob, or on a corner or radius target (which reach up to about 36 px past the corner), selects the topmost other object under it (`objectAt`), because a handle hanging over a neighbour must not swallow the tap meant for it; a tap that lands on the selected object itself keeps the selection. Only the selected, unlocked object has handles, and none while dnd-kit drags or while drawing. Round kinds and water sources have no rotation handle (they look the same at any angle). Beds rotate but have no resize handles (§7.3).
  - **Gestures** use the handle's own pointer capture and window listeners. The viewport never pans or taps for a pointer that starts on a handle (`[data-site-handle]`), but it still counts that pointer for a pinch. A second pointer, Esc or a deselection ends the gesture without a write; a finger that lands on a handle while another is already on the map starts no gesture at all, it joins the pinch. Shift on a corner keeps the ratio. A gesture previews in the selected object's node only (the same render scope as a move) and commits once: rotation through `moveSiteObjects`, size and vertices through `updateSiteObject`, one undo entry each.
  - **Vertices.** Drag moves one point. A midpoint "+" inserts one (a tap inserts it at the midpoint, a drag places it); the "+" is hidden on segments shorter than 88 screen px and at a cap. A long press (touch, pen) or right-click opens a small vertex menu with *Insert point* (after this one; before it for the last point of an open line) and *Delete point* (closing it with Esc or a press outside returns the focus to the line; disabled at 2 points; a closed fence below 3 points opens). A vertex move keeps the number of points, so it is a move and always passes, even on a site already over a cap; `updateSiteObject` treats a `points` patch that does not grow as no new content.
  - **Keyboard equivalents.** The handles are `aria-hidden`; everything they do has a keyboard path. Rotation already had `R` / `Shift+R` and the inspector's angle field from PR 2. Sizes use the inspector fields. Lines get a point list in the inspector (X / Y per point, *Insert point after*, *Delete point*, the *closed* checkbox for fences). A line saved from it is rebuilt with its origin on the first point and rotation 0 (`lineFromWorld`), so the numbers are world coordinates. Lines hide the X / Y and angle fields; their width has a minimum of 20 cm (paths) or 1 cm (hoses, fences).
  - **Draw mode** is `?mode=draw&kind=<kind>` (one pushed history entry, as the other modes). A bar replaces the toolbar with the count of points, *Add point at the centre* (a crosshair marks the centre: the keyboard path, together with arrow-key panning), *Remove last point*, *Close shape* (fences, from 3 points), *Cancel* and *Done* (from 2 points). Enter finishes unless a field, a button or a link has the focus (they handle their own Enter); Esc cancels and Ctrl/Cmd+Z removes the last point unless a field has the focus (the search keeps its Esc); none of them act while a dialog is open. A tap within 20 px of a fence's first point closes it. Points snap to the grid. The points live in component state only and belong to one visit of the mode: Back (also Android's) leaves it without a write, and a new Draw mode, or Forward into the old entry, starts empty. *Done* creates the line in one write with one undo entry, selects it and focuses it. *Cancel* returns the focus to *Add* (desktop) or the FAB. While drawing, double-tap zoom is off (two quick taps are two points), objects ignore pointers, and the view switch, the garden picker and the unplaced strip are hidden. The phone header keeps only a visually hidden heading. Each point is announced (`aria-live`), and *Done* announces the line by a whole per-kind sentence (`site.draw.created.<kind>`, so every language gets its gender right). The bar's tools carry their names as text on wider screens and are icon buttons on phones.
  - **Line limits.** The line kinds in *Add* are disabled when a new 2-point line would pass the point cap. A drawn line stops taking points at 500 (`LINE_POINTS_MAX`) or at the site's point cap, with the reason shown in the bar. *Insert point* (the "+", the vertex menu and the inspector) is disabled at either cap with the reason; *Delete point* always works.
  - **Edge snap** applies to mouse and touch drags only (keyboard moves keep their exact steps). It snaps against the AABBs of objects within 1.5× the view, collected once at the drag's start, with the 8 px tolerance (§7.2). The guides are dashed `stroke-info` lines that end with the drag. The edge snap lives in `SiteCanvas` (it needs the view), so `useSiteDrag.ts` was not changed.
  - **Z-order** (*Bring to front* / *Send to back*) shipped in PR 2 and is unchanged.
  - **Multi-select** is left out (Open question 7): the model's array actions are ready for it as a UI-only follow-up.

### PR 4: aerial image
- **Scope:**
  - `lib/image.ts` (`sniffImage`: magic bytes + header dimensions; shared `resizeImage` with the canvas-fallback cap; thumbnail; journal switched to it); import with limits, HEIC rejection, `supportsResizeOnDecode()` path detection and always-re-encode; source-derived ref + `PROCESSING_VERSION`, `putPhotoWithId` first-write-wins; `navigator.storage.persist()`; native `Filesystem` mirror; `CalibrateImage` (two points, loupe on touch, distance via `UnitInput`); "Align image" mode; opacity, hide and lock; the missing-image placeholder and banner with the `sourceHash` re-pick under the existing ref; `gcSiteImages()` at start-up (key pattern `^site-…(-t)?$`).
  - Backup `data.media` export and import with validation; `exportAllData` / `importAllData` async with all callers updated (§14); DataManagement size line.
- **Files:** `src/lib/image.ts` (new; `sniffImage`, `supportsResizeOnDecode`), `src/lib/hash.ts` (`sampleHash` caller), `src/lib/photoStore.ts`, `src/lib/nativeStorage.ts` or a new `src/lib/nativeMedia.ts` (Filesystem mirror), `src/components/site/CalibrateImage.tsx` (new), `src/components/site/useSiteImage.ts` (new), `src/components/journal/GardenJournal.tsx`, `src/lib/dataExport.ts`, `src/lib/dataImport.ts`, **all callers of the now-async export/import:** `src/components/settings/DataManagement.tsx`, `src/components/dashboard/BackupHint.tsx`, `src/components/layout/CommandPalette.tsx`, `src/components/dashboard/OnboardingWizard.tsx` (re-`grep` at PR time), `src/main.tsx` or `App.tsx` (GC hook), `docs/MOBILE.md`, locales, test fixtures under `src/test/fixtures/images/` (tiny JPEG with an EXIF GPS block, PNG, WebP, SVG, a HEIC `ftyp` header (for the rejection message), a JPEG whose SOF claims 10,000 × 10,000).
- **Test setup:** `fake-indexeddb` (added in PR 1; jsdom `Blob`s do not survive its structured clone, they come back as `{}`, so suites that read blobs back run with `// @vitest-environment node`, as `src/test/photoStore.test.ts` does); `createImageBitmap` is **stubbed** in jsdom (`vi.stubGlobal`) to return `{ width, height, close }` from a per-test table and to **count calls**, and `HTMLCanvasElement.prototype.toBlob` / `OffscreenCanvas.convertToBlob` are stubbed to return a fixed minimal JPEG without metadata. Real decoding is covered by the E2E.
- **Tests:**
  - Unit:
    - `calibrate` math;
    - `hashBytes` is stable and matches a known vector (shared with the backend later); `sampleHash` reads ≤ 2 MiB (spy on `Blob.slice`) and differs for files differing only in size or only in header dimensions (same bytes at both ends);
    - **header MP rejection without decoding:** `sniffImage` reads JPEG (SOF after APP1/DQT/DHT), PNG IHDR and WebP VP8/VP8L/VP8X dimensions from the fixtures; a 100 MP header is rejected and the `createImageBitmap` stub is called **0** times; on the canvas-fallback path a 20 MP header is rejected (16 MP cap);
    - magic bytes: SVG (also renamed to `.jpg` with `type: "image/jpeg"`) is rejected;
    - **HEIC:** a file with a HEIC `ftyp` brand is rejected with the HEIC-specific message, also when renamed to `.jpg`, and `createImageBitmap` is called **0** times;
    - **path detection:** `supportsResizeOnDecode()` passes a `Blob` of type `image/png` (the embedded 2 × 2 PNG) to `createImageBitmap` with `resizeWidth: 1, resizeHeight: 1`; it returns true when the stub returns 1 × 1, false when it returns 2 × 2 or throws; the probe runs once per session (cached); the false branch selects the canvas path and its 16 MP cap;
    - **belt and braces:** with the probe reporting true but the stub returning a 3072 + 500 px bitmap for a real file, the bitmap's `close` is called, nothing is encoded from it, the file is processed through the canvas path, and the next import skips the resize path without re-probing;
    - **re-encode strips EXIF:** importing the GPS-tagged JPEG stores a blob without an `APP1`/`Exif` segment and without the GPS bytes (scan the stored bytes), and the original bytes are never passed to `putPhotoWithId`;
    - **stable re-pick ref across devices:** the same file processed twice with **different** encoder stubs (different output bytes, simulating two browsers) yields the same `ref`; re-picking on a "second device" (fresh fake-indexeddb, store with the site) writes the blob under the existing ref and leaves the store state **reference-equal** (no `imageUpdatedAt` change);
    - never overwrite: `putPhotoWithId` on an existing key keeps the first blob (IndexedDB `add`, `ConstraintError` swallowed);
    - media import rejects a wrong magic, a `mime`/magic mismatch, an unreferenced ref, oversize data (> 8.0 M chars, checked before decoding) and header dimensions over the cap; skips an existing ref as `mediaExisting`; accepts a valid JPEG;
    - GC deletes only unreferenced `site-*` keys and never journal keys (`<time36>-<n>`); it **keeps `ref + "-t"` for every live ref** and deletes a `-t` key whose base ref is gone;
    - **thumbnail resolution:** `useSiteImage(ref, { thumb: true })` resolves `ref + "-t"`; with the thumbnail missing it resolves `ref`, then stores a generated thumbnail once (second render hits `-t`); `SiteImage` has no `thumbRef` field and `sanitizeSite` drops one if present;
    - **iOS transcode fallback:** re-picking a file with a different `sourceHash` but an aspect ratio within 1% preselects *Keep placement*; with `k = newWidth / oldWidth` (e.g. 0.5) `cmPerPx` becomes `cmPerPx / k`, `calibration.a` and `.b` are multiplied by `k`, `distanceCm` is unchanged, and `calibrate(a', b', distanceCm)` reproduces the new `cmPerPx`; an aspect ratio 2% off shows the plain confirm without preselection;
    - export → import round trip restores image and thumbnail under the same refs;
    - every async caller: `BackupHint`, `CommandPalette`, `DataManagement` and `OnboardingWizard` show the success toast only after the promise resolves, and the error toast on rejection.
  - Component: the missing image shows the banner; re-picking a file with an equal `sourceHash` keeps the calibration without a dialog and without a store write.
  - E2E: import a fixture aerial PNG, calibrate 10 m between two marked points, place a bed and check its displayed width at that scale.
- **Risk:** medium (image decoding differs per browser and WebView). Mitigated by the size caps, the fallback path in `resizeImage`, and the missing-image handling, which degrades to "map without image".
- **Decided while implementing PR 4:**
  - **Header checks** (`sniffBytes` / `sniffImage`) read the first 64 KB; a JPEG whose metadata segments push the SOF further is scanned up to 1 MiB, and a JPEG without a frame header within the file is "damaged" (`header`). SOF4/8/12 (DHT, JPG, DAC) are not frames. The EXIF orientation is read from APP1, so the resize targets use the displayed (turned) size. A PNG counts as transparent when its colour type has alpha or it has a `tRNS` chunk (header only, no pixel scan); WebP from the VP8X alpha flag or VP8L. HEIC/HEIF/AVIF brands in `ftyp` get the HEIC message; every other unknown type the generic one. Files over 40 MB are refused before a byte is read. All rejections are `ImageError(reason)`; the reason maps to `imageFile.error.<reason>`. A file still over 6 MB after re-encoding is `encodedTooBig` with its own message (not the 40 MB one).
  - **The journal** shares `resizeImage` (`{ journal: true }`) and keeps accepting what it accepted before: its 1200 × 900 px / 0.75 JPEG, no 16 MP header cap on the canvas path (the cap applies to the canvases actually created, the first halving step, so a 24 MP phone photo passes), and GIF, BMP and HEIC (where the browser decodes it, i.e. Safari; elsewhere the HEIC message) through an `<img>` drawn straight into a canvas of the target size. GIF and BMP dimensions are read from their headers first (`journalHeader`: GIF bytes 6–9, BMP core or 40–124 byte info header, |height|) under the same side and pixel caps, before any `<img>` exists; the `<img>` gets a Blob typed by the sniffed format, and its decoded size is capped again (the only check HEIC gets) before anything is drawn. SVG is refused there too. Site images keep the strict rules.
  - **Belt and braces** also triggers on an aspect ratio more than 1 % off the target (a browser that resized but ignored the orientation). The canvas path retries `createImageBitmap` without the options bag (older Safari), refuses a decoded bitmap whose size is not the header's (either way round), and downsizes in halving steps. Bitmaps are closed in `finally`; every intermediate canvas (and the final one once encoded) is released (`width = height = 0`).
  - **Encoding:** JPEG 0.82, retried at 0.7 when over 6 MiB, refused (`encodedTooBig`) when still over. A transparent PNG stays PNG while ≤ 3 MiB. The thumbnail is always JPEG 0.8 (§5.1 item 3, also from a PNG and in the backfill), retried at 0.6 above 512 KiB and left out when still over (the resolvers fall back to the image); its write may fail without failing the import.
  - **Native mirror** (`lib/nativeMedia.ts`): `site-images/<key>` in the app's data directory (`Directory.Data`), without extension, base64 through `Filesystem`, typed by its magic bytes when read back. Keys are checked against `SITE_PHOTO_KEY_RE` (`photoStore.ts`, the one site-key pattern; the ref form `SITE_PHOTO_REF_RE` and `SITE_IMAGE_REF_RE` are built from the same hash part) before any path is built. `loadSiteImageBlob` falls back to the mirror and puts the blob back into IndexedDB.
  - **GC** runs once per start from `App.tsx` when the browser is idle (`requestIdleCallback`, 3 s timeout fallback). It lists the keys first and reads the gardens after that (`gcUnusedSiteImages(getGardens)`), and it keeps every ref written this session (`markSiteImageWritten`: imports, re-picks, backup media, thumbnail backfill, mirror restores), because a blob is written before the store refers to it. It is skipped when the store has no garden (a wiped or not yet restored store) or a map whose `version` is not 1. `deletePhotos` (journal) never deletes a site-image key, so a journal entry with a forged `photo:site-…` ref cannot remove a map's image.
  - **Backup media:** at most 2000 items; each needs a ref that a garden **of the same file** refers to after sanitising (so a file cannot plant blobs under arbitrary keys), no duplicates, a known mime equal to its magic bytes, base64 within exactly what the encoder may store (`ceil(6 MiB / 3) × 4` chars, `ceil(512 KiB / 3) × 4` for a thumbnail) checked before `atob`, strict base64, ≤ 6 MiB (512 KiB) decoded, ≤ 3072 px (768 px) by header, and a successful `createImageBitmap`. Media are written before the store changes. Skipped items are counted (`mediaSkipped`) and shown as a warning toast after the import's success toast. `buildExportData` stays synchronous (tests, size line); `exportAllData` adds `media` only when there is any, and sets `lastBackupDate` only after the download started. The size line in DataManagement counts the images that are on this device: their sizes come from `SiteImage.bytes`, IndexedDB is asked only which keys exist and for the thumbnails' sizes, and only when the set of images changes. BackupHint ignores a second tap while an export runs; the onboarding restore shows the skipped-images warning as Settings does.
  - **First image:** on an empty map at (0, 0), on a map with objects centred on their bounds; uncalibrated, so Calibrate mode opens straight away. *Start from aerial image* on the empty state processes and stores the file before creating the map: a rejected file leaves no map behind.
  - **Calibrate mode** (`?mode=calibrate`) shows the picture alone (objects hidden), fitted, at opacity 1. A tap sets A, then B (only on the picture); after that the points are dragged (44 px targets, 4× loupe on touch). The keyboard path is *Point A/B at the centre* (crosshair) plus arrow-key panning. Distance in `UnitInput` (m / ft). The bar states the scale live ("1 px ≈ …") and why it cannot be saved (too close, implausible scale, no distance). Esc or Back cancels without a write. Saving the first calibration on a map with objects re-centres the now-scaled picture on the objects and goes on to Align mode (the "calibrated" message then goes to the live region, not a toast, which would cover the Align bar's *Done* on a phone); otherwise saving locks the image.
  - **Align mode** (`?mode=align`): objects are dimmed and ignore pointers; the picture is dragged (not snapped to the grid) and turned by a knob above it (15° steps when snap is on, Alt frees). X / Y and angle fields are the keyboard path; a new angle alone turns the image about its centre (as the knob does), a new position with it is taken as typed. Each drag or field change is one write and one undo entry. *Done* (or Esc) locks the image. A locked image cannot be aligned: the panel's *Align image* is `aria-disabled` (still focusable, its reason is its description); unlocking is a checkbox in the panel. The flows live in `useSiteImageFlows.tsx` (SiteMapPage only places what it returns).
  - **Image panel** (toolbar button *Aerial image*): thumbnail, scale or "not to scale", size line, opacity as four presets (40 / 60 / 85 / 100 %, there is no slider primitive), *Show image*, *Lock image*, Calibrate / Align / Replace / Remove, and the privacy note ("Location data in the file is removed"). Remove asks first and has an undo toast; the blob stays until GC.
  - **Re-pick and replace:** a file with the map's `sourceHash` stores its blobs under the existing ref (first write wins) and changes nothing in the store, with a toast ("shown again" or "already on the map"). Any other file asks: *Keep placement* (preselected and autofocused when the aspect ratio is within 1 %, with the text "same image in a different format"), *Calibrate again* or *Cancel*. Keep rescales the calibration by the width ratio and keeps the lock.
  - **Missing image:** a hatched placeholder of the image's size with "Aerial image not on this device", and a banner under the header with *Choose image* and *Remove image*. An uncalibrated image gets a "Not to scale" row with *Calibrate*. Neither shows while a mode is active.

### PR 5: sun layer and dashboard overview
- **Scope:**
  - `lib/sunlight.ts` additions (`getSunPath`, `siteDirection`, `shadowOffsetCm`, `shadowPolygon`); `SunOverlay` (date presets, time slider, arc, compass, shadow arrow, shadow footprints); the "Set north" tool.
  - `dashboard/mapPins.tsx` extraction; `GardenMap` site mode with `SiteRenderer interactive={false}` from the thumbnail, the per-element tap targets (§11), the unplaced list and the header links.
  - Two new persisted settings (§11 item 4): `showSiteImageOnDashboard` ("Show aerial image on Heute", synced) and `siteHintDismissed` (device-local).
  - Update DESIGN_SYSTEM and CLAUDE.md.
- **Files:** `src/lib/sunlight.ts`, `src/components/site/SunOverlay.tsx` (new), `src/components/dashboard/GardenMap.tsx`, `src/components/dashboard/mapPins.tsx` (new), `src/store/settingsSlice.ts` (two keys + setters), `src/store/index.ts` (**`PERSISTED_KEYS`** gains both keys, or `partialize` drops them), `src/hooks/useBackendSync.ts` (`SETTINGS_KEYS` gains `showSiteImageOnDashboard`), `src/lib/dataExport.ts` / `dataImport.ts` (settings section gains it), `src/components/settings/SettingsPage.tsx` (Display toggle), `docs/DESIGN_SYSTEM.md`, `CLAUDE.md`, locales.
- **Tests:**
  - Unit `sunlight.test.ts`:
    - Berlin (52.5 N) on 21 Jun at solar noon: the shadow points north (`dy < 0` with `northDeg = 0`), length ≈ h / tan(61°) within 2%;
    - `northDeg = 90` rotates the direction;
    - Sydney: the noon shadow points south;
    - altitude ≤ 2° → `null`;
    - `shadowPolygon` is convex and contains the footprint.
  - Unit: objects without `heightAboveGroundCm` produce no shadow polygon (no default heights).
  - Component: the dashboard renders site mode when a bed is placed and `packBeds` otherwise; it requests `ref + "-t"`, not `ref`, and falls back to `ref` when the thumbnail is missing; the aria-labels match the old mode for the same garden (shared builder); pins sit above rotated beds; each bed link's hit rect is ≥ 44 × 44 px at the dashboard scale and the plan background is not a link; both new settings survive a persist round trip (`partialize`) and `showSiteImageOnDashboard = false` hides the image.
  - E2E: the existing dashboard tests pass unchanged (no map → old mode); new: a garden with a map shows the plan on Heute, and tapping a bed opens the planner.
- **Risk:** low-medium. The dashboard is the most visible page; the fallback keeps every existing user on the old rendering until they create a map.
- **Decided while implementing PR 5:**
  - **The sun layer** is `?sun=1`, a replace (a layer, not a step: Back leaves the map with it on, §6.3); date preset, other date and time of day are component state. It is hidden while Draw, Calibrate or Align mode runs. Without a location the bar says so and links to `/settings?section=location`; no path, no shadows.
  - **The sun path is a dial in screen space** around the visible map, not an arc around the plan's bounds in world space (deviation from §9.1): a dashed horizon ring centred on the view (radius `min(w, h) / 2 − 40` px, at least 40), the zenith in its centre (`r = R · (1 − altitude / 90)`), "N" outside the ring where the map's north points, hour dots, the sun marker at the chosen time and the shadow arrow from the centre. It stays readable at every zoom and pan, on small plans and on large ones; it ignores pointers.
  - **Time zones:** the garden's day is always computed at the garden's own noon, `gardenNoon(date, lon)` = 12:00 UTC − lon / 15 h on the chosen calendar date, so the path runs from the garden's sunrise to its sunset whatever zone the device is in (a Berlin garden on a phone in Los Angeles: 19:43 to 12:33 the next morning, no wrap at the device's midnight). Times are displayed in the **device's** zone (there is no IANA zone data for the garden); when the device's UTC offset differs from round(lon / 15) h by more than 2 h the bar says "Times are shown in this device's time zone, not the garden's". *Today* (`sunToday`) is the device's civil date while its zone is within 2 h of the garden's (Madrid at 00:30 CEST is already the new day, though its mean solar time is not), and the garden's mean solar date (`gardenToday`) beyond that. The time of day is kept as minutes since the garden's mean midnight (`gardenDayStart`), and `nearestSample` picks by instant, not by clock minutes.
  - **Time:** `getSunPath` returns sunrise, every quarter hour of the device's clock between, and sunset; `getSunDay` gives sunrise, sunset, solar noon and `polar: "day" | "night" | null` (taken from the altitude at solar noon). The slider is a native `<input type="range">` (there is no slider primitive) over the samples' indices, 44 px high, with a visually hidden label, `aria-valuetext` = time + "sun in the south-east, 24° high" (8 compass points), sunrise and sunset at its ends and the solar noon tick under it. The date presets are a regular-size `SegmentedControl` (44 px on phones). The time starts at now on today's date while the sun is up, otherwise at solar noon, and is kept as the time of day across date changes. Midsummer and midwinter are 21 June / 21 December of the current year, swapped for `locationLat < 0`. A polar day or night shows its sentence instead of the slider; a date change is announced (sunrise and sunset) through the layer's live region.
  - **Readout:** "12:00 · sun in the south, 14° high · shadow of 1 m ≈ 3,97 m" (1 ft in imperial) through `formatLength`; at 2° or less "sun too low for shadows". `useFormat` gained `formatTime` (`timeStyle: "short"`, non-breaking: "08:16" in de/en/fr/sv, "8:16" in es, as the sunlight widget).
  - **Shadows** come from `lib/siteSun.ts`: only buildings, greenhouses, trees, shrubs, fences and pots with an explicit `heightAboveGroundCm > 0` cast one (`objectHeightCm`; no default heights, §3.1). Polygons are the convex hull of the object's polygon and the same polygon moved by `shadowOffsetCm` (none at ≤ 2°, which also bounds the length at ≈ 28.6 × the height: no separate cap). **Lines (fences) cast one hull per segment**, so an L-shaped fence does not shade its inner corner. They are drawn **over the objects** as opaque fills inside one group at opacity 0.15 (dark 0.35), so overlapping shadows do not darken each other,, not between soil and crops (deviation from §9.1): the renderer draws each bed as one group, and splitting it for a translucent layer would cost a second pass over every bed for little gain. The bar counts the objects that could cast a shadow but have no height ("1 object without a height casts no shadow") with *Open list*, where heights are entered. While the aerial image is not to scale, shadows are hidden and the bar says why (the plan's lengths are not trustworthy then).
  - **Set north** is North mode (`?mode=north`, a push like the other modes; the toolbar is replaced by its bar). The dial's needle points to the map's north and is turned by its knob (44 px target, pointer capture, 15° steps when snap is on, Alt frees); the keyboard path is the angle field (Enter or blur applies), plus *North up* (0°). The needle and the compass rose are a preview; *Done* writes `northDeg` once with one undo entry and announces "North at 30°". Esc (not from a field or an open dialog), *Cancel* and Back leave without a write; each visit starts from the stored angle. On every exit, Back included, focus returns to *Set north* (on phones an icon button in the sun bar; Cancel and Done get their own row there).
  - **Heute** (`dashboard/SiteOverview.tsx`): site mode needs `site.version === 1` and a bed object whose `bedId` exists (`hasPlacedBed`); a map without a placed bed keeps `packBeds`, and so does every garden without a map (the existing E2E tests are unchanged). The overview reuses `SiteDefs`, `SiteObjectShape` (`interactive={false}`) and `SiteImageLayer` rather than `SiteRenderer`, because each bed needs its own link. The plan is fitted to the **objects' bounds** (the image is clipped to them, so a large aerial photo does not shrink the beds), at most 4 px per cm, `maxHeight` 340 / 250 px as before, with 34 px above for pins and 22 px below. The image is the thumbnail (`useSiteImage(ref, { thumb: true })`) at 40 % whatever the map's own opacity, only when loaded, visible and `showSiteImageOnDashboard` is on.
  - **Bed links:** one `<a>` per placed bed **in planner order** (Tab and screen readers follow the planner, not the size) with the shared label (`bedMapLabel` in `mapPins.tsx`, also used by `packBeds` mode and `useSiteBedStatus` through `bedStatusMap`), the bed's rotated bounds as its area, a focus ring (no transition with reduced motion) and the pins in a `foreignObject` above the bounds' top centre (never rotated). Over them lies a pointer-only layer (`aria-hidden`, `tabIndex = -1`, same `href`) with the bounds padded to ≥ 44 × 44 px, sorted by area, largest first, so a small bed's padded rect lies on top; it carries the hover ring and the label as `<title>` (the tooltip). Names are cut by grapheme (`Intl.Segmenter`, code points without it). **Names:** short, upright bed names under the beds in screen space (12 px, room from `PAD_BOTTOM`), cut to the bed's width (at least 56 px) with an ellipsis, in planner order, and left out where one would leave the plan or cover another name, another bed or its pins (`placeNames`). Non-bed objects and the image sit in one `aria-hidden`, `pointer-events-none` group: the background scrolls the page.
  - **Card:** the header link is "Map" (`/map`) in site mode and "Planner" otherwise (short, as the existing header link). The **Create map** hint is not a second header link but a row under the plan (map icon, one sentence, *Create map*, dismiss `IconButton`), shown only for gardens without a map while `siteHintDismissed` is false: two links side by side in a card header did not fit on a phone. Unplaced beds are a wrapped row of `min-h-11` links under the plan ("Not on the map: Topf 2").
  - **Settings:** "Show aerial image on Heute" is a checkbox in *Appearance* (there is no *Display* section). `showSiteImageOnDashboard` is synced (`SETTINGS_KEYS`, a non-boolean value from another version is ignored) and exported/imported (overwrite; a backup without it keeps the current value). `siteHintDismissed` is persisted only: not synced, not exported, not touched by an import. No persist version bump.


### Follow-up "PR 6" (Docker only, optional, before Phase 7): media sync
- **Scope:** §15.3: `backend/src/routes/media.ts` (incl. `POST /api/media/missing`), the `media` table with `last_referenced_at` in `db.ts`, `backend/src/image.ts` (magic bytes + header dimensions, shared logic with the client's `sniffImage`), the tolerant ref extraction and the 30-day GC in `sync.ts`, and the client `uploadMissingMedia` / `fetchMissingMedia` in `useBackendSync.ts` (batched check, 429 backoff).
- **Tests:**
  - backend: PUT then GET round trip; a second PUT with different bytes for the same id returns 200 and GET still returns the **first** bytes; 415 on a wrong type or SVG; 422 on header dimensions over the cap; 413 over 6 MB; a snapshot without the ref marks nothing and the row survives until 30 days later (fake clock), then is deleted; ref extraction survives malformed sites and finds refs in an unknown layout;
  - client: after adopt, a missing ref is fetched and stored; after push, N refs cost one `POST /api/media/missing`, not N `HEAD`s;
  - **upload cache:** a ref confirmed 8 days ago is asked again (TTL); a pull with `savedAt: null` or a `savedAt` older than the cached one clears the cache and the next push re-uploads every referenced image; a 404 on `GET` for a cached id drops that entry; a changed backend URL clears the cache.
- **Risk:** low. It is isolated, and the map already works without it.
- **Decided while implementing PR 6:**
  - **Header checks are a port, not an import.** `backend/src/image.ts` (`sniffImageBytes`) is `sniffBytes` from `src/lib/image.ts` without the EXIF orientation and the alpha flag. The backend cannot import the app: the Docker stage copies `backend/` only and its `tsconfig` has `rootDir: src`. Agreement is a test instead: `src/test/imageParity.test.ts` loads the backend file (which has no imports, so the app's `tsc` and Vitest can) and compares both verdicts on every fixture, every truncation of the first 400 bytes, 300 seeded random byte corruptions per fixture and the size caps. The app's `"more"` (a JPEG frame header past the bytes given) is the server's `"header"`: the server always has the whole body.
  - **Status codes.** `400` for an id that does not match `^site-[0-9a-z]{8,32}(-t)?$`, checked before the body is read (ids name SQLite rows, never paths). `415` when the `Content-Type` is not one of the three image types (SVG, HTML, JSON, none: `express.raw` leaves the body unread), when the bytes are not JPEG/PNG/WebP (SVG, HTML and HEIC included, whatever the header claims) or when the sniffed type differs from the declared one (compared case-insensitively without parameters). `422` for a header that does not parse, a 0 px side, over 20,000 px or 60 MP, or over 3072 px (768 for `-t`). `413` over 6 MiB, and **over 512 KiB for a thumbnail** (stricter than §15.3, the cap the app and the backup import already use). `507` when the new row would pass the total (500 MiB). A new row answers `201`, an existing id `200`, both `{ id, stored }`. The body is validated before the existence check, so an invalid body is refused even for an existing id; the existence check, the total and the insert run in one transaction.
  - **GET** sends the stored type, `Cache-Control: private, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox` (bytes from a client are never a document that can run anything). `HEAD` sends the status only.
  - **Rate limits:** the media routes sit behind the shared `/api/` limiter and the auth like every other route; `PUT` has its own limiter on top (30 per minute), because uploads are the expensive requests. The limiters key by the client: `trust proxy` is `TRUST_PROXY` (default `loopback`, the nginx in the same container), nginx sends `X-Forwarded-For: $proxy_add_x_forwarded_for`, so each device gets its own budget; addresses a client prepends itself are ignored (Express takes the rightmost untrusted entry), and a peer that is not trusted cannot set the key at all (Q12). A thumbnail declaring more than 512 KiB in `Content-Length` is refused before `express.raw` buffers anything.
  - **Hardening:** no `X-Powered-By`; the limiters use `express-rate-limit`'s named export. The media caps live in `backend/src/limits.ts` (no imports), and `imageParity.test.ts` checks them against `IMAGE_LIMITS`.
  - **Body parser errors** (a body over the limit, malformed JSON, an unsupported charset) are answered with their 4xx status and a generic message instead of the 500 the error handler gave them. This also fixes `/api/sync` with a body over 5 MB, which answered 500.
  - **nginx** gets `client_max_body_size 8m` on `/api/`: its default of 1 MB refused every aerial image (and every snapshot over 1 MB, pre-existing). The backend enforces the real limits.
  - **GC:** ref extraction scans every string anywhere in `gardens` (iteratively, depth ≤ 64), which covers `site.image.ref` and any layout a newer app may use, and keeps `ref + "-t"` with each image; nothing in it can throw. The stamps are set in the snapshot's transaction; rows are deleted when both `last_referenced_at` and `created_at` are older than 30 days, at most once per 24 h per process (in memory: a restart runs it at the next sync). The clock is injectable (`createApp({ now })`); `backend/src/app.ts` builds the app without listening, so the tests start it on a free port with a fresh `:memory:` database (`getDb` reopens after `closeDb`, `DB_PATH` is read when the database opens).
  - **Upload cache** (`uploadedMedia`) lives in its own IndexedDB database `gardener-media-sync` (store `state`), not in `gardener-photos`: no version bump, and no non-blob record among the photo keys that GC and export walk. Without IndexedDB it lives in memory. Every pull and push records the server's `savedAt`; `null` or an older value clears the entries, a different backend URL replaces the cache.
  - **Only held ids are asked.** The upload asks the server only about referenced ids this device holds in IndexedDB (it could not upload the others); otherwise a thumbnail missing on both sides would cost a request after every push. A blob only in the native mirror is uploaded once `useSiteImage` has put it back into IndexedDB.
  - **When media run.** After every successful pull (`idle`, `merged`, `adopted`): record `savedAt`, fetch (when the server has a snapshot), then upload; after every successful push: record `savedAt`, upload. Uploading after a pull too means a reset or restored server gets the images back without waiting for an edit; with a warm cache it costs no request. Fetching after an `idle` pull brings images back to a device that lost its IndexedDB while it agrees with the server.
  - **Fetch:** a thumbnail is fetched only with its image (one missing next to a stored image is made locally, §5.1); a thumbnail that cannot be fetched (an error status, rate limited) never costs the image already downloaded. The bytes are sniffed and capped like on the server (the response's `Content-Type` is ignored); a body that fails is dropped. Blobs are stored through `storeSiteImage` (first write wins, native mirror, persistent-storage request, `useSiteImage` re-resolves) and confirmed in the cache; a write IndexedDB refuses leaves the §5.6 banner.
  - **Backoff and failures:** `429` waits `Retry-After` seconds, else 1, 2, 4, 8 s (at least 1 s, at most 60 s), up to 4 retries, then the run stops. A network error, `401`, `5xx` or `507` stops the run until the next pull or push; `400`/`413`/`415`/`422` (and local bytes that fail the check) mark the id as refused for the session and that server (a backend URL change forgets the refusals with the cache). Requests time out (15 s for the batch check, 120 s per image).
  - **No UI blocking:** one media job at a time in a queue (`lib/mediaSync.ts`); push jobs are coalesced per server and use the latest `savedAt`, pull jobs are not; a failing job logs a warning and the queue goes on. The sync outcome never waits for media, and nothing is shown apart from the §5.6 banner.
  - **Auth:** the media routes are behind `GARDENER_TOKEN` like every other route; the app sends what it sends to `/api/sync`.
  - **CI** gains a *Backend Tests* job (`npm ci`, `npm audit`, `npm run typecheck` over the tests too, `npm test`, `npm run build`), which *Build* now needs; the Docker smoke test PUTs a fixture JPEG through nginx, compares the GET byte for byte and expects `415` for an SVG.

### Follow-ups
- **Bed names on small beds (decided).** The editor used to name a bed only from 44 px of screen width, so at a typical whole-garden zoom small beds had none. `mapBedName` (`lib/site.ts`) now names every bed from **20 px** (`MAP_NAME_MIN_PX`, measured at the zoom bucket's scale; the bucket rounds to half octaves, so about 17 to 24 px real): whole when it fits the bed plus 8 px on each side, else cut with an ellipsis between graphemes (`fitName`, shared with the dashboard's `placeNames`, never inside an emoji or an accent). The text stays upright, 12 px, with the halo stroke. Neighbours more than 16 px apart usually do not get touching names (by the glyph-width estimate); the editor does no collision pass (each shape is memoised on its own, §6.4), the full name is in the object's `aria-label`, the inspector and the list. No hover tooltip: the name is not hit-tested (`pointer-events-none`) and the object already has one label. Below 20 px there is no name; zooming in brings it back.
- **The dashboard drew bed names twice (fixed with the above).** `SiteOverview` renders `SiteObjectShape` and places its own names (`placeNames`), so beds of 44 px and more had the shape's full name under the overview's cut one. `SiteObjectShape` takes `names={false}` there.

## 19. Open questions (with recommendations)

1. **Own page or a planner tab?** Recommend an own route `/map` in the Planning group. The planner is bed-centric with its own time bar and bottom sheet, and the map needs a full-height canvas. The two link to each other.
2. **Journal photos in the backup `media` section?** Recommend yes, but as an opt-in checkbox "Include journal photos (N MB)" in a separate small PR after PR 4. Site images are always included.
3. **Media sync in Phase 6 or later?** Recommend directly after PR 5, before Phase 7. It is small, and Phase 7 touches the backend anyway. (Done: PR 6.)
4. **Tombstones for site objects while beds and plantings use a union?** Recommend tombstones (§15.2). The inconsistency is local to the map, documented, and cheap, and resurrected sheds are the more visible bug.
5. **Should the map show planned crops (`?at=` month)?** Recommend not in Phase 6. If wanted, `SiteBedContents` can take a `bedAt()` view later without model changes.
6. **Per-garden `gridCellSizeCm`?** A real map makes mixed cell sizes more visible (a 30 cm herb bed next to a 1 m potato field). Recommend keeping it global for Phase 6 and opening a separate issue. A per-bed `cellSizeCm` would touch metrics, forecasts and the planner and is out of scope.
7. **Multi-select in PR 3?** Recommend shipping PR 3 without it unless it fits in the review budget. The model and actions already support arrays, so adding it later is UI-only.
8. **Shade in placement advice?** Recommend a Phase 6.1 issue for `bedSunHours` (§9.3) once users have entered heights, so the data exists before the logic.
9. **Geo-referencing or tiles?** Recommend no. It needs network access, API keys and licensing, and breaks the offline and static promise. Users import their own screenshot instead.
10. **Printing the map?** Recommend a later "Print map" that reuses `SiteRenderer` with fit-to-page, like `PrintBedLayout`. Not in Phase 6.

### Pre-existing issues found while designing (follow-ups, not part of Phase 6)
11. **Glossary drift in es/fr (pre-existing; done: es *bancal*, fr *planche*, see `docs/GLOSSARY.md`).** es uses "Bancal" (planner, dashboard, starter garden) and "Cantero" (`environment.outdoor_bed` "Cantero exterior", `raised_bed` "Cantero elevado"); fr uses "Planche" and "Parcelle" (`outdoor_bed` "Parcelle extérieure"). Recommend a small i18n PR that settles on Bancal / Planche, adds them to DESIGN_SYSTEM rule 14 and an `i18n.test.ts` guard. The map uses the majority terms meanwhile and does not widen the drift.
12. **One shared rate limiter for all of `/api/` (pre-existing).** 100 requests/min per IP covers sync, health and media alike, so any per-item loop such as `HEAD` per media ref can starve `/api/sync`, and several household devices behind one NAT share the budget. PR 6 avoids the loop (batched `POST /api/media/missing`, §15.3) and fixes the keying: behind the container's nginx every request came from `127.0.0.1`, so all clients shared one budget; now `trust proxy` (`TRUST_PROXY`, default `loopback`) and nginx's `X-Forwarded-For` give each client its own. Still open: a generous limiter for authenticated requests and the strict one only for failed auth.
13. **SHA-256 for refs where available?** Decided no (§3.3): it would make refs depend on the transport (secure context or not). Revisit only if a future feature needs collision resistance; the never-overwrite rule is the guard today.

### Critical files for implementation
- src/types/garden.ts (plus new `src/types/site.ts`)
- src/lib/plantings.ts (`normalizeGardens` step 6, `mergeGarden` → `mergeSite`, `cyrb53` move) and new `src/lib/site.ts`
- src/store/gardenSlice.ts (`addBed` id, `deleteBed`/`restoreBed`/duplicates) and new `src/store/siteSlice.ts`
- src/components/dashboard/GardenMap.tsx (site mode, `mapPins.tsx` extraction)
- src/lib/photoStore.ts, new src/lib/image.ts and src/lib/dataExport.ts / dataImport.ts (source-derived refs, first write wins, header checks, backup `media`, async export/import and its four callers)
- src/components/layout/AppShell.tsx, QuickAdd.tsx, quickActions.ts (layout escape, FAB on `/map`), src/lib/native.ts (back behaviour the URL state relies on)
- src/store/settingsSlice.ts and src/store/index.ts `PERSISTED_KEYS` (two new settings)
- Also relevant: src/lib/sunlight.ts, src/hooks/useUndo.ts, src/hooks/useBackendSync.ts, src/components/planner/PlannerDialogs.tsx (`BedDialog`), src/components/planner/GardenPlanner.tsx (delete-bed undo l.488–492, sensors l.468), backend/src/routes/sync.ts, backend/src/index.ts (shared rate limiter)

