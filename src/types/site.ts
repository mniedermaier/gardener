/**
 * The property map: a scaled site layer per garden (docs/design/property-map.md §3.1).
 * Units: centimetres (0.1 cm) and clockwise degrees (0.1°). Pure geometry,
 * sanitising and merging live in lib/site.ts, the actions in store/siteSlice.ts.
 */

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
  /** ≤ 2,000 chars. */
  notes?: string;
  /** Not draggable; edits only via the inspector. */
  locked?: boolean;
  /** ISO timestamp of the last real change; merge tie-breaker (§15). */
  updatedAt: string;
}

export interface SiteBedObject extends SiteObjectBase {
  kind: "bed";
  /** Footprint = bed.width/height × gridCellSizeCm, derived (never stored). */
  bedId: string;
}

export interface SiteRectObject extends SiteObjectBase {
  kind: "greenhouse" | "building";
  widthCm: number;
  /** Depth on the plan. */
  heightCm: number;
  /** Height above ground, for shadows (§9). Optional; absent = no shadow (no implicit default). */
  heightAboveGroundCm?: number;
}

export interface SiteRoundObject extends SiteObjectBase {
  kind: "pot" | "tree" | "shrub";
  /** Pot rim / crown diameter. */
  diameterCm: number;
  heightAboveGroundCm?: number;
  /** Optional catalog/custom plant (e.g. apple). The kind stays "tree": an oak or a walnut is a tree too. */
  plantId?: string;
}

export interface SiteLineObject extends SiteObjectBase {
  kind: "path" | "irrigation" | "fence";
  /** 2–500 points relative to (x, y). */
  points: SitePoint[];
  /** Path width, hose/fence drawing width. Defaults: path 60, irrigation 2, fence 5. */
  widthCm: number;
  /** Fence around the property. */
  closed?: boolean;
  /** Fences, for shadows. */
  heightAboveGroundCm?: number;
}

export interface SiteMarkerObject extends SiteObjectBase {
  kind: "water";
  waterKind?: "tap" | "rain_barrel" | "pond" | "well";
  /** Rain barrel; stored metric (l). */
  capacityL?: number;
}

export interface SiteLabelObject extends SiteObjectBase {
  kind: "label";
  /** ≤ 200 chars, user content. */
  text: string;
  /** World-scaled text; default 50. */
  fontSizeCm?: number;
}

export type SiteObject =
  | SiteBedObject | SiteRectObject | SiteRoundObject
  | SiteLineObject | SiteMarkerObject | SiteLabelObject;

export type SiteImageMime = "image/jpeg" | "image/png" | "image/webp";

export interface SiteImage {
  /** "photo:site-<h>", derived from the ORIGINAL file (§5.1). IndexedDB key = ref without "photo:".
   *  Never overwritten. The 768 px thumbnail's ref is always thumbRefOf(ref) = ref + "-t". */
  ref: string;
  /** sampleHash(original file) (§3.3): lets another device re-pick the same file (§5.6). */
  sourceHash: string;
  /** Image pipeline version the ref was derived with (1 in Phase 6). */
  processing: number;
  mime: SiteImageMime;
  bytes: number;
  widthPx: number;
  heightPx: number;
  /** Scale from calibration; null until calibrated (image then shown at 1 cm/px, flagged). */
  cmPerPx: number | null;
  /** a, b in image px. */
  calibration?: { a: SitePoint; b: SitePoint; distanceCm: number };
  /** Placement of the image's top-left corner in site cm, clockwise rotation about it. */
  x: number;
  y: number;
  rotationDeg: number;
  /** 0.2–1, default 0.85. */
  opacity: number;
  hidden?: boolean;
  /** Default true after calibration. */
  locked?: boolean;
}

export interface SiteLayer {
  version: 1;
  objects: SiteObject[];
  /** Tombstones of deleted objects: id → ISO deletion time. ≤ 256, oldest dropped (§15). */
  removed?: Record<string, string>;
  /** Clockwise angle from "map up" to true north; 0 = north up. */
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

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What addSiteObject takes: any non-bed object without id and stamp (beds go through placeBed). */
export type NewSiteObject = DistributiveOmit<Exclude<SiteObject, SiteBedObject>, "id" | "updatedAt" | "z" | "rotationDeg"> & {
  z?: number;
  rotationDeg?: number;
};

type AllObjectFields = Partial<
  Omit<SiteRectObject, "kind"> & Omit<SiteRoundObject, "kind"> & Omit<SiteLineObject, "kind"> &
  Omit<SiteMarkerObject, "kind"> & Omit<SiteLabelObject, "kind">
>;

/** What updateSiteObject takes: any field but id, kind, bedId and the stamp. `undefined` clears an optional field. */
export type SiteObjectPatch = Omit<AllObjectFields, "id" | "updatedAt">;
