export type PlantCategory = "vegetable" | "fruit" | "berry" | "herb" | "flower";
export type SunRequirement = "full" | "partial" | "shade";
export type WaterNeed = "low" | "medium" | "high";
export type PreservationMethod = "canning" | "freezing" | "fermenting" | "drying" | "root_cellar";

export interface SeedSavingInfo {
  difficulty: "easy" | "moderate" | "advanced";
  isolationDistanceM?: number;
  seedViabilityYears: number;
}

export interface Plant {
  id: string;
  displayName?: string; // for custom plants (built-in use i18n)
  /** Botanical family of a custom plant (built-in plants: data/plantFamilies). Feeds crop rotation. */
  family?: import("@/data/plantFamilies").PlantFamily;
  category: PlantCategory;
  sowIndoorsWeeks: number | null;
  sowOutdoorsWeeks: number | null;
  transplantWeeks: number | null;
  /** A zero bound means the timing was not supplied. */
  harvestDaysMin: number;
  harvestDaysMax: number;
  spacingCm: number;
  /** In-row and between-row spacing for square-foot planting only. */
  squareSpacingCm?: number;
  rowSpacingCm: number;
  sunRequirement: SunRequirement;
  waterNeed: WaterNeed;
  companions: string[];
  antagonists: string[];
  color: string;
  icon: string;
  caloriesPer100g?: number;
  proteinPer100g?: number;
  vitaminCPer100g?: number;
  fiberPer100g?: number;
  expectedYieldKgPerM2?: number;
  preservationMethods?: PreservationMethod[];
  seedSaving?: SeedSavingInfo;
}
