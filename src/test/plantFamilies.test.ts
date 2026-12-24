import { describe, it, expect } from "vitest";
import plantsData from "@/data/plants.json";
import { DEFAULT_ROTATION_BREAK_YEARS, familyColors, plantFamilyMap, ROTATION_BREAK_YEARS, rotationBreakYears, type PlantFamily } from "@/data/plantFamilies";
import type { Plant } from "@/types/plant";

const plants = plantsData as Plant[];

describe("Plant families", () => {
  it("every plant in catalog should have a family mapping", () => {
    for (const p of plants) {
      expect(
        plantFamilyMap[p.id],
        `Plant "${p.id}" is missing from plantFamilyMap`
      ).toBeTruthy();
    }
  });
});

describe("ROTATION_BREAK_YEARS", () => {
  // familyColors is a Record<PlantFamily, …>: its keys are every family there is.
  const families = new Set(Object.keys(familyColors));

  it("every key is a valid plant family (and not the rotation-neutral 'other')", () => {
    for (const key of Object.keys(ROTATION_BREAK_YEARS)) {
      expect(families.has(key), `"${key}" is not a PlantFamily`).toBe(true);
      expect(key).not.toBe("other");
    }
  });

  it("every break is a whole number of years above the default, which applies to all other families", () => {
    for (const [family, years] of Object.entries(ROTATION_BREAK_YEARS)) {
      expect(Number.isInteger(years) && years! > DEFAULT_ROTATION_BREAK_YEARS, family).toBe(true);
      expect(rotationBreakYears(family as PlantFamily)).toBe(years);
    }
    expect(rotationBreakYears("asteraceae")).toBe(DEFAULT_ROTATION_BREAK_YEARS);
  });
});
