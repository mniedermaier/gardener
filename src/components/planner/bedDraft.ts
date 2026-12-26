import type { Bed, ColdFrameConfig, ContainerConfig, EnvironmentType, GreenhouseConfig, GrownAs, RaisedBedConfig } from "@/types/garden";
import { fromDisplay, type UnitSystem } from "@/lib/units";
import { bedLayout, isCellSize, metresToCells, sanitizeCellSize } from "@/lib/plantCounts";

/** The bed dialog's draft and its conversions to and from a bed (shared by the dialog and useBedSave). */

const DEFAULT_GH: GreenhouseConfig = { material: "glass", heated: false, ventilation: "manual", minTempC: 5, maxTempC: 35, frostProtectionWeeks: 4 };

export interface BedDraft {
  name: string;
  widthM: number;
  heightM: number;
  environmentType: EnvironmentType;
  greenhouseConfig: GreenhouseConfig;
  coldFrameConfig: ColdFrameConfig;
  raisedBedConfig: RaisedBedConfig;
  containerConfig: ContainerConfig;
  /** Grid, squares (or free, only for a bed that already is one; PR 3 adds creating them). */
  layout: GrownAs;
  trellis?: Bed["trellis"];
  /** Side of one cell in cm as typed (NaN while unreadable); used when the layout or the bed has its own size (draftCellCm). */
  cellSizeCm: number;
}

/**
 * A new bed starts 1,2 × 2,4 m, in imperial the common 4 × 8 ft.
 * `gridCellSizeCm` is the bed's effective cell size (bedCellCm), the global one for a new bed.
 */
export function bedToDraft(bed: Bed | undefined, gridCellSizeCm: number, unitSystem: UnitSystem = "metric"): BedDraft {
  const m = gridCellSizeCm / 100;
  const imperial = unitSystem === "imperial";
  return {
    name: bed?.name ?? "",
    widthM: bed ? Math.round(bed.width * m * 100) / 100 : imperial ? fromDisplay("m", 4, "imperial") : 1.2,
    heightM: bed ? Math.round(bed.height * m * 100) / 100 : imperial ? fromDisplay("m", 8, "imperial") : 2.4,
    environmentType: bed?.environmentType ?? "outdoor_bed",
    greenhouseConfig: bed?.greenhouseConfig ?? DEFAULT_GH,
    coldFrameConfig: bed?.coldFrameConfig ?? { frostProtectionWeeks: 3 },
    raisedBedConfig: bed?.raisedBedConfig ?? { heightCm: 80 },
    containerConfig: bed?.containerConfig ?? { volumeLiters: 30, material: "terracotta" },
    layout: bed ? bedLayout(bed) : "grid",
    trellis: bed?.trellis,
    cellSizeCm: gridCellSizeCm,
  };
}

/** A typed side length in metres if usable (0–50 m), else 0 — the dialog then stays invalid. */
export function usableMetres(m: number | null | undefined): number {
  return m !== null && m !== undefined && Number.isFinite(m) && m > 0 && m <= 50 ? m : 0;
}

/**
 * The cell size a draft gives the bed, in cm (two decimals), or undefined while
 * the typed size is out of range: the typed size for square (and free) beds and
 * for a bed that already keeps its own size (it went through setBedGrid); the
 * global size for a classic bed, which keeps following Settings.
 */
export function draftCellCm(d: BedDraft, bed: Bed | undefined, globalCellSizeCm: number): number | undefined {
  if (d.layout === "grid" && !isCellSize(bed?.cellSizeCm)) return globalCellSizeCm;
  return sanitizeCellSize(d.cellSizeCm);
}

/** Bed fields from a draft: grid size from metres, only the config of the chosen type. */
export function draftToBed(d: BedDraft, gridCellSizeCm: number) {
  return {
    name: d.name.trim(),
    width: metresToCells(usableMetres(d.widthM), gridCellSizeCm),
    height: metresToCells(usableMetres(d.heightM), gridCellSizeCm),
    environmentType: d.environmentType,
    ...(d.trellis ? { trellis: d.trellis } : {}),
    greenhouseConfig: d.environmentType === "greenhouse" ? { ...d.greenhouseConfig } : undefined,
    coldFrameConfig: d.environmentType === "cold_frame" ? { ...d.coldFrameConfig } : undefined,
    raisedBedConfig: d.environmentType === "raised_bed" ? { ...d.raisedBedConfig } : undefined,
    containerConfig: d.environmentType === "container" ? { ...d.containerConfig } : undefined,
  };
}

/** "Create a new bed with this grid" (design plant-counts §3.6): what the confirmation step chose. */
export interface BedReplacement {
  /** The old bed's name after the step (a rename suggestion, editable). */
  oldName: string;
  /** Put the new bed on the old bed's place on the map (and take the old one off). */
  usePlace: boolean;
}
