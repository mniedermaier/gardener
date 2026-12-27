/**
 * Season analytics (design docs/design/seasonal-planning.md §6.3): harvest
 * attribution, planned vs actual, kg/m², plan adherence, bed use and the
 * productivity ranking, plus a coarse performance guard for a 10-year garden.
 */
import { describe, it, expect } from "vitest";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { HarvestEntry } from "@/types/harvest";
import { EPOCH, withPlantings } from "@/lib/plantings";
import { cachedOccupancy } from "@/lib/occupancy";
import { forecastPlanting } from "@/lib/sufficiency";
import {
  ADHERENCE_TOLERANCE_DAYS, attributeHarvest, bedUseByMonth, buildAttributionIndex, gardenAnalytics, planAdherence, rankCrops, timeNeighbours,
  type AnalyticsCtx, type SeasonAnalytics,
} from "@/lib/analytics";
import { rng } from "./plantingsFixtures";

const plants = plantsData as Plant[];
const plantMap = new Map(plants.map((p) => [p.id, p]));

const D = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
};

function ctx(over: Partial<AnalyticsCtx> = {}): AnalyticsCtx {
  return { lastFrostDate: "2026-05-15", today: D("2026-10-01"), plantMap, locationLat: 48, gardenCreatedAt: "2020-01-01T00:00:00.000Z", gridCellSizeCm: 30, ...over };
}

let n = 0;
function pl(plantId: string, cells: string[], fields: Partial<Planting>): Planting {
  return { id: fields.id ?? `p${++n}`, plantId, cells, status: "growing", updatedAt: EPOCH, ...fields };
}
const planned = (plantId: string, cells: string[], date: string, extra: Partial<Planting> = {}) => pl(plantId, cells, { status: "planned", plannedDate: date, ...extra });
const growing = (plantId: string, cells: string[], date: string, extra: Partial<Planting> = {}) => pl(plantId, cells, { status: "growing", plantedDate: date, plannedDate: date, ...extra });
const cleared = (plantId: string, cells: string[], planted: string, clearedDate: string, extra: Partial<Planting> = {}) =>
  pl(plantId, cells, { status: "cleared", plantedDate: planted, plannedDate: planted, clearedDate, ...extra });

function bed(id: string, plantings: Planting[], extra: Partial<Bed> = {}): Bed {
  return withPlantings({ id, name: `Bed ${id}`, x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [], ...extra } as Bed, plantings);
}
function garden(beds: Bed[]): Garden {
  return { id: "g", name: "G", season: "2026", beds, createdAt: "2020-01-01T00:00:00.000Z", updatedAt: EPOCH };
}
let h = 0;
const harvest = (bedId: string, plantId: string, date: string, grams: number | undefined, extra: Partial<HarvestEntry> = {}): HarvestEntry =>
  ({ id: `h${++h}`, gardenId: "g", bedId, plantId, date, ...(grams !== undefined ? { weightGrams: grams } : {}), ...extra });

// --- attribution -------------------------------------------------------------------------------

describe("attributeHarvest", () => {
  // Lettuce planted 1 Apr: harvest 1–31 May, open (late grace of 21 days) until 21 June.
  const spring = cleared("lettuce", ["0-0", "1-0"], "2026-04-01", "2026-06-10", { id: "spring" });
  // Second lettuce in the same bed from 1 June (overlapping the first one's last days).
  const summer = growing("lettuce", ["2-0"], "2026-06-01", { id: "summer" });
  const carrots = growing("carrot", ["3-0"], "2026-04-01", { id: "carrots" });
  const other = growing("lettuce", ["0-0"], "2026-04-01", { id: "other" });
  const c = ctx({ today: D("2026-06-15") });
  const index = buildAttributionIndex([bed("b1", [spring, summer, carrots]), bed("b2", [other])], c);
  const at = (date: string, extra: Partial<HarvestEntry> = {}) => attributeHarvest({ bedId: "b1", plantId: "lettuce", date, ...extra }, index);

  it.each([
    ["before any planting", "2026-03-31", null],
    ["on the planting day (window start, inclusive)", "2026-04-01", "spring"],
    ["inside the window", "2026-05-15", "spring"],
    ["the day before the successor starts", "2026-05-31", "spring"],
    ["both stand: the latest start wins", "2026-06-05", "summer"],
    ["on the cleared day of the first (still the later start)", "2026-06-10", "summer"],
  ] as const)("%s → %s", (_label, date, expected) => {
    expect(at(date)).toBe(expected);
  });

  it("a cleared planting takes harvests up to its clearedDate, not after it", () => {
    const only = buildAttributionIndex([bed("b1", [spring])], c);
    expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-06-10" }, only)).toBe("spring");
    expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-06-11" }, only)).toBeNull();
  });

  it("a growing planting's window ends at harvestOpenUntil (end + 21 days), even when today is long past it", () => {
    const g = growing("lettuce", ["0-0"], "2026-04-01", { id: "g" });
    for (const today of [D("2026-05-01"), D("2026-09-01")]) {
      const idx = buildAttributionIndex([bed("b1", [g])], ctx({ today }));
      // Harvest end 31 May + 21 days = 21 June.
      expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-06-21" }, idx)).toBe("g");
      expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-06-22" }, idx)).toBeNull();
      expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-08-31" }, idx)).toBeNull();
    }
  });

  it("wrong bed or wrong crop never matches", () => {
    expect(at("2026-05-15", { plantId: "tomato" })).toBeNull();
    expect(attributeHarvest({ bedId: "b2", plantId: "carrot", date: "2026-05-15" }, index)).toBeNull();
    expect(attributeHarvest({ bedId: "nope", plantId: "lettuce", date: "2026-05-15" }, index)).toBeNull();
    expect(attributeHarvest({ bedId: "", plantId: "lettuce", date: "2026-05-15" }, index)).toBeNull();
    expect(attributeHarvest({ bedId: "b2", plantId: "lettuce", date: "2026-05-15" }, index)).toBe("other");
  });

  it("an explicit plantingId wins over the window", () => {
    expect(at("2026-06-05", { plantingId: "spring" })).toBe("spring");
    // Even outside the window: the user said where it came from.
    expect(at("2026-09-01", { plantingId: "spring" })).toBe("spring");
  });

  it("an explicit plantingId of another bed or crop, or of a planting that is gone, falls back to the window", () => {
    expect(at("2026-05-15", { plantingId: "carrots" })).toBe("spring");
    expect(at("2026-05-15", { plantingId: "other" })).toBe("spring");
    expect(at("2026-05-15", { plantingId: "deleted" })).toBe("spring");
  });

  it("plans are no window candidates: an overdue plan never takes the harvests of the crop growing instead", () => {
    const plan = planned("lettuce", ["0-0"], "2026-04-01", { id: "plan" });
    const grows = growing("lettuce", ["1-0"], "2026-04-10", { id: "grows" });
    const idx = buildAttributionIndex([bed("b1", [plan, grows])], ctx({ today: D("2026-06-01") }));
    // As a candidate the plan (from 1 Apr) would take 5 Apr and, being an overdue plan, keep its window open.
    expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-05-20" }, idx)).toBe("grows");
    expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-04-05" }, idx)).toBeNull();
    // An explicit link to the plan still works.
    expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-05-20", plantingId: "plan" }, idx)).toBe("plan");
  });

  it("a planned perennial collects no later harvests", () => {
    const plan = planned("chives", ["0-0"], "2025-04-01", { id: "chv-plan" });
    const idx = buildAttributionIndex([bed("b1", [plan])], ctx({ today: D("2026-10-01") }));
    expect(attributeHarvest({ bedId: "b1", plantId: "chives", date: "2026-06-01" }, idx)).toBeNull();
  });

  it("skipped plans and invalid dates never match", () => {
    const skipped = pl("lettuce", ["0-0"], { id: "skip", status: "cleared", plannedDate: "2026-04-01", clearedDate: "2026-04-01" });
    const idx = buildAttributionIndex([bed("b1", [skipped])], c);
    expect(idx.byId.has("skip")).toBe(false);
    expect(attributeHarvest({ bedId: "b1", plantId: "lettuce", date: "2026-04-01", plantingId: "skip" }, idx)).toBeNull();
    expect(at("2026-02-31")).toBeNull();
    expect(at("garbage")).toBeNull();
  });

  it("never mutates the entry", () => {
    const entry = Object.freeze({ bedId: "b1", plantId: "lettuce", date: "2026-05-15" });
    expect(at(entry.date)).toBe("spring");
    expect(entry).toEqual({ bedId: "b1", plantId: "lettuce", date: "2026-05-15" });
  });
});

// --- planned vs actual ----------------------------------------------------------------------------

describe("gardenAnalytics: planned vs actual", () => {
  // 30 cm cells: lettuce 0.09 m² per cell × 3 kg/m² = 0.27 kg per cell.
  const lettuce = cleared("lettuce", ["0-0", "1-0"], "2026-04-01", "2026-06-10", { id: "let" });
  const carrots = cleared("carrot", ["0-1", "1-1", "2-1"], "2026-04-01", "2026-07-01", { id: "car" });
  const g = garden([bed("b1", [lettuce, carrots]), bed("b2", [])]);
  const harvests = [
    harvest("b1", "lettuce", "2026-05-10", 300),
    harvest("b1", "lettuce", "2026-05-20", 200, { plantingId: "let" }),
    harvest("b1", "carrot", "2026-06-20", 900),
    // No weight: counted as a harvest, no kg.
    harvest("b1", "carrot", "2026-06-25", undefined, { count: 12 }),
    // No matching planting (no lettuce in b2), from a deleted bed, and another garden's entry.
    harvest("b2", "lettuce", "2026-05-10", 100),
    harvest("gone", "carrot", "2026-06-01", 50),
    { ...harvest("x", "carrot", "2026-06-01", 999), gardenId: "other" },
  ];
  const a = gardenAnalytics(g, harvests, ctx());
  const s = a.season(2026);

  it("totals: forecast kg from forecastPlanting, recorded kg from this garden's weighed entries", () => {
    const expectedPlanned = forecastPlanting(lettuce, g.beds[0], ctx())!.kg + forecastPlanting(carrots, g.beds[0], ctx())!.kg;
    expect(s.totals.plannedKg).toBeCloseTo(expectedPlanned, 6);
    expect(s.totals.plannedKg).toBeCloseTo(2 * 0.27 + 3 * 0.09 * 4, 6);
    expect(s.totals.actualKg).toBeCloseTo(0.3 + 0.2 + 0.9 + 0.1 + 0.05, 6);
    expect(s.totals.harvests).toBe(6);
    expect(s.withoutWeight).toBe(1);
  });

  it("kg/m² = recorded kg ÷ credited planting area; null without area", () => {
    const area = 5 * 0.09;
    expect(s.totals.areaM2).toBeCloseTo(area, 6);
    expect(s.totals.actualKgPerM2).toBeCloseTo(1.55 / area, 6);
    expect(s.totals.plannedKgPerM2).toBeCloseTo(s.totals.plannedKg / area, 6);
    const crop = s.crops.find((c) => c.plantId === "lettuce")!;
    expect(crop.actualKgPerM2).toBeCloseTo(0.6 / 0.18, 6);
    const b2 = s.beds.find((b) => b.bedId === "b2")!;
    expect(b2.areaM2).toBe(0);
    expect(b2.actualKgPerM2).toBeNull();
  });

  it("per planting: only attributed harvests; per crop and bed: every harvest of the season", () => {
    const let_ = s.plantings.find((p) => p.plantingId === "let")!;
    expect(let_.actualKg).toBeCloseTo(0.5, 6);
    expect(let_.harvests).toBe(2);
    expect(s.crops.find((c) => c.plantId === "lettuce")!.actualKg).toBeCloseTo(0.6, 6);
    expect(s.beds.find((b) => b.bedId === "b1")!.actualKg).toBeCloseTo(1.4, 6);
    expect(s.beds.find((b) => b.bedId === "b2")!.actualKg).toBeCloseTo(0.1, 6);
    // Deleted bed: only in otherBedsKg; no planting in a live bed: unattributed.
    expect(s.unattributedKg).toBeCloseTo(0.1, 6);
    expect(s.otherBedsKg).toBeCloseTo(0.05, 6);
    expect(a.attribution.get(harvests[0].id)).toBe("let");
    expect(a.attribution.has(harvests[6].id)).toBe(false);
  });

  it("crops by recorded kg; beds in garden order", () => {
    expect(s.crops.map((c) => c.plantId)).toEqual(["carrot", "lettuce"]);
    expect(s.beds.map((b) => b.bedId)).toEqual(["b1", "b2"]);
  });

  it("a harvest counts in its planting's season, even in the next calendar year (north)", () => {
    const kale = cleared("kale", ["0-0"], "2026-07-01", "2027-01-20", { id: "kale" });
    const a2 = gardenAnalytics(garden([bed("b1", [kale])]), [harvest("b1", "kale", "2027-01-10", 400)], ctx({ today: D("2027-03-01") }));
    expect(a2.season(2026).totals.actualKg).toBeCloseTo(0.4, 6);
    expect(a2.seasons).toEqual([2026]);
  });

  it("a perennial counts its forecast in every season it stands, and its harvests in the season of their date", () => {
    const chives = growing("chives", ["0-0"], "2024-04-01", { id: "chv" });
    const a2 = gardenAnalytics(garden([bed("b1", [chives])]), [harvest("b1", "chives", "2025-06-01", 100), harvest("b1", "chives", "2026-06-01", 150)], ctx());
    expect(a2.seasons).toEqual([2026, 2025, 2024]);
    for (const year of [2024, 2025, 2026]) expect(a2.season(year).totals.plannedKg).toBeGreaterThan(0);
    expect(a2.season(2025).totals.actualKg).toBeCloseTo(0.1, 6);
    expect(a2.season(2026).totals.actualKg).toBeCloseTo(0.15, 6);
    expect(a2.season(2026).plantings[0].actualKg).toBeCloseTo(0.15, 6);
  });

  it("south of the equator a March harvest belongs to the season that began the July before", () => {
    const a2 = gardenAnalytics(garden([bed("b1", [])]), [harvest("b1", "tomato", "2027-03-01", 1000)], ctx({ locationLat: -35, today: D("2027-04-01") }));
    expect(a2.seasons).toEqual([2026]);
    expect(a2.season(2026).unattributedKg).toBeCloseTo(1, 6);
  });

  it("caches each season (same object on the second call) and lists extra seasons", () => {
    expect(a.season(2026)).toBe(s);
    expect(gardenAnalytics(g, [], ctx(), [2019]).seasons).toEqual([2026, 2019]);
  });

  it("a planned perennial counts in its own season only (it stands nowhere yet)", () => {
    const plan = planned("chives", ["0-0"], "2028-04-01", { id: "chv-plan" });
    const a2 = gardenAnalytics(garden([bed("b1", [plan])]), [], ctx());
    expect(a2.seasons).toEqual([2028]);
    expect(a2.season(2028).totals.plannedKg).toBeGreaterThan(0);
  });

  it("an annual never cleared stops taking harvests after harvestOpenUntil: later years count in their own season", () => {
    const stale = growing("tomato", ["0-0"], "2024-05-15", { id: "stale" });
    const hv = [harvest("b1", "tomato", "2024-08-01", 1000), harvest("b1", "tomato", "2026-08-01", 2000)];
    const a2 = gardenAnalytics(garden([bed("b1", [stale])]), hv, ctx({ today: D("2026-10-01") }));
    expect(a2.attribution.get(hv[0].id)).toBe("stale");
    expect(a2.attribution.get(hv[1].id)).toBeNull();
    expect(a2.season(2024).totals.actualKg).toBeCloseTo(1, 6);
    expect(a2.season(2026).totals.actualKg).toBeCloseTo(2, 6);
    expect(a2.season(2026).unattributedKg).toBeCloseTo(2, 6);
    // The stale crop's forecast stays in its own season only.
    expect(a2.season(2026).totals.plannedKg).toBe(0);
  });

  it("skipped plans add no forecast", () => {
    const skipped = pl("tomato", ["3-0"], { status: "cleared", plannedDate: "2026-05-01", clearedDate: "2026-05-02" });
    const a2 = gardenAnalytics(garden([bed("b1", [lettuce, skipped])]), [], ctx());
    expect(a2.season(2026).crops.map((c) => c.plantId)).toEqual(["lettuce"]);
  });
});

// --- adherence -------------------------------------------------------------------------------------

describe("planAdherence", () => {
  const today = D("2026-06-01");
  it("counts on time within the tolerance, early, late, skipped, open, overdue and unplanned", () => {
    const t = ADHERENCE_TOLERANCE_DAYS;
    const rows = [
      pl("lettuce", ["0-0"], { plannedDate: "2026-04-10", plantedDate: "2026-04-10" }),
      pl("lettuce", ["0-0"], { plannedDate: "2026-04-10", plantedDate: `2026-04-${10 + t}` }),
      pl("lettuce", ["0-0"], { plannedDate: "2026-04-10", plantedDate: `2026-04-${10 + t + 1}` }),
      pl("lettuce", ["0-0"], { plannedDate: "2026-04-20", plantedDate: "2026-04-01", status: "cleared", clearedDate: "2026-05-30" }),
      // Skipped: cleared, never planted, with a plan day (PR 2 decision).
      pl("lettuce", ["0-0"], { status: "cleared", plannedDate: "2026-05-01", clearedDate: "2026-05-05" }),
      planned("lettuce", ["0-0"], "2026-07-01"),
      planned("lettuce", ["0-0"], "2026-05-01"),
      // Planted without a plan (legacy / direct): not part of adherence.
      pl("lettuce", ["0-0"], { plantedDate: "2026-04-01" }),
    ];
    const a = planAdherence(rows, today);
    expect(a).toMatchObject({ plans: 7, onTime: 2, late: 1, early: 1, skipped: 1, open: 1, overdue: 1, unplanned: 1 });
    expect(a.meanDelayDays).toBeCloseTo((0 + t + (t + 1) - 19) / 4, 6);
  });

  it("no plans → zero counts and no mean", () => {
    expect(planAdherence([], today)).toMatchObject({ plans: 0, meanDelayDays: null });
  });

  it("is part of the season: only plantings whose own season it is", () => {
    const chives = growing("chives", ["0-0"], "2025-04-01");
    const lettuce = growing("lettuce", ["1-0"], "2026-04-15", { plannedDate: "2026-04-01" });
    const s = gardenAnalytics(garden([bed("b1", [chives, lettuce])]), [], ctx()).season(2026);
    expect(s.adherence).toMatchObject({ plans: 1, late: 1 });
  });
});

// --- bed use --------------------------------------------------------------------------------------

describe("bedUseByMonth", () => {
  it("cell-days per month ÷ usable cell-days; paths excluded; partial months count their days", () => {
    // 2 × 1 bed with one path: one usable cell. Planted 16 Apr, cleared 16 May (the day it is free).
    const b = bed("b1", [cleared("lettuce", ["0-0"], "2026-04-16", "2026-05-16")], { width: 2, height: 1, paths: ["1-0"] });
    const months = bedUseByMonth([b], 2026, ctx());
    expect(months.map((m) => m.month)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(months[3]).toMatchObject({ used: 15, usable: 30 });
    expect(months[3].ratio).toBeCloseTo(0.5, 6);
    expect(months[4]).toMatchObject({ used: 15, usable: 31 });
    expect(months[5].used).toBe(0);
  });

  it("a cell held by two plantings on the same days counts once; keys outside the bed and on paths never count", () => {
    const a = cleared("lettuce", ["0-0", "1-0", "9-9"], "2026-04-01", "2026-05-01");
    const b2 = cleared("radish", ["0-0"], "2026-04-11", "2026-04-21");
    const b = bed("b1", [a, b2], { width: 2, height: 1, paths: ["1-0"] });
    const april = bedUseByMonth([b], 2026, ctx())[3];
    expect(april).toMatchObject({ used: 30, usable: 30 });
  });

  it("skipped plans occupy nothing; plans count by their dates; a southern season starts in July", () => {
    const skipped = pl("lettuce", ["0-0"], { status: "cleared", plannedDate: "2026-04-01", clearedDate: "2026-04-01" });
    const plan = planned("lettuce", ["1-0"], "2026-08-01");
    const b = bed("b1", [skipped, plan], { width: 2, height: 1 });
    const north = bedUseByMonth([b], 2026, ctx({ today: D("2026-03-01") }));
    expect(north[3].used).toBe(0);
    expect(north[7].used).toBe(31);
    const south = bedUseByMonth([b], 2026, ctx({ locationLat: -35, today: D("2026-03-01") }));
    expect(south[0]).toMatchObject({ year: 2026, month: 6 });
    expect(south[1].used).toBe(31);
  });

  it("an overdue plan occupies nothing before today, then counts from today", () => {
    const plan = planned("lettuce", ["0-0"], "2026-04-01");
    const b = bed("b1", [plan], { width: 1, height: 1 });
    const months = bedUseByMonth([b], 2026, ctx({ today: D("2026-05-11") }));
    expect(months[3].used).toBe(0);
    // From 11 May to the expected end (1 Apr + 60 days = 31 May): 20 days in May.
    expect(months[4].used).toBe(20);
  });

  it("is in the season's figures with an overall ratio", () => {
    const b = bed("b1", [cleared("lettuce", ["0-0"], "2026-01-01", "2027-01-01")], { width: 1, height: 1 });
    const s = gardenAnalytics(garden([b]), [], ctx()).season(2026);
    expect(s.bedUseRatio).toBeCloseTo(1, 6);
  });
});

// --- ranking --------------------------------------------------------------------------------------

describe("rankCrops", () => {
  /** `weighed` = the garden's recorded kg that season (default: the crops' sum). */
  const season = (year: number, crops: Array<[string, number, number]>, weighed?: number): Pick<SeasonAnalytics, "season" | "crops" | "totals"> => ({
    season: year,
    totals: { plannedKg: 0, actualKg: weighed ?? crops.reduce((a, [, kg]) => a + kg, 0), areaM2: 0, actualKgPerM2: null, plannedKgPerM2: null, harvests: 0 },
    crops: crops.map(([plantId, kg, area]) => ({ plantId, plannedKg: 0, actualKg: kg, areaM2: area, actualKgPerM2: area > 0 ? kg / area : null, plannedKgPerM2: null, harvests: 1 })),
  });

  it("needs two seasons: one season ranks nothing and says how many count", () => {
    const r = rankCrops([season(2025, [["lettuce", 2, 1], ["carrot", 3, 1]])], 2026);
    expect(r).toMatchObject({ enoughSeasons: false, rows: [], seasons: [2025] });
    expect(r.single).toEqual(["carrot", "lettuce"]);
  });

  it("ranks crops with two or more seasons by mean kg/m², with best season and change", () => {
    const r = rankCrops([
      season(2024, [["lettuce", 2, 1], ["carrot", 6, 2]]),
      season(2025, [["lettuce", 4, 1], ["carrot", 2, 2], ["tomato", 8, 1]]),
    ], 2026);
    expect(r.enoughSeasons).toBe(true);
    expect(r.rows.map((x) => x.plantId)).toEqual(["lettuce", "carrot"]);
    expect(r.rows[0]).toMatchObject({ meanKgPerM2: 3, best: { season: 2025, kgPerM2: 4 }, change: 2 });
    expect(r.rows[1]).toMatchObject({ meanKgPerM2: 2, best: { season: 2024, kgPerM2: 3 }, change: -2 });
    expect(r.single).toEqual(["tomato"]);
  });

  it("a past season counts only with a weighed harvest in the garden; then a crop without harvest counts at 0", () => {
    const r = rankCrops([
      // Nothing weighed in the garden: says nothing, not counted.
      season(2023, [["lettuce", 0, 1]], 0),
      // Something else was weighed: the lettuce failed (0 kg/m²) and counts.
      season(2024, [["lettuce", 0, 1], ["carrot", 2, 1]]),
      season(2025, [["lettuce", 3, 1]]),
    ], 2026);
    expect(r.seasons).toEqual([2024, 2025]);
    expect(r.rows.map((x) => [x.plantId, x.seasons.map((y) => y.season)])).toEqual([["lettuce", [2024, 2025]]]);
    expect(r.single).toEqual(["carrot"]);
  });

  it("the running season counts only with harvests, is marked running and is left out of best and change; future seasons never count", () => {
    const r = rankCrops([
      season(2024, [["lettuce", 2, 1]]),
      season(2025, [["lettuce", 3, 1]]),
      season(2026, [["lettuce", 9, 1], ["carrot", 0, 1]]),
      season(2027, [["lettuce", 5, 1]]),
    ], 2026);
    expect(r.seasons).toEqual([2024, 2025, 2026]);
    const row = r.rows[0];
    expect(row.seasons.map((x) => [x.season, x.running])).toEqual([[2024, false], [2025, false], [2026, true]]);
    expect(row.best).toEqual({ season: 2025, kgPerM2: 3 });
    // Mean over the finished seasons only (2 and 3), not the running 9.
    expect(row.meanKgPerM2).toBeCloseTo(2.5, 6);
    expect(row.change).toBeCloseTo(1, 6);
    expect(r.single).toEqual([]);
  });

  it("no change with fewer than two finished seasons", () => {
    const r = rankCrops([season(2025, [["lettuce", 2, 1]]), season(2026, [["lettuce", 1, 1]])], 2026);
    expect(r.rows[0]).toMatchObject({ change: null, best: { season: 2025, kgPerM2: 2 }, meanKgPerM2: 2 });
  });

  it("works through gardenAnalytics across years", () => {
    const rows = [cleared("lettuce", ["0-0"], "2024-04-01", "2024-06-01"), cleared("lettuce", ["0-0"], "2025-04-01", "2025-06-01")];
    const a = gardenAnalytics(garden([bed("b1", rows)]), [harvest("b1", "lettuce", "2024-05-10", 180), harvest("b1", "lettuce", "2025-05-10", 360)], ctx());
    const r = a.ranking();
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].seasons.map((s) => s.kgPerM2)).toEqual([expect.closeTo(2, 6), expect.closeTo(4, 6)]);
    expect(a.ranking()).toBe(r);
  });
});

// --- bedding flowers ------------------------------------------------------------------------------

describe("bedding flowers in the season review", () => {
  // Lettuce in both years, a petunia beside it in 2025 and 2026.
  const rows = () => [
    cleared("lettuce", ["0-0"], "2025-04-01", "2025-06-01"), cleared("petunia", ["1-0"], "2025-05-20", "2025-09-30"),
    cleared("lettuce", ["0-0"], "2026-04-01", "2026-06-01"), growing("petunia", ["1-0"], "2026-05-20"),
  ];
  const lettuceOnly = () => rows().filter((p) => p.plantId === "lettuce");
  const logs = [harvest("b1", "lettuce", "2025-05-10", 180), harvest("b1", "lettuce", "2026-05-10", 360)];

  it("an unlogged petunia has no planned-vs-harvested row; the edible rows and the ranking are unchanged", () => {
    const a = gardenAnalytics(garden([bed("b1", rows())]), logs, ctx());
    const without = gardenAnalytics(garden([bed("b1", lettuceOnly())]), logs, ctx());
    expect(a.season(2026).crops.map((c) => c.plantId)).toEqual(["lettuce"]);
    expect(a.season(2026).crops).toEqual(without.season(2026).crops);
    expect(a.ranking().rows).toEqual(without.ranking().rows);
  });

  it("a petunia with a logged harvest gets its row", () => {
    const a = gardenAnalytics(garden([bed("b1", rows())]), [...logs, harvest("b1", "petunia", "2026-07-01", 50)], ctx());
    expect(a.season(2026).crops.map((c) => c.plantId).sort()).toEqual(["lettuce", "petunia"]);
  });
});

// --- performance ----------------------------------------------------------------------------------

describe("a 10-year garden", () => {
  const PLANTS = ["carrot", "lettuce", "onion", "beetroot", "spinach", "radish", "kale", "leek"];
  /** The §5.4 heavy user: 20 beds of 60 cells, 15 blocks a year for 10 years (3,000 plantings), 3 harvests each. */
  function heavy() {
    const r = rng(7);
    const day = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const beds: Bed[] = [];
    const harvests: HarvestEntry[] = [];
    let id = 0;
    for (let b = 0; b < 20; b++) {
      const plantings: Planting[] = [];
      for (let year = 2017; year <= 2026; year++) {
        for (let cycle = 0; cycle < 3; cycle++) {
          for (let block = 0; block < 5; block++) {
            const cells = Array.from({ length: 12 }, (_, i) => `${block * 2 + (i % 2)}-${Math.floor(i / 2)}`);
            const date = day(year, 3 + cycle * 3, 1 + block);
            const plantId = r.pick(PLANTS);
            const current = year === 2026 && cycle === 2;
            plantings.push(current ? growing(plantId, cells, date, { id: `x${id++}` }) : cleared(plantId, cells, date, day(year, 5 + cycle * 3, 10 + block), { id: `x${id++}` }));
            for (let k = 0; k < 3; k++) harvests.push(harvest(`b${b}`, plantId, day(year, 5 + cycle * 3, 1 + k), 400));
          }
        }
      }
      beds.push(bed(`b${b}`, plantings, { width: 10, height: 6 }));
    }
    return { g: garden(beds), harvests };
  }
  const { g, harvests } = heavy();
  const c = ctx({ today: D("2026-10-01") });

  it("timeNeighbours gives the same forecast as the full bed", () => {
    const b = g.beds[3];
    const occOf = cachedOccupancy();
    for (const p of b.plantings.filter((_, i) => i % 7 === 0)) {
      expect(forecastPlanting(p, timeNeighbours(b, p, c, occOf), c, occOf)).toEqual(forecastPlanting(p, b, c));
    }
  });

  it("timeNeighbours: same forecast with perennials, plans, undated rows and shared cells", () => {
    const rows = [
      growing("chives", ["0-0", "1-0"], "2019-04-01"),
      cleared("strawberry", ["2-0"], "2018-04-01", "2025-09-01"),
      cleared("lettuce", ["0-1", "1-1"], "2026-03-01", "2026-05-20"),
      // Shares 1-1 with the lettuce for a week, and 0-0 with the chives.
      cleared("radish", ["1-1", "0-0"], "2026-05-13", "2026-06-10"),
      growing("tomato", ["2-1", "3-1"], "2026-05-15"),
      planned("lettuce", ["0-1", "1-1"], "2026-11-01"),
      planned("kale", ["3-0"], "2027-04-01"),
      pl("carrot", ["3-2"], { status: "growing", season: "2026" }),
      pl("onion", ["2-2"], { status: "cleared", plannedDate: "2026-04-01", clearedDate: "2026-04-02" }),
    ];
    const b = bed("tn", [...g.beds[0].plantings.slice(0, 40), ...rows], { width: 10, height: 6 });
    for (const today of [D("2026-06-01"), D("2026-12-01")]) {
      const c2 = ctx({ today });
      const occOf = cachedOccupancy();
      for (const p of rows) expect(forecastPlanting(p, timeNeighbours(b, p, c2, occOf), c2, occOf)).toEqual(forecastPlanting(p, b, c2));
    }
  });

  it("builds, shows a season and ranks 10 years quickly (best of 3)", () => {
    let best = Infinity;
    let a = gardenAnalytics(g, harvests, c);
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      a = gardenAnalytics(g, harvests, c);
      a.season(2026);
      a.ranking();
      best = Math.min(best, performance.now() - t0);
    }
    expect(a.seasons).toHaveLength(10);
    expect(a.ranking().rows.length).toBeGreaterThan(0);
    // Measured ~350 ms best of 3 (vitest, jsdom, file alone) for 3,000 plantings and 9,000 harvests,
    // ~45 ms of it for one season. Generous bound: guards against quadratic regressions only.
    expect(best).toBeLessThan(4000);
    // Four runs under a loaded full suite can pass vitest's default 5 s.
  }, 30_000);
});
