/**
 * Occupancy and conflict engine (design docs/design/seasonal-planning.md §2.2,
 * §3, §7 PR 2). Fixed dates throughout: `today` comes in through the context.
 */
import { describe, it, expect, afterEach } from "vitest";
import { addDays } from "date-fns";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Planting } from "@/types/garden";
import {
  bedAt, bedIssues, bedRotates, occupancy, plantingIssues, plantingSeason, plantingsAt, seasonOf, seasonStart, suggestPlannedDate, usableCells,
  type OccupancyCtx, type PlantingIssue,
} from "@/lib/occupancy";
import { getPhaseWindows, seasonFrost } from "@/lib/season";
import { validatePlacement } from "@/lib/placementValidation";
import { bedPlantAreas } from "@/lib/metrics";
import { forecastPlanting } from "@/lib/sufficiency";
import { familyOf, plantFamilyMap, ROTATION_BREAK_YEARS, rotationBreakYears } from "@/data/plantFamilies";
import { EPOCH, withPlantings } from "@/lib/plantings";

const plants = plantsData as Plant[];
const plantMap = new Map(plants.map((p) => [p.id, p]));

const D = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
};

function ctx(over: Partial<OccupancyCtx> = {}): OccupancyCtx {
  return { lastFrostDate: "2026-05-15", today: D("2026-03-01"), plantMap, locationLat: 48, gardenCreatedAt: "2025-03-10T09:00:00.000Z", ...over };
}

let n = 0;
function pl(plantId: string, cells: string[], fields: Partial<Planting>): Planting {
  return { id: fields.id ?? `p${++n}`, plantId, cells, status: "growing", updatedAt: EPOCH, ...fields };
}
const planned = (plantId: string, cells: string[], date: string, extra: Partial<Planting> = {}) => pl(plantId, cells, { status: "planned", plannedDate: date, ...extra });
const growing = (plantId: string, cells: string[], date?: string, extra: Partial<Planting> = {}) =>
  pl(plantId, cells, { status: "growing", ...(date ? { plantedDate: date, plannedDate: date } : {}), ...extra });
const cleared = (plantId: string, cells: string[], planted: string | undefined, clearedDate: string, extra: Partial<Planting> = {}) =>
  pl(plantId, cells, { status: "cleared", clearedDate, ...(planted ? { plantedDate: planted, plannedDate: planted } : {}), ...extra });

function bed(plantings: Planting[], extra: Partial<Bed> = {}): Bed {
  const base = { id: "b1", name: "Bed", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed", cells: [], plantings: [], ...extra } as Bed;
  return withPlantings(base, plantings);
}

const types = (issues: PlantingIssue[]) => issues.map((i) => i.type);
const issue = (issues: PlantingIssue[], type: PlantingIssue["type"]) => issues.find((i) => i.type === type);

// --- seasons -------------------------------------------------------------------------

describe("seasonOf / seasonStart", () => {
  it.each([
    ["2026-01-01", 48, 2026],
    ["2026-07-15", 48, 2026],
    ["2026-12-31", 48, 2026],
    ["2026-06-30", null, 2026],
    ["2026-06-30", -35, 2025],
    ["2026-07-01", -35, 2026],
    ["2027-03-01", -35, 2026],
    ["2027-06-30", -35, 2026],
  ] as const)("seasonOf(%s, lat %s) = %s", (iso, lat, season) => {
    expect(seasonOf(D(iso), lat)).toBe(season);
  });

  it("seasonStart is 1 Jan in the north (and without a location), 1 Jul in the south", () => {
    expect(seasonStart(2026, 48)).toEqual(D("2026-01-01"));
    expect(seasonStart("2026", null)).toEqual(D("2026-01-01"));
    expect(seasonStart(2026, -35)).toEqual(D("2026-07-01"));
  });

  it("seasonStart is the inverse of seasonOf on both hemispheres", () => {
    for (const lat of [48, -35]) {
      for (const season of [2025, 2026, 2027]) {
        const start = seasonStart(season, lat);
        expect(seasonOf(start, lat)).toBe(season);
        expect(seasonOf(addDays(start, -1), lat)).toBe(season - 1);
      }
    }
  });
});

// --- §2.2 occupancy table ----------------------------------------------------------------

describe("occupancy (§2.2 table)", () => {
  const b = bed([]);

  it("cleared: from plantedDate to clearedDate, slackEnd = end", () => {
    const o = occupancy(cleared("carrot", ["0-0"], "2026-04-01", "2026-06-10"), b, ctx());
    expect(o).toMatchObject({ start: D("2026-04-01"), end: D("2026-06-10"), slackEnd: D("2026-06-10") });
  });

  it("cleared without dates: from the start of its stored season", () => {
    const o = occupancy(cleared("carrot", ["0-0"], undefined, "2025-10-01", { season: "2025" }), b, ctx());
    expect(o).toMatchObject({ start: D("2025-01-01"), end: D("2025-10-01") });
    const south = occupancy(cleared("carrot", ["0-0"], undefined, "2026-04-01", { season: "2025" }), b, ctx({ locationLat: -35 }));
    expect(south.start).toEqual(D("2025-07-01"));
  });

  it("a skipped plan (cleared, never planted) starts at its plannedDate", () => {
    const o = occupancy(pl("carrot", ["0-0"], { status: "cleared", plannedDate: "2026-04-01", clearedDate: "2026-04-05" }), b, ctx());
    expect(o).toMatchObject({ start: D("2026-04-01"), end: D("2026-04-05") });
  });

  it("planned: plannedDate to the expected harvest end, slack to harvestOpenUntil (+21 days)", () => {
    // carrot: 60–80 days, not a continuous cropper
    const o = occupancy(planned("carrot", ["0-0"], "2027-04-01"), b, ctx());
    expect(o.start).toEqual(D("2027-04-01"));
    expect(o.harvest).toEqual({ start: D("2027-05-31"), end: D("2027-06-20"), frostCut: false });
    expect(o.end).toEqual(D("2027-06-20"));
    expect(o.slackEnd).toEqual(D("2027-07-11"));
  });

  it("growing with plantedDate: end = max(expectedEnd, today), never in the past", () => {
    const p = growing("carrot", ["0-0"], "2026-04-01");
    expect(occupancy(p, b, ctx({ today: D("2026-05-01") }))).toMatchObject({ end: D("2026-06-20"), slackEnd: D("2026-07-11") });
    // Past its late grace: it still occupies the cells through today.
    expect(occupancy(p, b, ctx({ today: D("2026-08-01") }))).toMatchObject({ start: D("2026-04-01"), end: D("2026-08-01"), slackEnd: D("2026-08-01") });
    // Between expected end and the grace: end = today, slack keeps the grace.
    expect(occupancy(p, b, ctx({ today: D("2026-07-01") }))).toMatchObject({ end: D("2026-07-01"), slackEnd: D("2026-07-11") });
  });

  it("growing without a date: starts at its stored season, ends at max(season fallback, today)", () => {
    const today = D("2026-05-01");
    const p = growing("carrot", ["0-0"], undefined, { season: "2026" });
    const o = occupancy(p, b, ctx({ today }));
    const fallback = getPhaseWindows(plantMap.get("carrot")!, seasonFrost("2026-05-15", today)).find((w) => w.phase === "harvest")!;
    expect(o.start).toEqual(D("2026-01-01"));
    expect(o.end).toEqual(fallback.end);
    expect(o.harvest).toMatchObject({ start: fallback.start, end: fallback.end });
    // Later in the year: today.
    expect(occupancy(p, b, ctx({ today: D("2026-11-20") })).end).toEqual(D("2026-11-20"));
  });

  it("growing without date or season: starts on the garden's creation day", () => {
    const o = occupancy(growing("carrot", ["0-0"]), b, ctx({ gardenCreatedAt: "2025-03-10T09:00:00.000Z" }));
    expect(o.start).toEqual(D("2025-03-10"));
  });

  it.each(["strawberry", "asparagus", "raspberry"])("perennial or no harvest window (%s), not cleared: open-ended", (id) => {
    const o = occupancy(growing(id, ["0-0"], "2025-04-01"), b, ctx());
    expect(o).toEqual({ start: D("2025-04-01"), end: null, slackEnd: null, harvest: null });
    expect(occupancy(planned(id, ["0-0"], "2027-04-01"), b, ctx()).end).toBeNull();
    // Once cleared the clearing date ends it.
    expect(occupancy(cleared(id, ["0-0"], "2025-04-01", "2026-09-01"), b, ctx()).end).toEqual(D("2026-09-01"));
  });

  it("a crop the catalog does not know (deleted custom plant) is open-ended until cleared", () => {
    expect(occupancy(growing("ghost", ["0-0"], "2026-04-01"), b, ctx()).end).toBeNull();
  });

  it("south of the equator a January planting gets the frost of the season that started in July", () => {
    // Season 2026 runs Jul 2026 – Jun 2027; last frost 20 Sep 2026, first frost +150 days = 17 Feb 2027.
    const c = ctx({ locationLat: -35, lastFrostDate: "2026-09-20", today: D("2026-12-01") });
    const o = occupancy(planned("tomato", ["0-0"], "2027-01-10"), b, c);
    // Harvest would start 11 Mar 2027, after that frost: the tender continuous cropper collapses to its start.
    expect(o.harvest).toEqual({ start: D("2027-03-11"), end: D("2027-03-11"), frostCut: true });
    // North with the same dates: the frost of 2027 applies (no shift).
    const north = occupancy(planned("tomato", ["0-0"], "2027-01-10"), b, ctx());
    expect(north.harvest!.start).toEqual(D("2027-03-11"));
  });
});

// --- plantingsAt / bedAt -------------------------------------------------------------------

describe("plantingsAt and bedAt", () => {
  it("shares are the part of the range a planting occupies; skipped plans never occupy", () => {
    const a = cleared("radish", ["0-0"], "2027-04-01", "2027-05-11");
    const b2 = planned("lettuce", ["0-0", "1-0"], "2027-05-21");
    const skipped = pl("kale", ["2-0"], { status: "cleared", plannedDate: "2027-05-01", clearedDate: "2027-05-02" });
    const at = plantingsAt(bed([a, b2, skipped]), D("2027-05-01"), D("2027-05-31"), ctx());
    const share = (id: string, key: string) => at.find((e) => e.planting.id === id && e.key === key)?.share;
    expect(share(a.id, "0-0")).toBeCloseTo(10 / 31, 2);
    expect(share(b2.id, "0-0")).toBeCloseTo(11 / 31, 2);
    expect(share(b2.id, "1-0")).toBeCloseTo(11 / 31, 2);
    expect(at.some((e) => e.planting.id === skipped.id)).toBe(false);
  });

  it("drops keys outside the bed or on a path (history may keep them)", () => {
    const old = cleared("carrot", ["0-0", "9-9", "1-1"], "2026-04-01", "2026-06-01");
    const at = plantingsAt(bed([old], { paths: ["1-1"] }), D("2026-05-01"), D("2026-05-31"), ctx());
    expect(at.map((e) => e.key)).toEqual(["0-0"]);
  });

  it("bedAt on a future month: an ordinary Bed that validatePlacement and bedPlantAreas accept", () => {
    const today = D("2027-03-01");
    const lettuce = growing("lettuce", ["0-0"], "2027-03-01"); // ends 30 Apr 2027
    const bean = planned("bean", ["1-0", "2-0"], "2027-06-05");
    const b = bed([lettuce, bean]);
    // Now: only the lettuce grows; the bean plan is invisible to the current view.
    expect(b.cells.map((cl) => cl.plantId)).toEqual(["lettuce"]);
    expect(validatePlacement("onion", 0, 1, b, plantMap, 30).issues.some((i) => i.type === "antagonist")).toBe(false);

    const june = bedAt(b, D("2027-06-01"), D("2027-06-30"), ctx({ today }));
    expect(june.bed.cells.map((cl) => [cl.cellX, cl.cellY, cl.plantId, cl.plantedDate, cl.plantingId])).toEqual([
      [1, 0, "bean", "2027-06-05", bean.id],
      [2, 0, "bean", "2027-06-05", bean.id],
    ]);
    expect(june.status.get("1-0")).toBe("planned");
    expect(june.status.has("0-0")).toBe(false);
    // Onion next to the planned beans: the existing rule sees them in June.
    const result = validatePlacement("onion", 1, 1, june.bed, plantMap, 30);
    expect(result.issues.map((i) => i.messageKey)).toContain("validation.antagonistDirect");
    expect(new Set(bedPlantAreas(june.bed, plantMap, 30).map((a) => a.plantId))).toEqual(new Set(["bean"]));
  });

  it("bedAt picks the planting with the largest share, lists the other in extra, marks overdue plans", () => {
    const today = D("2027-05-20");
    const a = cleared("radish", ["0-0"], "2027-04-01", "2027-05-11");
    const b2 = planned("lettuce", ["0-0"], "2027-05-15"); // overdue: its day has passed, still planned
    const view = bedAt(bed([a, b2]), D("2027-05-01"), D("2027-05-31"), ctx({ today }));
    expect(view.bed.cells).toHaveLength(1);
    expect(view.bed.cells[0].plantId).toBe("lettuce");
    expect(view.status.get("0-0")).toBe("overdue");
    expect(view.extra.get("0-0")!.map((p) => p.id)).toEqual([a.id]);
  });

  it("bedAt: on an equal share the later start (the crop taking over) wins, the earlier one goes to extra", () => {
    const a = cleared("radish", ["0-0"], "2026-04-01", "2026-04-16", { id: "a" });
    const b2 = cleared("lettuce", ["0-0"], "2026-04-16", "2026-05-20", { id: "b" });
    const view = bedAt(bed([a, b2]), D("2026-04-01"), D("2026-04-30"), ctx({ today: D("2026-06-01") }));
    const shares = plantingsAt(bed([a, b2]), D("2026-04-01"), D("2026-04-30"), ctx()).map((e) => e.share);
    expect(shares).toEqual([0.5, 0.5]);
    expect(view.bed.cells.map((cl) => cl.plantingId)).toEqual(["b"]);
    expect(view.extra.get("0-0")!.map((p) => p.id)).toEqual(["a"]);
  });

  it("bedAt on a past month shows history read from cleared plantings", () => {
    const old = cleared("carrot", ["0-0", "1-0"], "2025-04-01", "2025-07-01");
    const view = bedAt(bed([growing("garlic", ["0-0"], "2025-10-10")]), D("2025-05-01"), D("2025-05-31"), ctx());
    expect(view.bed.cells).toEqual([]);
    const withHistory = bedAt(bed([old, growing("garlic", ["0-0"], "2025-10-10")]), D("2025-05-01"), D("2025-05-31"), ctx());
    expect(withHistory.bed.cells.map((cl) => cl.plantId)).toEqual(["carrot", "carrot"]);
    expect(withHistory.status.get("0-0")).toBe("cleared");
  });
});

// --- §3.1 same cell ---------------------------------------------------------------------------

describe("plantingIssues: same cell (§3.1)", () => {
  // carrot planned 1 Apr 2027: ends 20 Jun, grace until 11 Jul.
  const carrot = () => planned("carrot", ["0-0", "1-0"], "2027-04-01", { id: "carrot" });

  it.each([
    ["overlap", "2027-06-10", ["overlap"], 10],
    ["same-day handover", "2027-06-20", ["tight"], undefined],
    ["inside the late grace", "2027-07-01", ["tight"], undefined],
    ["after the grace", "2027-07-11", [], undefined],
  ] as const)("%s: lettuce on %s", (_name, date, expected, days) => {
    const lettuce = planned("lettuce", ["1-0", "2-0"], date);
    const issues = plantingIssues(bed([carrot(), lettuce]), lettuce, ctx()).filter((i) => i.type === "overlap" || i.type === "tight");
    expect(types(issues)).toEqual(expected);
    if (days !== undefined) expect(issues[0].messageParams).toMatchObject({ count: days, other: "carrot", plant: "lettuce", cells: 1 });
    if (expected.length > 0) expect(issues[0]).toMatchObject({ otherId: "carrot", cells: ["1-0"] });
  });

  it("is symmetric: the earlier crop reports the overlap with the later one", () => {
    const lettuce = planned("lettuce", ["1-0"], "2027-06-10");
    const issues = plantingIssues(bed([carrot(), lettuce]), carrot(), ctx());
    expect(issue(issues, "overlap")!.messageParams).toMatchObject({ other: "lettuce", count: 10 });
  });

  it("a crop cleared before the next one starts: no issue, the real date replaces the estimate", () => {
    const done = cleared("carrot", ["0-0"], "2027-04-01", "2027-06-01");
    const next = planned("lettuce", ["0-0"], "2027-06-01");
    expect(plantingIssues(bed([done, next]), next, ctx())).toEqual([]);
  });

  it("two cleared plantings in the past are never reported", () => {
    const a = cleared("carrot", ["0-0"], "2026-04-01", "2026-07-01");
    const b2 = cleared("lettuce", ["0-0"], "2026-06-01", "2026-07-15");
    expect(types(plantingIssues(bed([a, b2]), b2, ctx({ today: D("2026-09-01") })))).toEqual([]);
  });

  it("a growing crop past its expected end ends today: a plan next month does not overlap, the crop gets clearOverdue", () => {
    const today = D("2026-08-01");
    const old = growing("carrot", ["0-0"], "2026-04-01", { id: "old" });
    const next = planned("spinach", ["0-0"], "2026-09-01");
    const b = bed([old, next]);
    expect(types(plantingIssues(b, next, ctx({ today })))).toEqual([]);
    const own = plantingIssues(b, old, ctx({ today }));
    expect(issue(own, "clearOverdue")).toMatchObject({ severity: "info", messageKey: "validation.clearOverdue", messageParams: { plant: "carrot", date: "2026-07-11" } });
    // Within its grace there is nothing to clear yet.
    expect(issue(plantingIssues(b, old, ctx({ today: D("2026-07-11") })), "clearOverdue")).toBeUndefined();
    // A plan before today still overlaps the crop that stands until today.
    const early = planned("spinach", ["0-0"], "2026-07-20");
    expect(issue(plantingIssues(bed([old, early]), early, ctx({ today })), "overlap")!.messageParams!.count).toBe(12);
  });

  it("perennials occupy their cells until cleared", () => {
    const straw = growing("strawberry", ["0-0", "1-0"], "2025-04-01", { id: "straw" });
    const plan = planned("lettuce", ["1-0"], "2027-04-01");
    const issues = plantingIssues(bed([straw, plan]), plan, ctx());
    expect(issues.find((i) => i.type === "occupied")).toMatchObject({ severity: "warning", messageKey: "validation.occupied", messageParams: { occupant: "strawberry", other: "strawberry" }, otherId: "straw", cells: ["1-0"] });
    expect(types(issues)).not.toContain("overlap");
  });

  it("a crop already cleared under a perennial that still stands is history, not an issue (either side)", () => {
    const straw = growing("strawberry", ["0-0", "1-0"], "2025-04-01", { id: "straw" });
    const lettuce = cleared("lettuce", ["0-0"], "2026-04-01", "2026-05-15", { id: "let" });
    const b = bed([straw, lettuce]);
    const c = ctx({ today: D("2026-08-01") });
    expect(plantingIssues(b, lettuce, c).filter((i) => i.otherId === "straw")).toEqual([]);
    expect(plantingIssues(b, straw, c).filter((i) => i.otherId === "let")).toEqual([]);
    // A plan under the strawberries is still reported.
    const plan = planned("lettuce", ["1-0"], "2026-09-01");
    expect(types(plantingIssues(bed([straw, lettuce, plan]), plan, c))).toContain("occupied");
  });

  it("undated legacy growing crop: occupies from its season start; a plan in its cells this season overlaps until today at least", () => {
    const today = D("2026-09-01");
    const legacy = growing("carrot", ["0-0"], undefined, { season: "2026", id: "legacy" });
    const plan = planned("spinach", ["0-0"], "2026-08-15");
    expect(issue(plantingIssues(bed([legacy, plan]), plan, ctx({ today })), "overlap")).toBeDefined();
    expect(plantingSeason(legacy, ctx())).toBe(2026);
    expect(plantingSeason(growing("carrot", ["0-0"]), ctx({ gardenCreatedAt: "2024-06-01T10:00:00.000Z" }))).toBe(2024);
  });

  it("skipped plans are ignored, and a skipped plan itself has no issues", () => {
    const skipped = pl("tomato", ["0-0"], { status: "cleared", plannedDate: "2026-05-20", clearedDate: "2026-05-25", id: "skipped" });
    const plan = planned("pepper", ["0-0"], "2027-05-20");
    const issues = plantingIssues(bed([skipped, plan]), plan, ctx());
    expect(issues.some((i) => i.otherId === "skipped")).toBe(false);
    expect(plantingIssues(bed([skipped, plan]), skipped, ctx())).toEqual([]);
    // An undated cleared row is legacy history (it grew), not a skipped plan.
    const legacy = cleared("tomato", ["0-0"], undefined, "2026-10-01", { season: "2026" });
    expect(types(plantingIssues(bed([legacy, plan]), plan, ctx()))).toContain("rotationSameFamily");
  });

  it("a prospective plan that is not stored yet is checked against the bed", () => {
    const plan = planned("lettuce", ["0-0"], "2027-06-10", { id: "new" });
    expect(types(plantingIssues(bed([carrot()]), plan, ctx()))).toContain("overlap");
  });
});

// --- §3.1 season fit ---------------------------------------------------------------------------

describe("plantingIssues: season fit (§3.1)", () => {
  // Last frost 15 May 2026, first frost +150 days = 12 Oct 2026.
  const fit = (p: Planting, c = ctx(), extra: Partial<Bed> = {}) => plantingIssues(bed([p], extra), p, c).filter((i) => ["tooLate", "tooEarly", "shortWindow"].includes(i.type));

  it("tooLate for a tender crop that is not a continuous cropper (bean, frostCut false)", () => {
    expect(fit(planned("bean", ["0-0"], "2026-08-20"))).toEqual([]); // harvest from 9 Oct
    const late = fit(planned("bean", ["0-0"], "2026-08-25")); // harvest from 14 Oct
    expect(late).toEqual([{ severity: "warning", type: "tooLate", messageKey: "validation.tooLate", messageParams: { plant: "bean", date: "2026-10-12" } }]);
  });

  it("tooLate for a continuous cropper collapsed to its start day (tomato), without a redundant shortWindow", () => {
    expect(types(fit(planned("tomato", ["0-0"], "2026-09-01")))).toEqual(["tooLate"]);
  });

  it("shortWindow for a tomato planted so late that less than 14 days of harvest remain", () => {
    // harvest from 5 Oct (6 Aug + 60 days), frost 12 Oct: 7 days
    const issues = fit(planned("tomato", ["0-0"], "2026-08-06"));
    expect(issues).toEqual([{ severity: "info", type: "shortWindow", messageKey: "validation.shortWindow", messageParams: { plant: "tomato", count: 7 } }]);
    expect(fit(planned("tomato", ["0-0"], "2026-07-20"))).toEqual([]); // 24 days
  });

  it("a bedding flower (never harvested) would only flower too late, and gets no harvest-days hint", () => {
    // Petunia: tender, blooms from 30 days. 15 Sep + 30 = 15 Oct, after the frost on 12 Oct.
    expect(fit(planned("petunia", ["0-0"], "2026-09-15"))).toEqual([
      { severity: "warning", type: "tooLate", messageKey: "validation.tooLateBloom", messageParams: { plant: "petunia", date: "2026-10-12" } },
    ]);
    // 5 Sep + 30 = 5 Oct: a tomato would get shortWindow, a bedding flower does not.
    expect(fit(planned("petunia", ["0-0"], "2026-09-05"))).toEqual([]);
  });

  it("no shortWindow for a tender crop whose window is short by nature, not cut by the frost", () => {
    // A tender, non-continuous crop with only 8 harvest days, planted mid-season.
    const shortCrop: Plant = { ...plantMap.get("pepper")!, id: "short_tender", harvestDaysMin: 50, harvestDaysMax: 58 };
    const c = ctx({ plantMap: new Map([...plantMap, ["short_tender", shortCrop]]) });
    const p = planned("short_tender", ["0-0"], "2026-06-01");
    expect(occupancy(p, bed([]), c).harvest).toMatchObject({ frostCut: false });
    expect(fit(p, c)).toEqual([]);
  });

  it("no season-fit rules for frost-hardy crops (kale) or a timely tender one", () => {
    expect(fit(planned("kale", ["0-0"], "2026-09-15"))).toEqual([]);
    expect(fit(planned("kale", ["0-0"], "2026-02-01"))).toEqual([]);
    expect(fit(planned("tomato", ["0-0"], "2026-05-29"))).toEqual([]);
  });

  it("tooEarly for a tender crop before the last frost, shifted by the bed's frost protection", () => {
    expect(fit(planned("tomato", ["0-0"], "2027-05-01"))).toEqual([{ severity: "warning", type: "tooEarly", messageKey: "validation.tooEarly", messageParams: { plant: "tomato", date: "2027-05-15" } }]);
    // A polytunnel protects for 3 weeks: from 24 Apr 2027.
    expect(fit(planned("tomato", ["0-0"], "2027-05-01"), ctx(), { environmentType: "polytunnel" })).toEqual([]);
    expect(fit(planned("tomato", ["0-0"], "2027-04-20"), ctx(), { environmentType: "polytunnel" })[0].messageParams!.date).toBe("2027-04-24");
  });

  it("frost protection also moves the first frost: tooLate later in a polytunnel", () => {
    expect(types(fit(planned("bean", ["0-0"], "2026-08-25"), ctx(), { environmentType: "polytunnel" }))).toEqual([]);
  });

  it("south of the equator a March planting uses the frost of the season that started the previous July", () => {
    // Season 2026: last frost 20 Sep 2026, first frost 17 Feb 2027.
    const south = ctx({ locationLat: -35, lastFrostDate: "2026-09-20", today: D("2026-12-01") });
    const issues = fit(planned("tomato", ["0-0"], "2027-03-01"), south);
    // Not tooEarly (that would be the frost of Sep 2027), but tooLate.
    expect(types(issues)).toEqual(["tooLate"]);
    expect(issues[0].messageParams!.date).toBe("2027-02-17");
    expect(fit(planned("tomato", ["0-0"], "2026-10-15"), south)).toEqual([]);
    expect(fit(planned("tomato", ["0-0"], "2026-09-01"), south)[0]).toMatchObject({ type: "tooEarly", messageParams: { date: "2026-09-20" } });
  });

  it("season fit applies to plans only, not to crops already in the ground", () => {
    expect(fit(growing("tomato", ["0-0"], "2026-05-01"))).toEqual([]);
  });
});

// --- §3.2 crop rotation ---------------------------------------------------------------------------

describe("plantingIssues: crop rotation (§3.2)", () => {
  const rot = (plantings: Planting[], p: Planting, c = ctx(), extra: Partial<Bed> = {}) =>
    plantingIssues(bed([...plantings, p], extra), p, c).filter((i) => i.type.startsWith("rotation") || i.type === "sameSeasonFamily");

  it("rotationSameFamily at cell level: last season's tomato in the same cell", () => {
    const issues = rot([cleared("tomato", ["0-0", "1-0"], "2026-05-20", "2026-10-01", { id: "t" })], planned("pepper", ["0-0"], "2027-05-29"));
    expect(issues).toEqual([{
      severity: "warning", type: "rotationSameFamily", messageKey: "validation.rotationSameFamily",
      messageParams: { plant: "pepper", other: "tomato", family: "solanaceae", level: "cell" }, otherId: "t", cells: ["0-0"],
    }]);
  });

  it("falls back to the whole bed when no predecessor shares a cell", () => {
    const issues = rot([cleared("tomato", ["0-0"], "2026-05-20", "2026-10-01")], planned("potato", ["3-2"], "2027-04-15"));
    expect(issues[0]).toMatchObject({ type: "rotationSameFamily", messageKey: "validation.rotationSameFamily_bed", messageParams: { level: "bed" } });
    expect(issues[0].cells).toBeUndefined();
  });

  it("cell-level predecessors win over the bed: carrot in these cells, tomato elsewhere", () => {
    const before = [cleared("tomato", ["0-0"], "2026-05-20", "2026-10-01"), cleared("carrot", ["3-2"], "2026-04-01", "2026-07-01")];
    expect(rot(before, planned("potato", ["3-2"], "2027-04-15"))).toEqual([]);
  });

  it.each(["container", "windowsill"] as const)("%s beds are exempt", (environmentType) => {
    expect(rot([cleared("tomato", ["0-0"], "2026-05-20", "2026-10-01")], planned("pepper", ["0-0"], "2027-05-29"), ctx(), { environmentType })).toEqual([]);
  });

  it("perennials and the family 'other' are exempt", () => {
    expect(rot([cleared("strawberry", ["0-0"], "2025-04-01", "2026-09-01")], planned("strawberry", ["0-0"], "2027-04-01"))).toEqual([]);
    expect(rot([cleared("winter_purslane", ["0-0"], "2026-09-01", "2026-12-01")], planned("winter_purslane", ["0-0"], "2027-09-01"))).toEqual([]);
    // A perennial predecessor does not count either.
    // Mint (lamiaceae, like basil) last season in the same cell: only the perennial filter keeps this quiet.
    expect(rot([cleared("mint", ["0-0"], "2026-04-01", "2026-09-01")], planned("basil", ["0-0"], "2027-05-29"))).toEqual([]);
  });

  it("rotationBreak: brassicas need 4 years, so cabbage two seasons ago in the same cell is flagged", () => {
    const issues = rot([cleared("cabbage", ["0-0"], "2025-04-01", "2025-08-01", { id: "cab" })], planned("broccoli", ["0-0"], "2027-04-01"));
    expect(issues).toEqual([{
      severity: "warning", type: "rotationBreak", messageKey: "validation.rotationBreak",
      messageParams: { plant: "broccoli", other: "cabbage", family: "brassicaceae", count: 2, years: 4 }, otherId: "cab", cells: ["0-0"],
    }]);
    // Three seasons ago is still inside the break, four is not.
    expect(rot([cleared("cabbage", ["0-0"], "2024-04-01", "2024-08-01")], planned("broccoli", ["0-0"], "2027-04-01"))[0].messageParams!.count).toBe(3);
    expect(rot([cleared("cabbage", ["0-0"], "2023-04-01", "2023-08-01")], planned("broccoli", ["0-0"], "2027-04-01"))).toEqual([]);
    // Only in a shared cell.
    expect(rot([cleared("cabbage", ["3-2"], "2025-04-01", "2025-08-01")], planned("broccoli", ["0-0"], "2027-04-01"))).toEqual([]);
  });

  it("a cell-level same-family warning replaces rotationBreak, a bed-level one does not", () => {
    const twoAgo = cleared("tomato", ["0-0"], "2025-05-20", "2025-10-01", { id: "t25" });
    // Cell level: last season's potato in the same cell covers it.
    expect(types(rot([twoAgo, cleared("potato", ["0-0"], "2026-04-01", "2026-08-01")], planned("pepper", ["0-0"], "2027-05-29")))).toEqual(["rotationSameFamily"]);
    // Bed level: last season's tomato stood elsewhere; the break in this cell is still reported.
    const issues = rot([twoAgo, cleared("tomato", ["3-2"], "2026-05-20", "2026-10-01")], planned("pepper", ["0-0"], "2027-05-29"));
    expect(types(issues)).toEqual(["rotationSameFamily", "rotationBreak"]);
    expect(issues[0].messageParams!.level).toBe("bed");
    expect(issues[1]).toMatchObject({ otherId: "t25", messageParams: { count: 2, years: 3 } });
  });

  it("rotationBreak: the default break of 2 years never reaches back two seasons (lettuce)", () => {
    expect(rot([cleared("lettuce", ["0-0"], "2025-04-01", "2025-06-01")], planned("lettuce", ["0-0"], "2027-04-01"))).toEqual([]);
  });

  it("rotationOrder: a heavy feeder after heavy feeders of another family suggests the medium feeders", () => {
    const issues = rot([cleared("pumpkin", ["0-0"], "2026-05-29", "2026-10-01")], planned("tomato", ["0-0"], "2027-05-29"));
    expect(issues).toEqual([{ severity: "info", type: "rotationOrder", messageKey: "validation.rotationOrder", messageParams: { plant: "tomato" } }]);
    // After a medium feeder: fine.
    expect(rot([cleared("carrot", ["0-0"], "2026-04-01", "2026-07-01")], planned("tomato", ["0-0"], "2027-05-29"))).toEqual([]);
  });

  it("sameSeasonFamily: brassica after brassica in the same cells within one season", () => {
    const radish = cleared("radish", ["0-0"], "2027-04-01", "2027-05-10", { id: "rad" });
    const issues = rot([radish], planned("kohlrabi", ["0-0"], "2027-06-01"));
    expect(issues).toEqual([{
      severity: "info", type: "sameSeasonFamily", messageKey: "validation.sameSeasonFamily",
      messageParams: { plant: "kohlrabi", other: "radish", family: "brassicaceae" }, otherId: "rad", cells: ["0-0"],
    }]);
  });

  it("southern hemisphere: a February crop belongs to the season that started the July before", () => {
    const tomato = cleared("tomato", ["0-0"], "2027-02-01", "2027-05-01");
    const pepper = planned("pepper", ["0-0"], "2027-10-15");
    const south = ctx({ locationLat: -35, lastFrostDate: "2026-09-20" });
    expect(types(rot([tomato], pepper, south))).toEqual(["rotationSameFamily"]);
    // North: both in 2027, so it is the same season.
    expect(types(rot([tomato], pepper, ctx()))).toEqual(["sameSeasonFamily"]);
  });

  it("undated legacy history counts with its stored season", () => {
    const legacy = cleared("cabbage", ["0-0"], undefined, "2026-10-01", { season: "2026", origin: "archive" });
    expect(types(rot([legacy], planned("kale", ["0-0"], "2027-04-01")))).toEqual(["rotationSameFamily"]);
  });
});

describe("bedIssues: which plantings are checked", () => {
  // Last season's cabbage, this season's radish (cleared) and kale (growing), all in one cell.
  const fixture = () => {
    const cabbage = cleared("cabbage", ["0-0"], "2025-04-15", "2025-08-30", { id: "cab" });
    const radish = cleared("radish", ["0-0"], "2026-04-01", "2026-05-10", { id: "rad" });
    const kale = growing("kale", ["0-0"], "2026-05-20", { id: "kale" });
    return bed([cabbage, radish, kale]);
  };
  const c = () => ctx({ today: D("2026-06-01") });

  it("by default checks growing and planned plantings only (cleared ones are history)", () => {
    const issues = bedIssues(fixture(), c());
    expect([...issues.keys()]).toEqual(["kale"]);
    expect(types(issues.get("kale")!)).toContain("rotationSameFamily");
  });

  it("with `include` checks the chosen plantings, cleared ones too; skipped plans never", () => {
    const b = fixture();
    const skipped = pl("pak_choi", ["0-0"], { id: "skip", status: "cleared", plannedDate: "2026-05-01", clearedDate: "2026-05-02" });
    const withSkip = withPlantings(b, [...b.plantings, skipped]);
    const issues = bedIssues(withSkip, c(), () => true);
    expect(types(issues.get("rad")!)).toContain("rotationSameFamily");
    expect(issues.has("kale")).toBe(true);
    expect(issues.has("skip")).toBe(false);
    expect(issues.has("cab")).toBe(false); // no season before it in this bed
    expect([...bedIssues(withSkip, c(), (p) => p.id === "rad").keys()]).toEqual(["rad"]);
  });
});

describe("bedRotates", () => {
  it("pots and windowsills do not rotate; every other bed does (perennials are exempt per planting)", () => {
    expect(bedRotates({ environmentType: "container" })).toBe(false);
    expect(bedRotates({ environmentType: "windowsill" })).toBe(false);
    expect(bedRotates({ environmentType: "outdoor_bed" })).toBe(true);
    expect(bedRotates({ environmentType: "greenhouse" })).toBe(true);
    expect(bedRotates({})).toBe(true);
  });
});

describe("ROTATION_BREAK_YEARS", () => {
  it("lists valid families with the documented breaks; others default to 2", () => {
    const families = new Set(Object.values(plantFamilyMap));
    for (const f of Object.keys(ROTATION_BREAK_YEARS)) expect(families.has(f as never)).toBe(true);
    expect(ROTATION_BREAK_YEARS).toEqual({ brassicaceae: 4, solanaceae: 3, fabaceae: 4, amaryllidaceae: 3, apiaceae: 3 });
    expect(rotationBreakYears(familyOf("lettuce"))).toBe(2);
  });
});

// --- suggestions ---------------------------------------------------------------------------

describe("suggestPlannedDate", () => {
  it("1. the predecessor's expected end when it falls in the month", () => {
    const b = bed([planned("carrot", ["0-0"], "2027-04-01")]); // ends 20 Jun 2027
    expect(suggestPlannedDate(b, "lettuce", ["0-0"], D("2027-06-01"), ctx())).toBe("2027-06-20");
  });

  it("1. a crop cleared during the month frees the cells on its clearing day", () => {
    const b = bed([cleared("radish", ["0-0"], "2027-04-01", "2027-05-12")]);
    expect(suggestPlannedDate(b, "lettuce", ["0-0"], D("2027-05-01"), ctx({ today: D("2027-05-20") }))).toBe("2027-05-12");
  });

  it("2. the plant's planting-out or sowing window start inside the month", () => {
    // tomato: transplant at frost + 2 weeks = 29 May 2027
    expect(suggestPlannedDate(bed([]), "tomato", ["0-0"], D("2027-05-01"), ctx())).toBe("2027-05-29");
  });

  it("3. the 1st of the month otherwise, also when the predecessor stays past the month", () => {
    expect(suggestPlannedDate(bed([]), "tomato", ["0-0"], D("2027-07-01"), ctx())).toBe("2027-07-01");
    const b = bed([planned("carrot", ["0-0"], "2027-04-01")]);
    expect(suggestPlannedDate(b, "lettuce", ["0-0"], D("2027-05-01"), ctx())).not.toBe("2027-06-20");
  });
});

// --- daylight saving ------------------------------------------------------------------------

describe("shares in calendar days across a daylight-saving change", () => {
  const original = process.env.TZ;
  afterEach(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it("Nov 1–16 and Nov 16–Dec 1 in New York (DST ends 1 Nov 2026) get equal shares; the later start wins", () => {
    process.env.TZ = "America/New_York";
    // The first half holds the 25-hour day: by milliseconds it would get the larger share.
    expect(D("2026-11-16").getTime() - D("2026-11-01").getTime()).toBe(15 * 86_400_000 + 3_600_000);
    const a = cleared("radish", ["0-0"], "2026-11-01", "2026-11-16", { id: "a" });
    const b2 = cleared("lettuce", ["0-0"], "2026-11-16", "2026-12-01", { id: "b" });
    const at = plantingsAt(bed([a, b2]), D("2026-11-01"), D("2026-11-30"), ctx({ today: D("2026-12-15") }));
    expect(at.map((e) => [e.planting.id, e.share])).toEqual([["a", 0.5], ["b", 0.5]]);
    const view = bedAt(bed([a, b2]), D("2026-11-01"), D("2026-11-30"), ctx({ today: D("2026-12-15") }));
    expect(view.bed.cells[0].plantingId).toBe("b");
  });
});

// --- batch and performance ------------------------------------------------------------------------

describe("bedIssues", () => {
  /** A 60-cell bed (10 × 6) with 11 seasons of history: two cleared rows per cell and season, plus current crops and plans. */
  function heavyBed(): Bed {
    const crops = ["tomato", "carrot", "cabbage", "bean", "lettuce", "onion", "beetroot", "pumpkin", "pea", "kale", "spinach"];
    const plantings: Planting[] = [];
    for (let season = 0; season < 11; season++) {
      const year = 2016 + season;
      for (let y = 0; y < 6; y++) {
        for (let x = 0; x < 10; x++) {
          // Two crops per cell and season: spring and summer.
          plantings.push(cleared(crops[(x + y + season) % crops.length], [`${x}-${y}`], `${year}-04-0${1 + (x % 9)}`, `${year}-06-1${y}`, { id: `s-${year}-${x}-${y}` }));
          plantings.push(cleared(crops[(x + 2 * y + season + 5) % crops.length], [`${x}-${y}`], `${year}-07-0${1 + (x % 9)}`, `${year}-09-2${y}`, { id: `h-${year}-${x}-${y}` }));
        }
      }
    }
    for (let x = 0; x < 10; x++) {
      plantings.push(growing(crops[x], [`${x}-0`, `${x}-1`, `${x}-2`], "2027-05-01", { id: `g-${x}` }));
      plantings.push(planned(crops[(x + 3) % crops.length], [`${x}-3`, `${x}-4`, `${x}-5`, `${x}-2`], "2027-08-15", { id: `p-${x}` }));
    }
    return bed(plantings, { width: 10, height: 6 });
  }

  it("skips cleared plantings, even ones plantingIssues would report", () => {
    const before = cleared("tomato", ["0-0"], "2026-05-20", "2026-10-01", { id: "t26" });
    const done = cleared("pepper", ["0-0"], "2027-05-29", "2027-09-01", { id: "done" });
    const b = bed([before, done]);
    const c = ctx({ today: D("2027-10-01") });
    expect(types(plantingIssues(b, done, c))).toContain("rotationSameFamily");
    expect(bedIssues(b, c).has("done")).toBe(false);
  });

  it("matches plantingIssues for every current planting", () => {
    const b = heavyBed();
    const c = ctx({ today: D("2027-06-01") });
    const batch = bedIssues(b, c);
    for (const p of b.plantings.filter((x) => x.status !== "cleared")) {
      expect(batch.get(p.id) ?? []).toEqual(plantingIssues(b, p, c));
    }
    expect(batch.size).toBeGreaterThan(0);
  });

  it("checks a 60-cell bed with 11 seasons (~1,340 rows) quickly", () => {
    const b = heavyBed();
    expect(b.plantings.length).toBe(1340);
    const c = ctx({ today: D("2027-06-01") });
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      bedIssues(b, c);
      best = Math.min(best, performance.now() - t0);
    }
    // Measured: 35–60 ms best of 3 on a desktop (vitest, jsdom, file run alone). The bound is generous so parallel CI load does not flake it.
    expect(best).toBeLessThan(1000);
  });
});


describe("usableCells", () => {
  it("counts in-bounds non-path cells; paths outside the bed are not subtracted", () => {
    const u = usableCells({ width: 3, height: 2, paths: ["1-0", "5-5", "-1-0", "x-y"] });
    expect(u.count).toBe(5);
    expect(u.has("0-0")).toBe(true);
    expect(u.has("1-0")).toBe(false);
    expect(u.has("2-1")).toBe(true);
  });

  it("rejects keys outside the bed, negative and non-integer keys", () => {
    const u = usableCells({ width: 3, height: 2 });
    for (const key of ["3-0", "0-2", "-1-0", "0--1", "1.5-0", "a-b", ""]) expect(u.has(key)).toBe(false);
  });

  it("floors fractional and ignores invalid sizes", () => {
    expect(usableCells({ width: 2.9, height: 2 }).count).toBe(4);
    expect(usableCells({ width: 2.9, height: 2 }).has("2-0")).toBe(false);
    expect(usableCells({ width: Number.NaN, height: 2 }).count).toBe(0);
    expect(usableCells({ width: -3, height: 2 }).count).toBe(0);
  });

  it("forecastPlanting: a path outside the bed does not change the density", () => {
    const c = { ...ctx({ today: D("2026-06-01") }), gridCellSizeCm: 30 };
    // 2 × 1 bed fully planted with tomato (0.35 m² each on 0.09 m² cells): scaled down to the usable area.
    const rows = [growing("tomato", ["0-0", "1-0"], "2026-05-15", { id: "t" })];
    const inside = forecastPlanting(rows[0], bed(rows, { width: 2, height: 1 }), c)!;
    const withStrayPath = forecastPlanting(rows[0], bed(rows, { width: 2, height: 1, paths: ["7-7"] }), c)!;
    expect(withStrayPath.areaM2).toBeCloseTo(inside.areaM2, 9);
    expect(inside.areaM2).toBeCloseTo(2 * 0.09, 9);
  });
});
