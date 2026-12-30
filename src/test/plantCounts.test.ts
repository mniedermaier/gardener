/**
 * Plant counts and per-bed cell sizes, the shared helpers
 * (docs/design/plant-counts-and-free-beds.md §3.4, §3.5, §12 "Unit", "Rounding",
 * "Classic continuity").
 */
import { describe, it, expect } from "vitest";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Planting } from "@/types/garden";
import {
  bedCellCm, centreKeys, defaultFreePlants, defaultPerSquare, freeBedRefusal, GRID_LIMITS, overlapKeys, plantingAreaM2, plantingLayout,
  plantsByCrop, plantsInPlanting, plantsOnRows, sameDensity, sanitizeCount, withCount,
} from "@/lib/plantCounts";
import { bedPlantAreas, plantAreaM2 } from "@/lib/metrics";
import { forecastPlanting, type ForecastCtx } from "@/lib/sufficiency";
import { splitPlanting, withPlantings } from "@/lib/plantings";

const plants = plantsData as Plant[];
const P = new Map(plants.map((p) => [p.id, p]));
const plant = (id: string) => P.get(id)!;
const FT = 30.48;

const planting = (over: Partial<Planting> & { cells: string[] }): Planting => ({
  id: "p1", plantId: "carrot", status: "growing", updatedAt: "2026-04-01T00:00:00.000Z", ...over,
});
const classic: Pick<Bed, "layout" | "cellSizeCm"> = {};
const squares = (cellSizeCm = FT): Pick<Bed, "layout" | "cellSizeCm"> => ({ layout: "squares", cellSizeCm });
const free = (cellSizeCm = 10): Pick<Bed, "layout" | "cellSizeCm"> => ({ layout: "free", cellSizeCm });
const keys = (n: number) => Array.from({ length: n }, (_, i) => `${i}-0`);

describe("defaultPerSquare (§3.4 table)", () => {
  const table: Record<number, string[]> = {
    16: ["carrot", "pea", "radish", "lambs_lettuce"],
    9: ["bean", "onion", "spinach", "beetroot", "arugula", "winter_purslane"],
    4: ["garlic", "dill", "chives", "leek", "turnip", "crimson_clover", "stock", "sweet_pea",
      "lettuce", "chard", "pak_choi", "kohlrabi", "french_marigold", "signet_marigold"],
  };
  for (const cm of [30, FT]) {
    it(`gives 16/9/4 for the listed crops and 1 for the rest at ${cm} cm`, () => {
      const byCount = new Map<number, string[]>();
      for (const p of plants) {
        const n = defaultPerSquare(p, cm);
        byCount.set(n, [...(byCount.get(n) ?? []), p.id]);
      }
      for (const [n, ids] of Object.entries(table)) expect(byCount.get(Number(n))?.sort()).toEqual([...ids].sort());
      expect(byCount.get(1)).toHaveLength(plants.length - Object.values(table).flat().length);
      expect([...byCount.keys()].sort((a, b) => a - b)).toEqual([1, 4, 9, 16]);
    });
  }

  it("keeps exact floors exact and caps at 16", () => {
    // 30 / 10 is 2.9999… in floating point without the epsilon.
    expect(defaultPerSquare({ spacingCm: 10 }, 30)).toBe(9);
    expect(defaultPerSquare({ spacingCm: 2 }, 30)).toBe(16);
    expect(defaultPerSquare(undefined, 30)).toBe(1);
    expect(defaultPerSquare({ spacingCm: 0 }, 30)).toBe(1);
  });
});

describe("defaultFreePlants", () => {
  it("counts stations at the crop's spacing, at least one", () => {
    // jc-23's garlic row: 120 × 20 cm = 24 keys of 10 cm → round(2400 / 450) = 5.
    expect(defaultFreePlants(24, plant("garlic"), 10)).toBe(5);
    // Squash 90 × 180 cm = 162 keys → 1.
    expect(defaultFreePlants(162, plant("squash"), 10)).toBe(1);
    expect(defaultFreePlants(1, plant("squash"), 10)).toBe(1);
    expect(defaultFreePlants(5, undefined, 10)).toBe(1);
  });
});

describe("plantsInPlanting", () => {
  const carrot = plant("carrot");

  it("classic: one plant per cell (today), squares: per square, free: stations", () => {
    expect(plantsInPlanting(planting({ cells: keys(3) }), carrot, classic, 30)).toBe(3);
    expect(plantsInPlanting(planting({ cells: keys(3) }), carrot, squares(), 30)).toBe(48);
    expect(plantsInPlanting(planting({ plantId: "garlic", cells: keys(24) }), plant("garlic"), free(), 30)).toBe(5);
  });

  it("a valid count wins: its density times the keys, at least one", () => {
    const count = { plants: 36, cells: 4, plantId: "carrot" };
    expect(plantsInPlanting(planting({ cells: keys(4), count }), carrot, squares(), 30)).toBe(36);
    expect(plantsInPlanting(planting({ cells: keys(2), count }), carrot, squares(), 30)).toBe(18);
    expect(plantsInPlanting(planting({ cells: keys(4), count }), carrot, classic, 30)).toBe(36);
    // "1 plant over 4 squares" on one square still holds a plant.
    expect(plantsInPlanting(planting({ cells: keys(1), count: { plants: 1, cells: 4, plantId: "carrot" } }), carrot, squares(), 30)).toBe(1);
  });

  it("ignores a count for another crop or out of range, and unknown plants count one per square", () => {
    const foreign = planting({ plantId: "tomato", cells: keys(2), count: { plants: 16, cells: 1, plantId: "carrot" } });
    expect(plantsInPlanting(foreign, plant("tomato"), squares(), 30)).toBe(2);
    const broken = planting({ cells: keys(2), count: { plants: 0, cells: 1, plantId: "carrot" } });
    expect(plantsInPlanting(broken, carrot, classic, 30)).toBe(2);
    expect(plantsInPlanting(planting({ plantId: "mystery", cells: keys(2) }), undefined, squares(), 30)).toBe(2);
  });

  it("reads grownAs on cleared plantings only", () => {
    const history = planting({ status: "cleared", clearedDate: "2026-08-01", cells: keys(2), grownAs: "grid" });
    expect(plantingLayout(history, squares())).toBe("grid");
    expect(plantsInPlanting(history, carrot, squares(), 30)).toBe(2);
    // A stray grownAs on a growing planting never applies.
    const growing = planting({ cells: keys(2), grownAs: "grid" });
    expect(plantingLayout(growing, squares())).toBe("squares");
    expect(plantsInPlanting(growing, carrot, squares(), 30)).toBe(32);
    // No grownAs: the bed's layout.
    expect(plantsInPlanting({ ...history, grownAs: undefined }, carrot, squares(), 30)).toBe(32);
  });

  it("treats a layout without a valid cell size as the classic grid (invariant 2)", () => {
    expect(plantingLayout(planting({ cells: keys(1) }), { layout: "squares" })).toBe("grid");
    expect(plantingLayout(planting({ cells: keys(1) }), { layout: "squares", cellSizeCm: 500 })).toBe("grid");
    expect(bedCellCm({ cellSizeCm: 5 }, 30)).toBe(30);
    expect(bedCellCm({ cellSizeCm: FT }, 30)).toBe(FT);
    expect(bedCellCm({}, 25)).toBe(25);
  });
});

describe("plantingAreaM2 (§3.5 worked examples)", () => {
  const kg = (p: Planting, bed: Pick<Bed, "layout" | "cellSizeCm">, grid: number) =>
    plantingAreaM2(p, plant(p.plantId), bed, grid) * (plant(p.plantId).expectedYieldKgPerM2 ?? 0);

  it("matches the table", () => {
    const one = keys(1);
    const sq = FT * FT / 1e4;
    expect(plantingAreaM2(planting({ cells: one }), plant("carrot"), classic, FT)).toBeCloseTo(sq, 4);
    expect(kg(planting({ cells: one }), classic, FT)).toBeCloseTo(0.37, 2);
    expect(plantingAreaM2(planting({ cells: one }), plant("carrot"), squares(), 30)).toBeCloseTo(sq, 4);
    const four = planting({ cells: one, count: { plants: 4, cells: 1, plantId: "carrot" } });
    expect(plantingAreaM2(four, plant("carrot"), squares(), 30)).toBeCloseTo(0.06, 4);
    expect(kg(four, squares(), 30)).toBeCloseTo(0.24, 2);
    expect(plantingAreaM2(planting({ plantId: "tomato", cells: one }), plant("tomato"), classic, FT)).toBeCloseTo(0.35, 4);
    expect(kg(planting({ plantId: "tomato", cells: one }), squares(), 30)).toBeCloseTo(0.74, 2);
    const garlic = planting({ plantId: "garlic", cells: keys(24) });
    expect(plantingAreaM2(garlic, plant("garlic"), free(), 30)).toBeCloseTo(0.225, 4);
    expect(kg(garlic, free(), 30)).toBeCloseTo(0.225, 3);
    const squash = planting({ plantId: "squash", cells: keys(162) });
    expect(plantingAreaM2(squash, plant("squash"), free(), 30)).toBeCloseTo(1.62, 4);
    expect(kg(squash, free(), 30)).toBeCloseTo(6.5, 1);
  });

  it("classic: the same area with and without a count (2-cell tomato set to 3 plants)", () => {
    const tomato = plant("tomato");
    const bare = planting({ plantId: "tomato", cells: keys(2) });
    const counted = { ...bare, count: { plants: 3, cells: 2, plantId: "tomato" } };
    expect(plantingAreaM2(counted, tomato, classic, 30)).toBe(plantingAreaM2(bare, tomato, classic, 30));
    expect(plantingAreaM2(bare, tomato, classic, 30)).toBeCloseTo(0.7, 6);
    expect(plantsInPlanting(counted, tomato, classic, 30)).toBe(3);

    // The same through bedPlantAreas and forecastPlanting.
    const bed = (p: Planting): Bed => withPlantings({ id: "b", name: "B", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], plantings: [] }, [p]);
    expect(bedPlantAreas(bed(counted), P, 30)).toEqual(bedPlantAreas(bed(bare), P, 30));
    const ctx: ForecastCtx = { lastFrostDate: "2026-05-15", today: new Date(2026, 4, 1), plantMap: P, locationLat: null, gardenCreatedAt: "2026-01-01", gridCellSizeCm: 30 };
    const withDates = (p: Planting): Planting => ({ ...p, plantedDate: "2026-05-20", plannedDate: "2026-05-20" });
    expect(forecastPlanting(withDates(counted), bed(withDates(counted)), ctx)).toEqual(forecastPlanting(withDates(bare), bed(withDates(bare)), ctx));
  });

  it("square beds: one entry per row with the planting's share, capped by the footprint", () => {
    const p = planting({ cells: ["0-0", "1-0"], count: { plants: 4, cells: 1, plantId: "carrot" } });
    const bed = withPlantings({ id: "b", name: "B", x: 0, y: 0, width: 2, height: 1, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "squares", cellSizeCm: 30 }, [p]);
    const areas = bedPlantAreas(bed, P, 25);
    expect(areas).toHaveLength(2);
    expect(areas[0].areaM2).toBeCloseTo(0.06, 6);
    expect(areas[1].areaM2).toBeCloseTo(0.06, 6);
    // Default 16 carrots per square credit the whole square, never more.
    const full = withPlantings(bed, [{ ...p, count: undefined }]);
    for (const a of bedPlantAreas(full, P, 25)) expect(a.areaM2).toBeCloseTo(0.09, 6);
  });
});

describe("withCount", () => {
  const carrot = plant("carrot");
  const p = planting({ cells: keys(4) });

  it("writes no count for the default and returns the planting itself when nothing changes", () => {
    expect(withCount(p, 64, carrot, squares(), 30)).toBe(p);
    expect(withCount(p, null, carrot, squares(), 30)).toBe(p);
    const set = withCount(p, 36, carrot, squares(), 30);
    expect(set.count).toEqual({ plants: 36, cells: 4, plantId: "carrot" });
    expect(withCount(set, 64, carrot, squares(), 30).count).toBeUndefined();
    expect(withCount(set, null, carrot, squares(), 30).count).toBeUndefined();
    expect(withCount(set, 36, carrot, squares(), 30)).toBe(set);
  });

  it("clamps to the limits", () => {
    expect(withCount(p, 1e12, carrot, squares(), 30).count?.plants).toBe(GRID_LIMITS.countPlants);
    expect(withCount(p, -5, carrot, squares(), 30).count?.plants).toBe(1);
    expect(withCount(p, 2.6, carrot, classic, 30).count?.plants).toBe(3);
    expect(withCount(p, Number.NaN, carrot, squares(), 30)).toBe(p);
  });
});

describe("sameDensity and sanitizeCount", () => {
  it("compares densities by cross-multiplication", () => {
    expect(sameDensity({ plants: 9, cells: 1, plantId: "carrot" }, { plants: 36, cells: 4, plantId: "carrot" })).toBe(true);
    expect(sameDensity(undefined, undefined)).toBe(true);
    expect(sameDensity(undefined, { plants: 1, cells: 1, plantId: "carrot" })).toBe(false);
    expect(sameDensity({ plants: 1, cells: 1, plantId: "carrot" }, undefined)).toBe(false);
    expect(sameDensity({ plants: 9, cells: 1, plantId: "carrot" }, { plants: 9, cells: 1, plantId: "pea" })).toBe(false);
    expect(sameDensity({ plants: 9, cells: 1, plantId: "carrot" }, { plants: 10, cells: 1, plantId: "carrot" })).toBe(false);
  });

  it("drops anything but a whole, in-range count for this crop (never repaired)", () => {
    expect(sanitizeCount({ plants: 9, cells: 1, plantId: "carrot", extra: 1 }, "carrot")).toEqual({ plants: 9, cells: 1, plantId: "carrot" });
    for (const raw of [
      null, "9", [9, 1], { plants: 9, cells: 1 }, { plants: 9, cells: 1, plantId: "pea" }, { plants: 0, cells: 1, plantId: "carrot" },
      { plants: 1.5, cells: 1, plantId: "carrot" }, { plants: 9, cells: 0, plantId: "carrot" }, { plants: Number.NaN, cells: 1, plantId: "carrot" },
      { plants: GRID_LIMITS.countPlants + 1, cells: 1, plantId: "carrot" }, { plants: 1, cells: GRID_LIMITS.countCells + 1, plantId: "carrot" },
      { plants: "9", cells: 1, plantId: "carrot" }, JSON.parse('{"__proto__": {"plants": 9}, "cells": 1, "plantId": "carrot"}'),
    ]) {
      expect(sanitizeCount(raw, "carrot"), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

describe("rounding (§3.2)", () => {
  const carrot = plant("carrot");
  it("a sparse density gives at least one plant per piece; a dense one splits proportionally", () => {
    const sparse = planting({ cells: keys(4), count: { plants: 1, cells: 4, plantId: "carrot" } });
    expect(plantsInPlanting(sparse, carrot, squares(), 30)).toBe(1);
    let rest: Planting | null = sparse;
    const pieces: Planting[] = [];
    for (let i = 0; i < 3; i++) {
      const { kept, split } = splitPlanting(rest!, [`${i}-0`], `s${i}`);
      pieces.push(split!);
      rest = kept;
    }
    pieces.push(rest!);
    expect(pieces.map((x) => plantsInPlanting(x, carrot, squares(), 30))).toEqual([1, 1, 1, 1]);

    const dense = planting({ cells: keys(4), count: { plants: 36, cells: 4, plantId: "carrot" } });
    const { kept, split } = splitPlanting(dense, ["0-0"], "s");
    expect(plantsInPlanting(split!, carrot, squares(), 30)).toBe(9);
    expect(plantsInPlanting(kept!, carrot, squares(), 30)).toBe(27);
  });
});

describe("plant numbers on rows", () => {
  it("classic beds without counts: exactly one plant per row, also for rows without a planting", () => {
    const p = planting({ cells: ["0-0", "1-0", "2-0"] });
    const bed = withPlantings({ id: "b", name: "B", x: 0, y: 0, width: 4, height: 1, environmentType: "outdoor_bed", cells: [], plantings: [] }, [p]);
    expect(plantsOnRows(bed, P, 30)).toBe(bed.cells.length);
    const legacy = { ...bed, plantings: [], cells: [...bed.cells, { cellX: 3, cellY: 0, plantId: "pea" }] };
    expect(plantsOnRows(legacy, P, 30)).toBe(4);
    expect(plantsByCrop(legacy, legacy.cells, P, 30)).toEqual(new Map([["carrot", 3], ["pea", 1]]));
  });

  it("square beds and counts: per planting over its rows", () => {
    const p = planting({ cells: ["0-0", "1-0"] });
    const q = planting({ id: "p2", plantId: "garlic", cells: ["2-0"], count: { plants: 6, cells: 1, plantId: "garlic" } });
    const bed = withPlantings({ id: "b", name: "B", x: 0, y: 0, width: 3, height: 1, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "squares", cellSizeCm: 30 }, [p, q]);
    expect(plantsByCrop(bed, bed.cells, P, 25)).toEqual(new Map([["carrot", 32], ["garlic", 6]]));
    expect(plantsOnRows(bed, P, 25, bed.cells.slice(0, 1))).toBe(16);
  });
});

describe("key conversion and paths", () => {
  it("overlapKeys converts every overlapped cell once, in key order", () => {
    expect(overlapKeys(["0-0"], 30, 10)).toEqual(["0-0", "1-0", "2-0", "0-1", "1-1", "2-1", "0-2", "1-2", "2-2"]);
    expect(overlapKeys(["0-0", "1-0"], 30, 25)).toEqual(["0-0", "1-0", "0-1", "1-1", "2-0", "2-1"]);
    expect(overlapKeys(["0-0", "1-0", "2-0"], 10, 30)).toEqual(["0-0"]);
    // 1 ft squares reach 0.48 cm into the next 30 cm cell on both axes.
    expect(overlapKeys(["3-0"], FT, 30)).toEqual(["3-0", "4-0", "3-1", "4-1"]);
    expect(overlapKeys(["x", "1-1"], 30, 30)).toEqual(["1-1"]);
  });

  it("centreKeys follows the centre rule (no widening)", () => {
    // A 30 cm path column at x = 1 becomes the 10 cm cells whose centres lie in [30, 60): x = 3..5.
    const paths = centreKeys(["1-0"], 30, 10, 9, 3);
    expect(paths).toEqual(["3-0", "4-0", "5-0", "3-1", "4-1", "5-1", "3-2", "4-2", "5-2"]);
    expect(centreKeys([], 30, 10, 9, 3)).toEqual([]);
    // A 30 cm cell's centre (15 cm) lies in the 10 cm cell 1.
    expect(centreKeys(["1-1"], 10, 30, 2, 2)).toEqual(["0-0"]);
    expect(centreKeys(["0-0"], 10, 30, 2, 2)).toEqual([]);
  });
});

describe("free-bed refusal (action time)", () => {
  const base: Bed = { id: "f", name: "F", x: 0, y: 0, width: 40, height: 50, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "free", cellSizeCm: 10 };
  it("refuses a free bed above the cell cap, not a classic one or a shrinking free bed", () => {
    expect(freeBedRefusal(undefined, base, [])).toBeNull();
    expect(freeBedRefusal(base, { ...base, height: 51 }, [])).toBe("tooLarge");
    const { layout: _l, ...classicBed } = { ...base, height: 100 };
    void _l;
    expect(freeBedRefusal(undefined, classicBed as Bed, [])).toBeNull();
    const big = { ...base, height: 60 };
    expect(freeBedRefusal(big, { ...big, height: 55 }, [])).toBeNull();
  });

  it("refuses a projection that grows past its byte budget", () => {
    const note = "x".repeat(2000);
    const p = planting({ cells: Array.from({ length: 200 }, (_, i) => `${i % 40}-${Math.floor(i / 40)}`), notes: note });
    const big = withPlantings(base, [p]);
    expect(freeBedRefusal(base, big, [])).toBe("budget");
    expect(freeBedRefusal(big, big, [])).toBeNull();
  });
});

describe("plantAreaM2 stays the classic formula", () => {
  it("is re-exported unchanged by lib/metrics", () => {
    expect(plantAreaM2(plant("tomato"), 30)).toBeCloseTo(0.35, 6);
    expect(plantAreaM2(plant("carrot"), 30)).toBeCloseTo(0.09, 6);
    expect(plantAreaM2(undefined, 30)).toBeCloseTo(0.09, 6);
  });
});
