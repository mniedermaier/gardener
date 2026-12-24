/**
 * Forecast of planned crops (design docs/design/seasonal-planning.md §6.1, PR 7):
 * forecastPlanting per planting and the separate `planned` series of
 * calculateSufficiency. Fixed dates throughout: `today` comes in through the context.
 */
import { describe, it, expect } from "vitest";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, Planting } from "@/types/garden";
import { occupancy } from "@/lib/occupancy";
import { bedPlantAreas, getCropPlan } from "@/lib/metrics";
import { EPOCH, withPlantings } from "@/lib/plantings";
import {
  calculateSufficiency, forecastPlanting, hasPlannedPlantings, plannedKgByMonth, plannedPlantingForecasts, summarizePlanned, windowYearMonths,
  type ForecastCtx, type YearMonth,
} from "@/lib/sufficiency";

const plants = plantsData as Plant[];
const plantMap = new Map(plants.map((p) => [p.id, p]));
const CELL = 0.09; // 30 cm grid

const ym = (year: number, ...months: number[]): YearMonth[] => months.map((month) => ({ year, month }));
const plannedOf = (gardens: Garden[], c: ForecastCtx, season: number) => summarizePlanned(plannedPlantingForecasts(gardens, c), season);

const D = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
};

function ctx(over: Partial<ForecastCtx> = {}): ForecastCtx {
  return { lastFrostDate: "2026-05-15", today: D("2027-03-15"), plantMap, locationLat: 48, gardenCreatedAt: "2025-03-10T09:00:00.000Z", gridCellSizeCm: 30, ...over };
}

let n = 0;
const pl = (plantId: string, cells: string[], fields: Partial<Planting>): Planting => ({ id: `p${++n}`, plantId, cells, status: "growing", updatedAt: EPOCH, ...fields });
const planned = (plantId: string, cells: string[], date: string) => pl(plantId, cells, { status: "planned", plannedDate: date });
const growing = (plantId: string, cells: string[], date: string) => pl(plantId, cells, { status: "growing", plantedDate: date, plannedDate: date });
const cleared = (plantId: string, cells: string[], date: string, clearedDate: string) => pl(plantId, cells, { status: "cleared", plantedDate: date, plannedDate: date, clearedDate });

function bed(plantings: Planting[], extra: Partial<Bed> = {}): Bed {
  return withPlantings({ id: "b1", name: "Bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [], ...extra } as Bed, plantings);
}
function garden(beds: Bed[]): Garden {
  return { id: "g1", name: "G", season: "2027", createdAt: "2025-03-10T09:00:00.000Z", updatedAt: EPOCH, beds };
}

describe("forecastPlanting", () => {
  it("full block: plantAreaM2 per cell × kg/m², harvested in the months of its window", () => {
    const p = planned("lettuce", ["0-0", "1-0", "2-0"], "2027-04-15");
    const fc = forecastPlanting(p, bed([p]), ctx())!;
    // Lettuce 25 × 30 cm is smaller than a 30 cm cell: one cell each, 3 kg/m².
    expect(fc.areaM2).toBeCloseTo(3 * CELL, 6);
    expect(fc.kg).toBeCloseTo(3 * CELL * 3, 6);
    // 15 Apr + 30…60 days: 15 May – 14 Jun.
    expect(fc.harvestMonths).toEqual(ym(2027, 4, 5));
    expect(fc.harvest).toEqual({ start: D("2027-05-15"), end: D("2027-06-14") });
    expect(fc.season).toBe(2027);
    expect(fc.plantingId).toBe(p.id);
  });

  it("partial share in a shared cell: an overlapping crop takes its days' share of that cell", () => {
    // Spinach stands in 0-0 from 1 Mar (35–50 days: until 20 Apr); lettuce is planned there from 1 Apr.
    const spinach = growing("spinach", ["0-0"], "2027-03-01");
    const lettuce = planned("lettuce", ["0-0", "1-0"], "2027-04-01");
    const b = bed([spinach, lettuce]);
    const fc = forecastPlanting(lettuce, b, ctx())!;
    const lOcc = occupancy(lettuce, b, ctx());
    const sOcc = occupancy(spinach, b, ctx());
    const windowDays = Math.round((lOcc.end!.getTime() - lOcc.start!.getTime()) / 86_400_000);
    const overlapDays = Math.round((sOcc.end!.getTime() - lOcc.start!.getTime()) / 86_400_000);
    expect(overlapDays).toBeGreaterThan(0);
    const shared = 1 / (1 + overlapDays / windowDays);
    expect(fc.areaM2).toBeCloseTo(CELL * (1 + shared), 6);
    expect(fc.kg).toBeGreaterThan(CELL * 3); // more than the free cell alone
    expect(fc.kg).toBeLessThan(2 * CELL * 3); // less than both cells in full
  });

  it("a handover on the planned day is no overlap: full credit", () => {
    const spinach = cleared("spinach", ["0-0"], "2027-03-01", "2027-04-01");
    const lettuce = planned("lettuce", ["0-0"], "2027-04-01");
    const fc = forecastPlanting(lettuce, bed([spinach, lettuce]), ctx())!;
    expect(fc.areaM2).toBeCloseTo(CELL, 6);
  });

  it("scales a bed planted denser than its area like bedPlantAreas", () => {
    const keys = Array.from({ length: 12 }, (_, i) => `${i % 4}-${Math.floor(i / 4)}`);
    const p = planned("tomato", keys, "2027-05-29");
    const b = bed([p]);
    const fc = forecastPlanting(p, b, ctx())!;
    // 12 tomatoes at 0,35 m² in 1,08 m²: the bed's area, not 4,2 m².
    const sameAsGrowing = bedPlantAreas({ ...b, cells: keys.map((k) => ({ cellX: Number(k[0]), cellY: Number(k[2]), plantId: "tomato" })) }, plantMap, 30)
      .reduce((s, r) => s + r.areaM2, 0);
    expect(fc.areaM2).toBeCloseTo(12 * CELL, 6);
    expect(fc.areaM2).toBeCloseTo(sameAsGrowing, 6);
    expect(fc.kg).toBeCloseTo(12 * CELL * 8, 6);
  });

  it("multi-month window: a tomato bears from late July until the autumn frost", () => {
    const p = planned("tomato", ["0-0"], "2027-05-29");
    const b = bed([p]);
    const fc = forecastPlanting(p, b, ctx())!;
    const h = occupancy(p, b, ctx()).harvest!;
    expect(fc.harvestMonths).toEqual(windowYearMonths(h.start, h.end));
    expect(fc.harvestMonths).toEqual(ym(2027, 6, 7, 8, 9));
    expect(fc.kg).toBeCloseTo(0.35 * 8, 6);
  });

  it("perennial: counts its yield but no harvest months (like the current crops)", () => {
    const p = planned("asparagus", ["0-0"], "2027-04-01");
    const fc = forecastPlanting(p, bed([p]), ctx())!;
    expect(fc.areaM2).toBeCloseTo(0.4 * 1.2, 6);
    expect(fc.kg).toBeCloseTo(0.48 * 1.5, 6);
    expect(fc.harvest).toBeNull();
    expect(fc.harvestMonths).toEqual([]);
  });

  it("a harvest that runs into the next year keeps its year: garlic planned in October 2027 bears in June–July 2028", () => {
    const p = planned("garlic", ["0-0"], "2027-10-15");
    const fc = forecastPlanting(p, bed([p]), ctx())!;
    expect(fc.season).toBe(2027);
    expect(fc.harvestMonths).toEqual(ym(2028, 5, 6));
  });

  it("southern hemisphere: a March sowing belongs to the season that started the July before", () => {
    const p = planned("lettuce", ["0-0"], "2027-03-01");
    const c = ctx({ locationLat: -35, lastFrostDate: "2026-09-15", today: D("2027-01-10") });
    const fc = forecastPlanting(p, bed([p]), c)!;
    expect(fc.season).toBe(2026);
    // 1 Mar + 30…60 days: 31 Mar – 30 Apr.
    expect(fc.harvestMonths).toEqual(ym(2027, 2, 3));
    const g = [garden([bed([p])])];
    expect(plannedOf(g, c, 2026).totalKg).toBeCloseTo(CELL * 3, 6);
    expect(plannedOf(g, c, 2027).totalKg).toBe(0);
  });

  it("unknown plant and skipped plan: no forecast", () => {
    const unknown = planned("no-such-plant", ["0-0"], "2027-04-01");
    expect(forecastPlanting(unknown, bed([unknown]), ctx())).toBeNull();
    const skipped = pl("lettuce", ["0-0"], { status: "cleared", plannedDate: "2027-04-01", clearedDate: "2027-04-02" });
    expect(forecastPlanting(skipped, bed([skipped]), ctx())).toBeNull();
  });

  it("ignores cells outside the bed and on paths", () => {
    const p = planned("lettuce", ["0-0", "1-0", "9-9"], "2027-04-15");
    const fc = forecastPlanting(p, bed([p], { paths: ["1-0"] }), ctx())!;
    expect(fc.areaM2).toBeCloseTo(CELL, 6);
  });

  it("is deterministic: same input, same output", () => {
    const p = planned("tomato", ["0-0", "1-0"], "2027-05-29");
    const b = bed([growing("spinach", ["0-0"], "2027-05-01"), p]);
    expect(forecastPlanting(p, b, ctx())).toEqual(forecastPlanting(p, b, ctx()));
  });
});

describe("calculateSufficiency: planned series", () => {
  const now = D("2027-03-15");
  // Growing tomato (current), a cleared crop (history), a lettuce plan this season and a potato plan next season.
  const withPlans = () => garden([bed([
    growing("tomato", ["0-0"], "2027-03-01"),
    cleared("spinach", ["3-2"], "2026-04-01", "2026-05-30"),
    planned("lettuce", ["1-0", "2-0"], "2027-04-15"),
    planned("potato", ["0-2"], "2028-04-01"),
  ])]);
  const withoutPlans = () => garden([bed([
    growing("tomato", ["0-0"], "2027-03-01"),
    cleared("spinach", ["3-2"], "2026-04-01", "2026-05-30"),
  ])]);
  const run = (g: Garden, opts?: { season?: number }) => calculateSufficiency([g], plants, 2, 30, "2026-05-15", [], [], now, { locationLat: 48, ...opts });

  it("keeps the headline on current crops: plans change no figure of the forecast", () => {
    const a = run(withPlans());
    const b = run(withoutPlans());
    expect(a.plantYields).toEqual(b.plantYields);
    expect(a.totalYieldKg).toBe(b.totalYieldKg);
    expect(a.annualCoveragePercent).toBe(b.annualCoveragePercent);
    expect(a.nutrition).toEqual(b.nutrition);
    expect(a.monthlyFood.map((m) => m.totalKg)).toEqual(b.monthlyFood.map((m) => m.totalKg));
    expect(a.plantYields.map((y) => y.plantId)).toEqual(["tomato"]);
  });

  it("lists this season's plans apart, per crop and month; next season's and cleared ones stay out", () => {
    const r = run(withPlans());
    expect(r.planned.season).toBe(2027);
    expect(Object.keys(r.planned.byPlant)).toEqual(["lettuce"]);
    expect(r.planned.totalKg).toBeCloseTo(2 * CELL * 3, 6);
    // Rounded to 0,1 kg per month: 0,27 + 0,27 → 0,3 + 0,3.
    expect(Math.abs(r.monthlyFood[4].plannedKg + r.monthlyFood[5].plannedKg - r.planned.totalKg)).toBeLessThanOrEqual(0.1);
    expect(r.monthlyFood[4].plannedKg).toBeGreaterThan(0);
    expect(r.monthlyFood[0].plannedKg).toBe(0);
    expect(run(withoutPlans()).planned.totalKg).toBe(0);
  });

  it("picks another season on request", () => {
    const r = run(withPlans(), { season: 2028 });
    expect(Object.keys(r.planned.byPlant)).toEqual(["potato"]);
  });

  it("a planting counts as current or planned, never both: marking it planted moves it", () => {
    const plan = planned("lettuce", ["1-0"], "2027-04-15");
    const before = run(garden([bed([plan])]));
    expect(before.planned.byPlant.lettuce?.kg).toBeGreaterThan(0);
    expect(before.plantYields).toEqual([]);

    const promoted: Planting = { ...plan, status: "growing", plantedDate: "2027-04-15" };
    const after = run(garden([bed([promoted])]));
    expect(after.planned.byPlant.lettuce).toBeUndefined();
    expect(after.plantYields.map((y) => y.plantId)).toEqual(["lettuce"]);
    // Same crop, same area: the forecast moved over, it did not double.
    expect(after.plantYields[0].estimatedKg).toBeCloseTo(Math.round(before.planned.byPlant.lettuce.kg * 10) / 10, 6);
  });

  it("takes precomputed forecasts (one source with the page's hook) and gives the same result", () => {
    const g = withPlans();
    const list = plannedPlantingForecasts([g], { lastFrostDate: "2026-05-15", today: now, plantMap, locationLat: 48, gridCellSizeCm: 30 });
    expect(calculateSufficiency([g], plants, 2, 30, "2026-05-15", [], [], now, { locationLat: 48, planned: list })).toEqual(run(g));
  });

  it("draws only the harvest months of the shown year: garlic planned for October bears next year", () => {
    const g = garden([bed([planned("garlic", ["0-0"], "2027-10-15")])]);
    const r = run(g);
    expect(r.planned.totalKg).toBeGreaterThan(0); // counted in season 2027 …
    expect(r.monthlyFood.every((m) => m.plannedKg === 0)).toBe(true); // … but not drawn in 2027
    expect(plannedKgByMonth(plannedPlantingForecasts([g], { lastFrostDate: "2026-05-15", today: now, plantMap, locationLat: 48, gridCellSizeCm: 30 }), 2028)[5]).toBeGreaterThan(0);
  });

  it("south of the equator a harvest from December to February is drawn in January and February, not in this December", () => {
    // Tomato planned 15 Oct 2026: harvest 14 Dec 2026 until the autumn frost (≈ 12 Feb 2027).
    const g = garden([bed([planned("tomato", ["0-0"], "2026-10-15")])]);
    const south = (today: string) => calculateSufficiency([g], plants, 2, 30, "2026-09-15", [], [], D(today), { locationLat: -35 });
    const feb = south("2027-02-01");
    expect(feb.monthlyFood[0].plannedKg).toBeGreaterThan(0);
    expect(feb.monthlyFood[1].plannedKg).toBeGreaterThan(0);
    expect(feb.monthlyFood[11].plannedKg).toBe(0);
    // In March the window is over: not drawn in December 2027 or anywhere else.
    expect(south("2027-03-15").monthlyFood.every((m) => m.plannedKg === 0)).toBe(true);
  });

  it("a plan harvesting from the current month on is drawn in it", () => {
    // Lettuce planned 20 Apr (overdue on 20 May): harvest 20 May – 19 Jun.
    const g = garden([bed([planned("lettuce", ["0-0", "1-0"], "2027-04-20")])]);
    const r = calculateSufficiency([g], plants, 2, 30, "2026-05-15", [], [], D("2027-05-20"), { locationLat: 48 });
    expect(r.monthlyFood[4].plannedKg).toBeGreaterThan(0);
    expect(r.monthlyFood[5].plannedKg).toBeGreaterThan(0);
  });

  it("leaves out an overdue plan whose harvest window has already ended; perennials without a window stay", () => {
    const g = garden([bed([
      planned("lettuce", ["0-0"], "2027-01-10"), // harvest 9 Feb – 11 Mar: over on 20 May
      planned("asparagus", ["1-0"], "2027-01-10"),
    ])]);
    const r = calculateSufficiency([g], plants, 2, 30, "2026-05-15", [], [], D("2027-05-20"), { locationLat: 48 });
    expect(Object.keys(r.planned.byPlant)).toEqual(["asparagus"]);
    expect(r.monthlyFood.every((m) => m.plannedKg === 0)).toBe(true);
  });

  it("hasPlannedPlantings sees plans only", () => {
    expect(hasPlannedPlantings([withPlans()])).toBe(true);
    expect(hasPlannedPlantings([withoutPlans()])).toBe(false);
  });

  it("getCropPlan shows planned kg beside the forecast without counting it", () => {
    const base = { gardens: [withoutPlans()], plants: plantMap, gridCellSizeCm: 30, harvests: [], householdSize: 1, period: 2027, targets: { lettuce: 5, tomato: 10 } };
    const without = getCropPlan(base);
    const plan = getCropPlan({ ...base, plannedKg: { lettuce: 0.54 } });
    const lettuce = plan.rows.find((r) => r.plantId === "lettuce")!;
    expect(lettuce.plannedKg).toBe(0.54);
    expect(lettuce.forecastKg).toBe(0);
    expect(lettuce.deficitKg).toBe(5);
    expect(plan.plannedKg).toBe(0.54);
    expect(plan.forecastCoverage).toBe(without.forecastCoverage);
  });
});
