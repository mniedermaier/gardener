import { describe, it, expect } from "vitest";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Planting } from "@/types/garden";
import { FROST_HARDY, getPhaseWindows, harvestStatus, isContinuousCropper, isFrostSensitive, isPerennial as seasonPerennial, plantedHarvestWindow } from "@/lib/season";
import { getPlantableNow } from "@/lib/advisor";
import { planTasks } from "@/lib/planTasks";
import { isPerennial, needsNewStock, PERENNIAL_IDS, propagation } from "@/lib/seedViability";
import { familyOf } from "@/data/plantFamilies";

/** How the season, task and seed logic treat the garden flowers of the catalog. */

const plants = plantsData as Plant[];
const plantMap = new Map(plants.map((p) => [p.id, p]));
const P = (id: string) => plantMap.get(id)!;

describe("frost", () => {
  it("tender flowers wait for the last frost; hardy ones do not", () => {
    const tender = ["zinnia", "cosmos", "french_marigold", "signet_marigold", "china_aster", "strawflower", "nasturtium",
      "petunia", "impatiens", "dahlia", "ornamental_salvia", "celosia"];
    const hardy = ["pansy", "calendula", "alyssum", "snapdragon", "cornflower", "sweet_pea", "stock", "crimson_clover", "lavender", "peony"];
    for (const id of tender) expect(isFrostSensitive(P(id)), id).toBe(true);
    for (const id of hardy) expect(isFrostSensitive(P(id)), id).toBe(false);
  });

  it("FROST_HARDY holds exactly the continuous bloomers that stand a light frost", () => {
    for (const p of plants.filter((x) => x.category === "flower" && isContinuousCropper(x))) {
      expect(FROST_HARDY.has(p.id), p.id).toBe(!isFrostSensitive(p));
    }
  });
});

describe("bloom until frost", () => {
  const season = { lastFrostDate: "2026-04-30", now: new Date(2026, 7, 15), protectionWeeks: 0 }; // estimated frost 27 Sep

  it("a bedding petunia planted in May is still open in mid-August, and its window ends at the frost", () => {
    const w = plantedHarvestWindow(P("petunia"), ["2026-05-15"], season)!;
    expect(w.frostCut).toBe(true);
    expect(w.end).toEqual(new Date(2026, 8, 27));
    expect(harvestStatus(w, season.now)).toBe("open");
  });

  it("bedding and cut-and-come-again flowers are continuous, one-flush ones are not", () => {
    for (const id of ["petunia", "impatiens", "alyssum", "pansy", "ornamental_salvia", "zinnia", "cosmos", "dahlia", "nasturtium", "calendula"]) {
      expect(isContinuousCropper(P(id)), id).toBe(true);
    }
    for (const id of ["china_aster", "stock", "sweet_pea", "ranunculus", "crimson_clover", "peony"]) {
      expect(isContinuousCropper(P(id)), id).toBe(false);
    }
  });
});

describe("peony", () => {
  const bed: Bed = { id: "b1", name: "B", x: 0, y: 0, width: 4, height: 2, cells: [], plantings: [], environmentType: "outdoor_bed" };
  const planned: Planting = { id: "pl", plantId: "peony", cells: ["0-0"], status: "planned", plannedDate: "2027-04-15", updatedAt: "2026-12-01T00:00:00.000Z" };

  it("has a spring planting window for bare roots", () => {
    const frost = new Date(2027, 4, 15);
    const transplant = getPhaseWindows(P("peony"), frost).find((w) => w.phase === "transplant");
    expect(transplant?.start).toEqual(new Date(2027, 3, 17));
  });

  it("is plantable in October, in open ground only", () => {
    const oct = { now: new Date(2026, 9, 5) };
    expect(getPlantableNow(plants, "2026-05-15", oct).map((r) => r.plantId)).toContain("peony");
    expect(getPlantableNow(plants, "2026-05-15", { ...oct, environmentType: "greenhouse" }).map((r) => r.plantId)).not.toContain("peony");
  });

  it("a planned peony gets a planting task, never a sowing task", () => {
    const ctx = { gardenId: "g1", lastFrostDate: "2027-05-15", today: new Date(2027, 0, 10), plantMap, locationLat: 48, gardenCreatedAt: "2026-01-01T00:00:00.000Z" };
    const kinds = planTasks(planned, P("peony"), bed, ctx).map((t) => t.kind);
    expect(kinds).toContain("transplant");
    expect(kinds).not.toContain("sow_outdoors");
    expect(kinds).not.toContain("sow_indoors");
  });
});

describe("seed and planting stock", () => {
  it("perennial flowers and herbs stay off the shopping list", () => {
    for (const id of ["lavender", "peony"]) {
      expect(isPerennial(P(id)), id).toBe(true);
      expect(needsNewStock(P(id)), id).toBe(false);
    }
    expect(needsNewStock(P("zinnia"))).toBe(true);
  });

  it("tubers, corms and roots are planting stock, not seed", () => {
    for (const id of ["dahlia", "ranunculus", "peony"]) expect(propagation(P(id)), id).toBe("vegetative");
    expect(propagation(P("cosmos"))).toBe("seed");
  });

  it("the season logic uses the same perennials", () => {
    for (const id of PERENNIAL_IDS) if (plantMap.has(id)) expect(seasonPerennial(P(id)), id).toBe(true);
  });
});

describe("families", () => {
  it("celosia is an amaranth, rotated with beet and spinach", () => {
    expect(familyOf("celosia")).toBe(familyOf("spinach"));
  });
});
