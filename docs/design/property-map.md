# Design: property map (issue #125 item 1, roadmap Phase 6)

Status: proposal · Base: the seasonal-planning stack through #137 (`feat/season-analytics`, HEAD `51fcfa3`, persist v7, export v2) plus the units/currency PR #129 · Assumes merged first: Phase 2 (#129) and Phase 3 PR 1–2 (#130, #131: `normalizeGardens`, `mergeGarden`, `guardUndo`/`syncEpoch`) · Target file: `docs/design/property-map.md`

## 0. Where things stand (what I read)

- **Bed geometry** (`src/types/garden.ts`): `Bed.width`/`height` count **cells**. The real size is `width × gridCellSizeCm`, and `gridCellSizeCm` is **one global setting** (`settingsSlice`, default 30, synced and exported in `settings`). It is not a per-garden or per-bed value.
- **`Bed.x` / `Bed.y` are not positions.** No reader uses them except as an order:
  - `GardenPlanner.tsx` l.562 `addBed(..., { x: 0, y: beds.length })`;
  - `gardenSlice.duplicateBed` l.375 `y: g.beds.length`;
  - `sharing.ts` l.67 `x: 0`;
  - `GardenMap.packBeds` says so in its comment ("`bed.x/y` is only their order").
  - Exception: `dashboard/starterGarden.ts` writes cell coordinates that look real (`(0,0)` 4×6 and `(0,7)` 2×2). Bed order in every view is the **array order**.
- **Dashboard map** (`components/dashboard/GardenMap.tsx`, 268 lines):
  - `packBeds()` places beds in shelf rows with one cell size `u` (6–30 px) for all of them.
  - It draws icons from 18 px per cell and family-colour dots below that. Pins are harvest/task/frost (`useFrostRisk`, `taskGroup`).
  - Each bed is a `<Link to="/planner?bed=<id>">` with a full aria-label. DESIGN_SYSTEM §"Garden map" documents it.
- **Photos** (`lib/photoStore.ts`):
  - IndexedDB `gardener-photos/photos` holds blobs under `photo:<Date.now36>-<counter36>` refs.
  - Those ids are **only unique per device**: two devices can produce the same ref for different blobs.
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
  - There is **no media/blob route**.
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
| Rendering | **SVG**, `viewBox` in cm. Pan and zoom by an imperatively updated root transform. No canvas, no new dependency. |
| Drag | dnd-kit `useDraggable` for moving (same sensors as the planner). Plain pointer capture for rotate and resize handles and for vertex editing. |
| Aerial image | Downscaled to ≤ 3072 px on the long edge, JPEG 0.82, stored in the existing photo IndexedDB under a **content-addressed** ref `photo:site-<hash>`. |
| Image in backups | Yes. An additive `data.media[]` section (base64) holds site images. `EXPORT_VERSION` stays 2. |
| Image in sync | Not in the snapshot (5 MB limit). Content-addressed `/api/media/:id` routes come in a Docker-only follow-up PR. Until then another device shows a "pick the same file" placeholder that restores silently when `sourceHash` matches. |
| Merge | Per object, newer `updatedAt` wins, local wins a tie. **Tombstones** for deleted objects. Bed objects get deterministic ids `so-bed-<bedId>`. |
| Dashboard | `GardenMap` renders a read-only `SiteRenderer` when the garden has a map with at least one placed bed, otherwise `packBeds` as today. |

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
  /** Height above ground, for shadows (§9). Optional; defaults per kind in DEFAULT_HEIGHT_CM. */
  heightAboveGroundCm?: number;
}

export interface SiteRoundObject extends SiteObjectBase {
  kind: "pot" | "tree" | "shrub";
  diameterCm: number;        // pot rim / crown diameter
  heightAboveGroundCm?: number;
  /** Optional catalog/custom plant (e.g. apple); free text otherwise in `name`. */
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
  /** "photo:site-<hash>": IndexedDB key; hash = hashBytes(processed blob) (§5.3). */
  ref: string;
  /** hashBytes(original file): lets another device re-pick the same file (§5.6). */
  sourceHash: string;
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

`DEFAULT_HEIGHT_CM`: building 600, greenhouse 250, tree 400, shrub 150, fence 150, pot 40.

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
export function rotateAboutCentre(o: SiteObject, deg: number, ctx: SiteCtx): Pick<SiteObject, "x" | "y" | "rotationDeg">
export function resizeRect(o: SiteRectObject, handle: Corner, worldPt: SitePoint, opts: { keepRatio: boolean }): SiteRectObject
export function snapValue(v: number, stepCm: number): number              // round(v / step) × step, then 0.1 cm
export function snapToEdges(moving: Rect, others: Rect[], tolCm: number): { dx: number; dy: number; guides: Guide[] }
export function snapAngle(deg: number, step = 15): number
export function nearestInDirection(fromId: string, dir: "up" | "down" | "left" | "right", site: SiteLayer, ctx: SiteCtx): string | null
export function autoLayoutBeds(beds: Bed[], gridCellSizeCm: number, origin: SitePoint): SiteBedObject[]
export function initialSite(garden: Garden, gridCellSizeCm: number, now: string): SiteLayer
export function cloneSite(site: SiteLayer, bedIdMap: Map<string, string>, now: string): SiteLayer
export function sanitizeSite(input: unknown, garden: Garden): SiteLayer | undefined
export function mergeSite(local: SiteLayer | undefined, remote: SiteLayer | undefined, liveBedIds: Set<string>): SiteLayer | undefined
export function siteImageRefs(gardens: Garden[]): Set<string>
export function calibrate(a: SitePoint, b: SitePoint, distanceCm: number): number | null // cmPerPx or null when |ab| < 20 px
export function siteObjectLabel(o: SiteObject, ctx: SiteCtx, fmt: Formatter, t: TFunction): string
```

`initialSite` decides where beds start out:
1. If every bed's `x, y` read as **cell coordinates** gives rectangles that do not overlap (the starter garden: `(0,0)` 4×6, `(0,7)` 2×2), they are used, times `gridCellSizeCm`.
2. Otherwise `autoLayoutBeds` shelf-packs them in planner order: 50 cm aisles, rows ≤ 12 m wide. This is `packBeds`'s idea in centimetres.

The result is deterministic. The ordinal pattern (`x = 0`, `y = index`) always overlaps for beds taller than one cell, so it falls back to packing as intended.

Hashes move from `plantings.ts` into a new `src/lib/hash.ts`: `cyrb53(str, seed)` (unchanged) and `hashBytes(bytes: Uint8Array): string`. `hashBytes` runs cyrb53 over bytes with two seeds, gives 106 bits and returns 21 base36 chars. It uses no `crypto.subtle`, because that needs a secure context and the Docker image over LAN HTTP is not one.

### 3.4 Store actions (new `src/store/siteSlice.ts`, actions only, operating on `gardens`)

```ts
export interface SiteSlice {
  initSite: (gardenId: string) => void;                       // initialSite(); no-op if site exists
  deleteSite: (gardenId: string) => SiteLayer | undefined;    // returns it for undo
  restoreSite: (gardenId: string, site: SiteLayer) => void;
  addSiteObject: (gardenId: string, obj: NewSiteObject) => string;
  updateSiteObject: (gardenId: string, id: string, patch: SiteObjectPatch) => void;
  /** One write for a whole gesture (drag end, keyboard drop, multi-move). */
  moveSiteObjects: (gardenId: string, moves: Array<{ id: string; x: number; y: number; rotationDeg?: number }>) => void;
  removeSiteObjects: (gardenId: string, ids: string[]) => SiteObject[]; // writes tombstones
  /** Undo: puts objects back by id (replacing), lifts their tombstones, removes `dropIds`. */
  restoreSiteObjects: (gardenId: string, objects: SiteObject[], dropIds?: string[]) => void;
  placeBed: (gardenId: string, bedId: string, at: SitePoint) => void; // id so-bed-<bedId>
  updateSiteSettings: (gardenId: string, patch: Partial<Pick<SiteLayer, "northDeg" | "snapStepCm" | "snap" | "boundsCm">>) => void;
  setSiteImage: (gardenId: string, image: SiteImage | null) => void;
  updateSiteImage: (gardenId: string, patch: Partial<Omit<SiteImage, "ref" | "sourceHash">>) => void;
}
```

- Every action stamps `updatedAt` (object, site or `imageUpdatedAt`) and `garden.updatedAt`, and rounds coordinates (0.1 cm, 0.1°).
- Actions return the state unchanged when nothing changed, the same pattern as `updateBedIn`.

Integration with `gardenSlice`:
- `addBed` returns the new bed id (`=> string`, compatible with today's callers).
- `deleteBed` removes the `so-bed-<bedId>` object in the same `set`. No tombstone is needed: the bed itself is gone.
- `restoreBed(gardenId, bed, index, placement?)` re-inserts the placement **insert-only**, only when no object for that bed exists. It therefore stays unguarded like today (`useUndo.ts` doc).
- `GardenPlanner` l.488–492 captures the placement before deleting.
- `duplicateBed` places the copy beside the original (`x + footprint.width + 50`, same `y` and rotation) when the original is placed.
- `duplicateGarden` uses `cloneSite` with the old→new bed id map. The image ref is shared, which is safe because it is content-addressed.
- `replaceGarden` and `restoreGarden` carry `site` along. They spread the garden already.

## 4. Coordinate system and units

- **World:** centimetres, origin at the plan's top-left, `x` right, `y` down, so SVG user units equal cm. Values are clamped to ±200,000 cm (a 2 km square), which is enough for a 10 ha smallholding with margin.
- **North:** `site.northDeg` is the clockwise angle from screen-up to true north. The "Set north" tool drags a compass needle or takes a number (0–359°). New maps start at 0 with the hint "Most aerial images are north-up".
- **Precision:** positions and sizes are stored at 0.1 cm and angles at 0.1°.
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
1. "Add aerial image" opens `<input type="file" accept="image/jpeg,image/png,image/webp">`. The journal already relies on this, and it works in the Capacitor WebView: gallery or camera.
2. Limits: reject files over 40 MB or over 60 MP (from `createImageBitmap` dimensions) with a toast. Decoding larger images crashes low-end Android WebViews and iOS (16.7 MP canvas limit).
3. Downscale to ≤ **3072 px** on the long edge and encode JPEG at quality 0.82. PNG input stays PNG only when it has transparency and the result is under 3 MB.
   - Typical result: 0.8–1.8 MB.
   - At 3072 px, a 300 m wide property gets about 10 cm/px; the 2 km cap gets about 65 cm/px. Both are fine for a plan.
4. The shared helper moves out of `GardenJournal.tsx` into new `src/lib/image.ts`:
   - `resizeImage(file, maxW, maxH, quality, opts?: { keepPng?: boolean })` uses `createImageBitmap(file, { imageOrientation: "from-image" })` (EXIF rotation) with `resizeWidth`/`resizeHeight` where supported, and falls back to a two-step canvas downscale (Safari).
   - The journal switches to it unchanged.
5. `sourceHash = hashBytes(original)`, `ref = "photo:site-" + hashBytes(processed)`, stored with `putPhotoWithId(ref, blob)`: a new `photoStore.ts` export, an idempotent `put`.
   - Content addressing makes the same image on two devices the same key, and avoids the device-local id collision of `nextId()`.
   - It reuses the existing DB and store: no IndexedDB version bump, and `resolvePhotoSrc`/`getPhoto` work as they are.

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
| Input file | ≤ 40 MB, ≤ 60 MP |
| Stored blob | ≤ 3072 px long edge, typically ≤ 2 MB; hard cap 6 MB (else re-encode at 0.7) |
| Images per garden | 1 (replacing deletes nothing at once; §5.5 GC) |
| localStorage cost | ~350 B of metadata in `site.image` |

### 5.5 Lifecycle and garbage collection
- Replacing or removing an image only changes `site.image` (an undo toast puts the old metadata back). The blob is **not** deleted right away, because undo toasts and the other device may still need it.
- `gcSiteImages()` (new, in `lib/photoStore.ts`) runs once per app start after hydration, idle-scheduled. It deletes `photo:site-*` keys that no garden references (`siteImageRefs(state.gardens)`).
  - Journal refs (`photo:<id>` without the `site-` prefix) are never touched.
  - Undo toasts do not survive a reload, so start-up GC is safe.
- `deleteGarden` therefore needs no blob handling.

### 5.6 Image missing on this device
- `useSiteImage(site.image)` resolves the ref to an object URL (same pattern as `useResolvedPhoto`) and reports `"loading" | "ready" | "missing"`.
- When the image is missing:
  - The image's rectangle shows as a hatched placeholder at its calibrated size, so objects still line up with the frame.
  - A banner says "The aerial image is not on this device", with the actions *Choose image* and *Remove image*.
  - *Choose image*: if `hashBytes(file) === sourceHash`, the file is processed and stored, and its new `ref` is written with calibration and placement kept, without asking. Otherwise a confirm offers to keep the placement or recalibrate.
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
- **During a gesture** the matrix is written straight to the `<g>`'s `transform` attribute in `requestAnimationFrame`, with **no React render**. The new `view` goes into React state only at gesture end (120 ms debounce for wheel). React then re-renders LOD-dependent parts once: labels, handle sizes and icon versus dot.
- **Gestures:**
  - wheel with `ctrlKey` (trackpad pinch, Ctrl+wheel) zooms about the cursor; a plain wheel pans;
  - one pointer on the background pans;
  - two pointers pinch-zoom about their midpoint and pan with it;
  - double-tap or double-click zooms in ×2;
  - `+` / `−` / `0` (fit) keys work when the canvas has focus;
  - visible `IconButton`s Zoom in / Zoom out / Fit, each with an `aria-label`, so nobody depends on pinch.
- **Zoom range:** from "fit `siteBounds` + 10%" ÷ 4 up to 4 px/cm (a 30 cm cell = 120 px).
- **Touch:** the editor SVG sets `touch-action: none`, so the browser does not scroll or zoom the page underneath. The map page is a full-height layout, so nothing needs page scroll inside it. The dashboard overview is **not** interactive (no gestures, normal scrolling); a tap opens the map.
- **Capacitor:** pointer events cover Android and iOS WebViews. The Android back button closes the inspector or the current mode first (the existing `lib/native.ts` back handling through `Modal`/sheet). No native plugin is needed.

### 6.4 Level of detail and performance (target: 200 objects, 1,200 crop cells, 60 fps pan on a mid-range phone)
- Beds:
  - crops as **plant icons** from 18 px per cell (same threshold as `GardenMap`);
  - family-colour dots from 5 px;
  - an untextured soil rect below that.
- Plant icons are emitted once per plant as `<symbol id="pi-<plantId>">` in `<defs>` and drawn with `<use href>`, so 1,200 icons cost 1,200 light nodes, not 1,200 SVG strings.
- Strokes use `vector-effect="non-scaling-stroke"`. Labels are counter-scaled (`font-size = 12 / s`) and hidden below the size at which they would collide (label LOD bucket).
- The soil texture is one `<pattern>`, and there are no SVG filters or drop shadows, which are expensive on Android.
- **Drag preview** lives in local state (`preview: Map<id, Pose>`) and renders only the dragged objects. The store gets **one write per gesture**, because every store `set` re-serialises the whole persisted state (about 1 MB for heavy users) through `safeLocalStorage`.
- Test (§18 PR 2): a render counter shows that panning and zooming do not re-render `SiteObjectShape`, and that dragging one object re-renders only that object.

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
- Toolbar items: **Add** (`ui/Menu` with the 11 kinds and their icons), **Select/Pan** (mobile toggle), **Snap** toggle plus step, **Layers** (image, sun, labels), **Undo**, **Map | List** (`SegmentedControl`).
- Adding a point or round kind places it at the viewport centre, selected, so it can be dragged at once. A bed opens `BedDialog` first, then places the new bed at the centre.
- Line kinds enter **Draw mode**:
  - a tap or click adds a vertex (snapped);
  - a live segment follows the pointer;
  - *Done* (button or Enter, at least 2 points) finishes; *Cancel* (button or Esc) aborts;
  - "Close shape" for fences when the last point lands within 20 px of the first.

### 7.2 Moving (dnd-kit)
- `DndContext` inside `SiteCanvas` with the planner's sensors:
  - `MouseSensor { distance: 4 }`;
  - `TouchSensor { delay: 180, tolerance: 8 }`. A quick one-finger swipe on an object pans the map because the drag never activates, and a long press drags. That resolves the pan/drag conflict;
  - `KeyboardSensor` with `keyboardCodes: { start: ["Space"], end: ["Space", "Enter"], cancel: ["Escape"] }` and a custom `coordinateGetter` (§8).
- Each object `<g>` uses `useDraggable({ id, disabled: locked })`. `setNodeRef` takes the SVG element, cast.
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
  - kind-specific fields: plant (`PlantCombobox`, optional) for tree/shrub/pot, water kind (`Select`), capacity (`UnitInput unit="l"`), `heightAboveGroundCm` (`UnitInput unit="m"`, optional, hint "for shadows");
  - notes; lock toggle; *Bring to front* / *Send to back*;
  - Delete (`variant="danger-ghost"`, left in the footer).
- **Pot → bed:** "Plan crops here" turns a pot into a 1×1 `container` bed at the same centre. It creates the bed with `containerConfig.volumeLiters` estimated from the diameter, swaps the object (one undo entry), and leaves the planner to do the rest.

### 7.6 Undo
- `SiteMapPage` owns one `useUndo()` stack (max 20, every entry guarded by `guardUndo`/`syncEpoch`).
- Each committed gesture or edit pushes `{ label, undo: () => restoreSiteObjects(gid, before, createdIds) }`:
  - `before` = the affected objects as they were (deep copies);
  - `createdIds` = objects the action added;
  - settings and image edits snapshot `site` scalars and `image` and undo with `updateSiteSettings` / `setSiteImage`.
- Keyboard: Ctrl/Cmd+Z on the page (as `GardenPlanner` l.230), ignored while typing in a field.
- Deleting shows a toast with Undo through `guardUndo` (rule 7: no confirm for single objects; **confirm** for "Delete map" and "Remove image").
- Removing a bed from the map ("Unplace") only removes the placement, never the bed, and its toast says so. Deleting the bed itself stays a planner action.

## 8. Accessibility

- **Tab stops in the editor:** toolbar → canvas background (`tabIndex=0`, `role="application"` with `aria-roledescription` "map editor" and an `aria-label` "Property map · Garden name · 23 objects") → the objects group (**one roving tab stop**: the selected object, else the first in reading order) → zoom controls → Map | List.
- **Canvas background keys:** arrows pan by 10% of the viewport, `+`/`−`/`0` zoom and fit.
- **Object keys (not picked up):**
  - arrow keys move **focus** to the nearest object in that direction (`nearestInDirection`);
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
  - **shadow footprints** for every object with `heightAboveGroundCm`: the convex hull of the footprint polygon and the same polygon moved by the shadow offset. Rects and circles are convex, so this is exact for buildings, greenhouses and pots; trees and shrubs count as cylinders, an accepted approximation. Fences use a buffered line. Drawn as `gray-900/15`, under the beds' crops and over the soil.
- Polar day or night: text "The sun does not set" / "The sun does not rise", and no slider.

New functions in `lib/sunlight.ts` (pure, unit-tested):

```ts
export interface SunSample { time: Date; azimuthDeg: number; altitudeDeg: number } // azimuth from north, clockwise
export function getSunPath(date: Date, lat: number, lon: number, stepMinutes = 15): SunSample[]   // sunrise..sunset
/** Unit vector in site coordinates (x right, y down) pointing TOWARDS azimuth `azDeg` given the map's north. */
export function siteDirection(azDeg: number, northDeg: number): { x: number; y: number }
// = { x: sin(θ), y: −cos(θ) } with θ = (northDeg + azDeg) in radians
/** Where the shadow of a point at `heightCm` falls; null when altitude ≤ 2° (length capped at 50 × height). */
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
   - `garden.site` with at least one placed bed → `<SiteRenderer interactive={false} fit="contain" maxHeight={narrow ? 340 : 250}>`;
   - otherwise `packBeds`, unchanged.
2. Shared code moves out of `GardenMap.tsx` into `dashboard/mapPins.tsx`: `useBedStatus(garden, now, harvestReady, frost)` (today's `status` memo), `Pin`, `PIN_ORDER`, and the aria-label builder. Both modes use them, so pins, legend and labels stay identical.
3. In site mode:
   - pins sit above each bed's **rotated AABB** top centre in screen space and never rotate;
   - each bed is an SVG `<a href="#/planner?bed=…">` with the same aria-label;
   - non-bed objects are `aria-hidden` decoration;
   - the image shows at 40% opacity, with a setting "Show aerial image on Heute" (default on);
   - unplaced beds are listed under the plan as small links ("Not on the map: Kräuter, Topf 2").
4. Card header: "Open map" (`/map`) in site mode, "Open planner" otherwise, plus a secondary "Create map" link for gardens with beds but no map. It is dismissible: `dismissedHints` already exists in the settings slice, if not a one-key addition to `PERSISTED_KEYS`.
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
| fruit tree | Obstbaum | Fruit tree | Frutal | Arbre fruitier | Fruktträd |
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

- Bed, greenhouse and path reuse the existing planner terms (es "Bancal", fr "Planche"/"Serre"/"Allée", sv "Bädd"/"Växthus"/"Gång").
- French uses *vous*, German and Swedish *du*, Spanish *tú*.

## 13. Persistence and migration

- **No persist version bump.** `site` is an optional field inside `gardens`, so `PERSISTED_KEYS` is unchanged and existing states have no map, which is the correct state.
- **Older builds** (before Phase 6) on the same or another device:
  - Their garden writes spread the garden (`{ ...g, beds }`), so `site` survives their edits.
  - Their `deleteBed` leaves an orphan bed object. It is ignored when rendering (`objectShape` returns `null`) and pruned by `sanitizeSite` on the next normalise or merge.
  - Their `duplicateGarden` JSON-clones `site` with the old bed ids. The copy's bed objects are orphans and get pruned, so the copy has a map without beds placed. Accepted for the transition.
  - **Known gap:** an older build's both-changed sync keeps its local garden fields (`{ ...local }`) and drops a remote `site`; if it then pushes and this device later adopts, the map is lost. This is documented in the release notes ("update all devices before using the map"). It is the same transition trade-off the seasonal-planning design accepted for older builds.
- **`normalizeGardens` step 6** (new, after step 5): `garden.site = sanitizeSite(garden.site, garden)` for every garden. It runs on import, sync, template import, `restoreBed`/`restoreGarden` and in `migrate`. Rules:
  - not an object, or `version !== 1` → `site` removed. Higher versions are kept verbatim and the map shows "made with a newer version, update to edit", read-only, for forward compatibility;
  - objects: unknown `kind` dropped; `id` a string ≤ 128 chars, else regenerated deterministically as `so-${hash(index|kind|x|y)}`; duplicate ids keep the first;
  - numbers finite and clamped (±200,000 cm, sizes 10–100,000 cm, `rotationDeg` mod 360, `z` an integer within ±10⁶), rounded to 0.1;
  - strings truncated (name 100, notes 2,000, label text 200), and dates checked as ISO with EPOCH as the fallback;
  - bed objects: `bedId` must exist in this garden, else dropped; id forced to `so-bed-<bedId>`; at most one per bed (the newer `updatedAt` wins, then the smaller id);
  - lines: 2–500 points of finite numbers;
  - caps: ≤ 500 objects (labels dropped first, then the oldest `updatedAt`), ≤ 5,000 points per site, ≤ 256 tombstones (oldest dropped);
  - `image`: `ref` must match `^photo:site-[0-9a-z]{8,32}$`, `mime` in the enum, `cmPerPx` null or within 0.1–500, `opacity` clamped to 0.2–1; otherwise the image is set to `null`;
  - unknown extra fields on valid objects are kept (forward compatibility), bounded by the size caps;
  - deterministic and idempotent: `sanitizeSite(sanitizeSite(x)) ≡ sanitizeSite(x)`.

## 14. Export and import

- **Gardens:** `site` is inside each garden, so `buildExportData` needs no change for it. `EXPORT_VERSION` stays **2** (additive): older builds importing a new backup ignore `site` and keep everything else.
- **Media (new optional section):**

```ts
// GardenerExport.data
media?: Array<{
  ref: string;          // "photo:site-<hash>"
  mime: "image/jpeg" | "image/png" | "image/webp";
  sourceHash: string;
  data: string;         // base64 of the stored (downscaled) blob
}>;
```

- `exportAllData` becomes `async`: it collects `siteImageRefs(state.gardens)`, reads the blobs with `getPhoto`, and base64-encodes them in chunks to avoid call-stack limits on 2 MB strings. A missing blob is skipped and counted. The download file grows by about 1.35 × the blob size, typically 1–3 MB per mapped garden with an image.
- DataManagement shows "Includes 1 aerial image (1.4 MB)". Site images are **always included**: a map without its image is a poor restore, and there is one image per garden.
- Journal photos stay excluded for now. The same section is the place to add them later, opt-in because of size (§19 Q2).
- **Import** (`importAllData`, both modes):
  - Validate each media item:
    - `ref` regex;
    - `mime` in the enum;
    - `data` ≤ 8.5 M base64 chars (6 MB);
    - magic bytes JPEG `FF D8 FF`, PNG `89 50 4E 47`, WebP `RIFF….WEBP`;
    - `hashBytes(decoded) === ref` hash (integrity, and it stops a crafted ref from overwriting another key);
    - `createImageBitmap(blob)` succeeds.
  - Then `putPhotoWithId(ref, blob)`. Invalid items are skipped and reported in `ImportResult.stats.mediaSkipped`, never thrown.
  - Media writes are idempotent (content-addressed), so merge and overwrite behave the same.
  - **Overwrite** replaces gardens, sites included, and does not delete existing blobs: start-up GC (§5.5) reclaims unreferenced ones.
  - **Merge** goes through `mergeGardenStates` → `mergeGarden` → `mergeSite` (§15).
  - The import runs media writes **before** the store `set`, so the map never renders a ref whose blob is still being written.
- **CLAUDE.md "Adding a new data type to export/import"** is followed: `GardenerExport`, `buildExportData`, `ImportResult.stats` (`media`, `mediaSkipped`), both import paths, `makeExport()` in `src/test/dataExportImport.test.ts`.
- `sharing.ts` templates (sharing a bed layout) **exclude** `site`. A template is a planting layout, not a property.

## 15. Backend sync and merge semantics

### 15.1 Snapshot
- `site` travels inside `gardens` in the snapshot. The backend Zod schema is `.loose()`, so **no backend change** is needed for it.
- Server disk use is 2× the site size (snapshot plus the `gardens` table), which is irrelevant at ≤ 150 KB.
- `applySnapshot` already normalises remote gardens in both modes; step 6 sanitises remote sites.

### 15.2 Merge (`mergeSite`, called from `mergeGarden`)
`mergeGarden` changes from `{ ...local, beds }` to `{ ...local, beds, site: mergeSite(local.site, remote.site, new Set(mergedBeds.map(b => b.id))) }`. That is the only change to the existing merge.

```
mergeSite(local, remote, liveBedIds):
  one side undefined → the other side (sanitised against liveBedIds)
  scalars (northDeg, snapStepCm, snap, boundsCm): side with newer site.updatedAt; tie → local
  image: side with newer imageUpdatedAt (null = removed); tie → local
  removed: union, per id the later timestamp; capped at 256 newest
  objects: union by id
    both sides → newer updatedAt wins; tie → local
    then drop every object whose removed[id] ≥ object.updatedAt
         (an object re-created or edited after the delete survives)
    drop bed objects whose bedId ∉ liveBedIds
  result sorted by (z, id), sanitised
```

- **Why tombstones here when beds and plantings use a plain union:** deleting a shed and seeing it come back after a both-changed sync is confusing, and the cost is about 60 B per deletion, capped. Beds keep their documented union behaviour; a bed that comes back brings its placement along.
- **Deterministic bed-object ids** (`so-bed-<bedId>`): two devices that place the same bed independently produce the same id, so LWW picks one placement, with no duplicate and no special case.
- **Deterministic:** no random ids are drawn in `mergeSite` or `sanitizeSite`. Two devices merging the same pair of states produce deep-equal sites (tested).
- Undo after a sync adopt or merge stays guarded by `syncEpoch`.

### 15.3 Media sync (follow-up PR, Docker only, §18 "PR 6")
- New `backend/src/routes/media.ts` behind the existing auth and rate limiter:
  - `HEAD /api/media/:id` → 200 or 404;
  - `GET /api/media/:id` → the bytes with their stored `Content-Type`, `Cache-Control: private, max-age=31536000, immutable`;
  - `PUT /api/media/:id` with `express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "6mb" })`.
- `:id` matches `^site-[0-9a-z]{8,32}$`. The server recomputes `hashBytes(body)` (`backend/src/hash.ts`, the same cyrb53 code) and returns 422 on a mismatch, sniffs magic bytes, and enforces a total media cap of 500 MB (507 when full).
- New table `media(id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL)`.
- **GC:** after each `POST /api/sync` (in the same transaction) `DELETE FROM media WHERE id NOT IN (refs in the new snapshot)`. The client pushes the snapshot first and then the media it references, so a fresh upload is never collected.
- **Client:**
  - after a successful push, `uploadMissingMedia()` sends a `HEAD` per referenced ref and a `PUT` on 404;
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
| Tombstone | 60 |
| Site header + image metadata | 450 |

| | Typical: 10 beds, 12 other objects, 3 lines × 10 points | Heavy: 60 beds, 110 others, 30 lines × 60 points, 256 tombstones |
|---|---|---|
| Per garden | 10×150 + 12×200 + 3×310 + 450 ≈ **5.3 KB** | 9 + 22 + 30.3 + 15.4 + 0.5 ≈ **77 KB** |
| Hard cap (500 objects, 5,000 points, 256 tombstones) | | ≈ 100 + 70 + 15 ≈ **185 KB** worst case |

- Measured in UTF-8 bytes, the stricter of the localStorage quota (UTF-16 code units) and `express.json`'s 5 MB limit, as in seasonal planning §5.4.
- Together with the 10-year heavy gardens figure from seasonal planning (≈ 1.15 MB), the heavy site adds under 7%. Image bytes never touch localStorage.
- **Test:** `src/test/sizeBudget.test.ts` gains a deterministic heavy site fixture with umlauts in names, asserting ≤ 100 KB per garden, and a capped worst case at ≤ 200 KB after `sanitizeSite`.

## 17. Edge cases

| Case | Behaviour |
|---|---|
| Bed deleted in the planner | `deleteBed` removes its placement in the same write. The planner's undo toast (`restoreBed`, insert-only) puts both back. |
| Bed deleted by an older build or a merge | The orphan object is not rendered or listed, and is pruned at the next normalise or merge. |
| Bed resized in the planner | The footprint is derived and grows right/down in the bed's frame from its top-left corner. Overlaps are allowed and nothing is moved automatically. A bed overlapping another bed gets an info chip in the inspector ("Overlaps Kräuter"), never a block. |
| `gridCellSizeCm` changed in Settings | Every bed footprint rescales about its corner. Settings shows the hint "Bed sizes on the map change too" when the garden has a map. |
| Bed duplicated | The copy is placed next to the original when the original is placed, otherwise it is unplaced (tray). |
| Garden duplicated | `cloneSite` remaps bed ids and gives non-bed objects fresh `so-` ids. The image ref is shared (content-addressed). |
| Garden deleted | The site goes with it, and the blob is GC'd at the next start if nothing references it. `restoreGarden` brings the site back with the garden; the blob still exists because GC only runs at start-up. |
| Garden without a map | `/map` shows `EmptyState` "Draw your property" with the primary *Create map* (`initSite`, beds auto-placed) and the secondary *Start from aerial image*. The dashboard uses `packBeds`. |
| Garden with no beds | *Create map* works and creates an empty site; the tray is hidden. |
| Very large property | Coordinates are clamped to 2 km; the zoom range adapts to `siteBounds`. The image keeps the 3072 px cap (coarser per px, documented). Labels and crop icons LOD out, and beds fall back to plain rects at low zoom. |
| Tiny objects at low zoom | The hit area is at least 44 px in screen space (an invisible enlarged hit shape), and selection is always possible through the list view. |
| Image missing on another device | §5.6: a placeholder at the calibrated size, re-pick by `sourceHash`, and auto-fetch with the media follow-up. |
| IndexedDB unavailable or evicted (private mode, Safari's 7-day eviction for non-installed web apps) | `putPhotoWithId` fails → toast "The image could not be stored on this device"; the map works without an image; a later load shows the §5.6 banner. |
| Calibration nonsense | Points < 20 px apart, a distance ≤ 0, or `cmPerPx` outside 0.1–500 → inline error, nothing saved. |
| Uncalibrated image | Shown at 1 cm/px with a persistent warning chip "Not to scale: calibrate". Sun shadows are hidden until it is calibrated. |
| Location not set | The sun layer is disabled with a link to Settings. |
| Southern hemisphere or polar | SunCalc handles the arc; midsummer/midwinter swap; a polar day or night shows text only. |
| Planner time view (`?at=`) | The map always shows current crops; "Show on map" from a planned month opens the map at Now. |
| Locked objects | Not draggable and no handles; editable in the inspector; keyboard pick-up announces "Locked". |
| Undo after a sync adopt | `guardUndo` → toast `planner.undoStale` (shared key). |
| Map from a newer build (`site.version > 1`) | Kept verbatim and read-only, with the banner "Made with a newer version". |
| Very many objects in the list view | Grouped by kind with collapsible groups. 500 rows are fine without virtualisation. |

## 18. Implementation plan (independently mergeable PRs)

All PRs assume Phase 2 (#129) and seasonal planning PR 1–2 (#130, #131) are merged. Each PR keeps lint, type check, unit tests, build and E2E green, and adds translations in all five locales.

### PR 1: site model, pure geometry, store actions, merge and export (no UI)
- **Scope:**
  - `types/site.ts`; `Garden.site?`; `Bed.x/y` JSDoc.
  - `lib/hash.ts` (move `cyrb53`, add `hashBytes`; `plantings.ts` imports it unchanged).
  - `lib/site.ts`: everything in §3.3 except image processing.
  - `store/siteSlice.ts` wired into `store/index.ts`.
  - `gardenSlice`: `addBed` returns the id, `deleteBed` drops the placement, `restoreBed(…, placement?)`, `duplicateBed`/`duplicateGarden` handle the site.
  - `normalizeGardens` step 6 (`sanitizeSite`); `mergeGarden` calls `mergeSite`.
  - `photoStore.putPhotoWithId` (no caller yet).
- **Files:** `src/types/site.ts` (new), `src/types/garden.ts`, `src/lib/site.ts` (new), `src/lib/hash.ts` (new), `src/lib/plantings.ts`, `src/store/siteSlice.ts` (new), `src/store/gardenSlice.ts`, `src/store/index.ts`, `src/lib/photoStore.ts`, `src/components/planner/GardenPlanner.tsx` (delete-bed undo passes the placement).
- **Tests:**
  - New `src/test/site.test.ts`:
    - `bedFootprintCm`, `objectBounds` for rotated rects, circles and lines;
    - `rotateAboutCentre` keeps the centre (property test over random poses);
    - `snapValue` has no imperial drift over 1,000 steps;
    - `snapToEdges` tolerance and guides;
    - `nearestInDirection`;
    - `initialSite` uses the starter garden's cell coordinates and packs the ordinal pattern;
    - `calibrate` bounds.
  - `sanitizeSite`: hostile shapes (non-arrays, `__proto__` keys, NaN/Infinity, 10k objects, 100k points, unknown kinds, orphan beds, duplicate bed objects, bad image refs) → sanitised, no throw, idempotent.
  - `mergeSite`:
    - LWW per object, local wins a tie;
    - tombstone beats an older edit and loses to a newer one;
    - the same bed placed on two devices → one object;
    - an orphan pruned after the bed union;
    - **two simulated devices** produce deep-equal results;
    - no random id is drawn (spy).
  - `store.test.ts`: every site action stamps `updatedAt` and rounds; `deleteBed` → `restoreBed` restores the placement (insert-only: no duplicate when a placement exists); `duplicateGarden` remaps bed ids.
  - `dataExportImport.test.ts`: v2 round trip with `site`; merge import merges sites per object.
  - `sync.test.ts`: both-changed merge keeps both sides' new objects; an older-client snapshot without `site` merged → the local site is kept.
  - `sizeBudget.test.ts`: the §16 fixtures.
- **Risk:** low. No UI. `mergeGarden` gains a field; the existing merge tests must stay green unchanged.

### PR 2: map page, canvas and core editing
- **Scope:**
  - Route `/map` (lazy), sidebar entry in the Planning group, `nav.map`.
  - `SiteMapPage` with an empty state and `initSite`; `SiteCanvas`/`SiteRenderer` (SVG, LOD, plant `<symbol>` defs); `useSiteViewport` (wheel, pinch, pan, double-tap, zoom buttons, keyboard zoom); scale bar and compass.
  - Add every **non-line** kind at the viewport centre (`ui/Menu`).
  - dnd-kit move with grid snap; keyboard focus navigation, pick-up, move and drop with i18n announcements.
  - `SiteInspector` (numeric X/Y/size/rotation, kind fields, lock, z-order, delete); `SiteObjectList` with all row actions; `UnplacedBedsTray`.
  - Map ↔ planner links (*Open in planner*, *Show on map*, *Place on map*).
  - `useUndo` with Ctrl/Cmd+Z; undo toasts through `guardUndo`.
- **Files:** `src/components/site/*` (new), `src/App.tsx`, `src/components/layout/Sidebar.tsx`, `src/components/planner/BedOverviewCard.tsx` and the bed header menu, `public/locales/*/translation.json`, `src/test/conventions.test.ts` (baselines must not rise).
- **Tests:**
  - Component tests (Testing Library):
    - the empty state's action creates a map with beds placed;
    - list-view edit of X with `UnitInput` in imperial stores cm;
    - keyboard pick-up → `ArrowRight` ×3 → `Space` moves by 3 × the snap step (one store write, one undo entry);
    - `R` rotates by 15°;
    - an object's `aria-label` carries the formatted size and the plant count plural;
    - the render counter: panning does not re-render `SiteObjectShape`;
    - undo after `syncEpoch` changes shows `planner.undoStale`.
  - `i18n.test.ts` for the five locales and no unit literals.
  - New `e2e/site-map.spec.ts`:
    - create a map, drag a bed with the mouse (position changes), *Open in planner* lands on `?bed=`;
    - mobile viewport: long-press drag moves, a quick swipe pans (bed unchanged), pinch zooms (two `touchscreen` pointers via CDP);
    - the list view's *Show on map* focuses the object.
- **Risk:** medium, the largest UI piece. Mitigated by PR 1's tested model and because nothing existing changes behaviour.

### PR 3: direct manipulation: rotate, resize, lines, snapping, z-order
- **Scope:**
  - `SiteHandles` (rotation with 15° snap / free, rect and round resize, line vertex drag, insert and delete); Draw mode for path, irrigation and fence (closing for fences); `snapToEdges` with guides; *Bring to front* / *Send to back*; snap settings (step presets per unit system).
  - Optional: multi-select (Shift/Ctrl-click and the mobile toggle, group move and delete).
- **Files:** `src/components/site/SiteHandles.tsx` (new), `SiteCanvas.tsx`, `useSiteDrag.ts`, `lib/site.ts` (`resizeRect`, line ops), locales.
- **Tests:**
  - Unit: `resizeRect` per corner with rotation (the opposite corner stays fixed); line vertex insert and delete keep at least 2 points; `snapAngle`.
  - Component: Draw mode adds 3 points and *Done* creates one line object; Esc cancels and creates nothing.
  - E2E: rotate a greenhouse with the handle to 30° (inspector shows 30°); draw a path with 3 clicks.
- **Risk:** medium-low. Pointer-capture code is isolated from dnd-kit; the main risk is the touch-gesture interplay, covered by the mobile E2E from PR 2 extended here.

### PR 4: aerial image
- **Scope:**
  - `lib/image.ts` (shared `resizeImage`, journal switched to it); import with limits and downscale; `putPhotoWithId` with a content-addressed ref; `CalibrateImage` (two points, loupe on touch, distance via `UnitInput`); "Align image" mode; opacity, hide and lock; the missing-image placeholder and banner with the `sourceHash` re-pick; `gcSiteImages()` at start-up.
  - Backup `data.media` export and import with validation; DataManagement size line.
- **Files:** `src/lib/image.ts` (new), `src/lib/photoStore.ts`, `src/components/site/CalibrateImage.tsx` (new), `src/components/site/useSiteImage.ts` (new), `src/components/journal/GardenJournal.tsx`, `src/lib/dataExport.ts`, `src/lib/dataImport.ts`, `src/components/settings/DataManagement.tsx`, `src/main.tsx` or `App.tsx` (GC hook), locales.
- **Tests:**
  - Unit:
    - `calibrate` math;
    - `hashBytes` is stable and matches a known vector (shared with the backend later);
    - media import rejects a wrong magic, a hash mismatch and oversize data, and accepts a valid JPEG (`fake-indexeddb`, already used for the photo tests, or added as a dev dependency if not);
    - GC deletes only unreferenced `photo:site-*` keys and never journal refs;
    - export → import round trip restores the blob under the same ref.
  - Component: the missing image shows the banner; re-picking a file with an equal `sourceHash` keeps the calibration without a dialog.
  - E2E: import a fixture aerial PNG, calibrate 10 m between two marked points, place a bed and check its displayed width at that scale.
- **Risk:** medium (image decoding differs per browser and WebView). Mitigated by the size caps, the fallback path in `resizeImage`, and the missing-image handling, which degrades to "map without image".

### PR 5: sun layer and dashboard overview
- **Scope:**
  - `lib/sunlight.ts` additions (`getSunPath`, `siteDirection`, `shadowOffsetCm`, `shadowPolygon`); `SunOverlay` (date presets, time slider, arc, compass, shadow arrow, shadow footprints); the "Set north" tool.
  - `dashboard/mapPins.tsx` extraction; `GardenMap` site mode with `SiteRenderer interactive={false}`, the unplaced list and the header links; the "Show aerial image on Heute" setting.
  - Update DESIGN_SYSTEM and CLAUDE.md.
- **Tests:**
  - Unit `sunlight.test.ts`:
    - Berlin (52.5 N) on 21 Jun at solar noon: the shadow points north (`dy < 0` with `northDeg = 0`), length ≈ h / tan(61°) within 2%;
    - `northDeg = 90` rotates the direction;
    - Sydney: the noon shadow points south;
    - altitude ≤ 2° → `null`;
    - `shadowPolygon` is convex and contains the footprint.
  - Component: the dashboard renders site mode when a bed is placed and `packBeds` otherwise; the aria-labels match the old mode for the same garden (shared builder); pins sit above rotated beds.
  - E2E: the existing dashboard tests pass unchanged (no map → old mode); new: a garden with a map shows the plan on Heute, and tapping a bed opens the planner.
- **Risk:** low-medium. The dashboard is the most visible page; the fallback keeps every existing user on the old rendering until they create a map.

### Follow-up "PR 6" (Docker only, optional, before Phase 7): media sync
- **Scope:** §15.3: `backend/src/routes/media.ts`, the `media` table in `db.ts`, `backend/src/hash.ts`, the GC in `sync.ts`, and the client `uploadMissingMedia` / `fetchMissingMedia` in `useBackendSync.ts`.
- **Tests:**
  - backend: PUT then GET round trip; 422 on a hash mismatch; 415 on a wrong type; 413 over 6 MB; GC after a snapshot without the ref;
  - client: after adopt, a missing ref is fetched and stored.
- **Risk:** low. It is isolated, and the map already works without it.

## 19. Open questions (with recommendations)

1. **Own page or a planner tab?** Recommend an own route `/map` in the Planning group. The planner is bed-centric with its own time bar and bottom sheet, and the map needs a full-height canvas. The two link to each other.
2. **Journal photos in the backup `media` section?** Recommend yes, but as an opt-in checkbox "Include journal photos (N MB)" in a separate small PR after PR 4. Site images are always included.
3. **Media sync in Phase 6 or later?** Recommend directly after PR 5, before Phase 7. It is small, and Phase 7 touches the backend anyway.
4. **Tombstones for site objects while beds and plantings use a union?** Recommend tombstones (§15.2). The inconsistency is local to the map, documented, and cheap, and resurrected sheds are the more visible bug.
5. **Should the map show planned crops (`?at=` month)?** Recommend not in Phase 6. If wanted, `SiteBedContents` can take a `bedAt()` view later without model changes.
6. **Per-garden `gridCellSizeCm`?** A real map makes mixed cell sizes more visible (a 30 cm herb bed next to a 1 m potato field). Recommend keeping it global for Phase 6 and opening a separate issue. A per-bed `cellSizeCm` would touch metrics, forecasts and the planner and is out of scope.
7. **Multi-select in PR 3?** Recommend shipping PR 3 without it unless it fits in the review budget. The model and actions already support arrays, so adding it later is UI-only.
8. **Shade in placement advice?** Recommend a Phase 6.1 issue for `bedSunHours` (§9.3) once users have entered heights, so the data exists before the logic.
9. **Geo-referencing or tiles?** Recommend no. It needs network access, API keys and licensing, and breaks the offline and static promise. Users import their own screenshot instead.
10. **Printing the map?** Recommend a later "Print map" that reuses `SiteRenderer` with fit-to-page, like `PrintBedLayout`. Not in Phase 6.

### Critical files for implementation
- src/types/garden.ts (plus new `src/types/site.ts`)
- src/lib/plantings.ts (`normalizeGardens` step 6, `mergeGarden` → `mergeSite`, `cyrb53` move) and new `src/lib/site.ts`
- src/store/gardenSlice.ts (`addBed` id, `deleteBed`/`restoreBed`/duplicates) and new `src/store/siteSlice.ts`
- src/components/dashboard/GardenMap.tsx (site mode, `mapPins.tsx` extraction)
- src/lib/photoStore.ts and src/lib/dataExport.ts / dataImport.ts (content-addressed images, backup `media`)
- Also relevant: src/lib/sunlight.ts, src/hooks/useUndo.ts, src/hooks/useBackendSync.ts, src/components/planner/PlannerDialogs.tsx (`BedDialog`), src/components/planner/GardenPlanner.tsx (delete-bed undo l.488–492, sensors l.468), backend/src/routes/sync.ts

