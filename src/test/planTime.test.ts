import { describe, it, expect } from "vitest";
import { formatAt, gardenSeasons, isPastMonth, monthRange, parseAt, seasonOpeningMonth, stepMonth } from "@/components/planner/planTime";
import type { Garden, Planting } from "@/types/garden";
import type { OccupancyCtx } from "@/lib/occupancy";

const ctx = (today: Date, locationLat: number | null = null, lastFrostDate = "2026-05-15"): OccupancyCtx => ({
  today, locationLat, lastFrostDate, plantMap: new Map(), gardenCreatedAt: "2025-03-01T10:00:00.000Z",
});

describe("parseAt / formatAt", () => {
  it("reads YYYY-MM as the first of that month", () => {
    expect(parseAt("2027-05")).toEqual(new Date(2027, 4, 1));
    expect(parseAt("2026-12")).toEqual(new Date(2026, 11, 1));
    expect(formatAt(new Date(2027, 4, 1))).toBe("2027-05");
  });

  it("treats missing, malformed and out-of-range values as Now", () => {
    for (const v of [null, undefined, "", "2027", "2027-5", "2027-13", "2027-00", "2027-05-01", " 2027-05", "abcd-ef", "1899-12", "2201-01"]) {
      expect(parseAt(v), String(v)).toBeNull();
    }
    expect(parseAt("1900-01")).toEqual(new Date(1900, 0, 1));
    expect(parseAt("2200-12")).toEqual(new Date(2200, 11, 1));
  });
});

describe("month helpers", () => {
  it("monthRange spans whole days, both ends included", () => {
    expect(monthRange(new Date(2027, 1, 14))).toEqual([new Date(2027, 1, 1), new Date(2027, 1, 28)]);
  });

  it("stepMonth crosses years", () => {
    expect(stepMonth(new Date(2026, 11, 1), 1)).toEqual(new Date(2027, 0, 1));
    expect(stepMonth(new Date(2027, 0, 31), -1)).toEqual(new Date(2026, 11, 1));
  });

  it("isPastMonth: only months that ended before today", () => {
    const today = new Date(2026, 3, 1, 10);
    expect(isPastMonth(new Date(2026, 2, 1), today)).toBe(true);
    expect(isPastMonth(new Date(2026, 3, 1), today)).toBe(false);
    expect(isPastMonth(new Date(2026, 4, 1), today)).toBe(false);
  });
});

describe("seasonOpeningMonth", () => {
  it("opens the running season at today's month", () => {
    expect(seasonOpeningMonth(2026, ctx(new Date(2026, 9, 20)))).toEqual(new Date(2026, 9, 1));
  });

  it("opens another season at its last-frost month", () => {
    expect(seasonOpeningMonth(2027, ctx(new Date(2026, 9, 20)))).toEqual(new Date(2027, 4, 1));
    expect(seasonOpeningMonth(2024, ctx(new Date(2026, 9, 20)))).toEqual(new Date(2024, 4, 1));
  });

  it("south of the equator a season runs July to June: the spring frost falls in its second half-year or first", () => {
    // Today Mar 2027 belongs to season 2026 (Jul 2026–Jun 2027).
    const south = ctx(new Date(2027, 2, 10), -35, "2026-09-20");
    expect(seasonOpeningMonth(2026, south)).toEqual(new Date(2027, 2, 1));
    // Season 2027 starts Jul 2027; its September frost is Sep 2027.
    expect(seasonOpeningMonth(2027, south)).toEqual(new Date(2027, 8, 1));
    // A northern-style May frost date moves into the season (May 2028 belongs to season 2027).
    expect(seasonOpeningMonth(2027, ctx(new Date(2027, 2, 10), -35, "2026-05-15"))).toEqual(new Date(2028, 4, 1));
  });
});

describe("gardenSeasons", () => {
  const planting = (over: Partial<Planting>): Planting => ({ id: "p", plantId: "lettuce", cells: ["0-0"], status: "growing", updatedAt: "1970-01-01T00:00:00.000Z", ...over });
  const garden = (plantings: Planting[]): Garden => ({
    id: "g", name: "G", season: "2026", createdAt: "2025-03-01T10:00:00.000Z", updatedAt: "",
    beds: [{ id: "b", name: "B", x: 0, y: 0, width: 2, height: 2, cells: [], plantings, environmentType: "outdoor_bed" }],
  } as Garden);

  it("lists this and next season even for an empty garden, newest first", () => {
    expect(gardenSeasons(undefined, ctx(new Date(2026, 3, 1)))).toEqual([2027, 2026]);
  });

  it("adds every season with history or plans, including undated rows by their season", () => {
    const g = garden([
      planting({ id: "a", status: "cleared", plantedDate: "2023-05-01", clearedDate: "2023-08-01" }),
      planting({ id: "b", status: "planned", plannedDate: "2029-04-01" }),
      planting({ id: "c", season: "2024" }),
    ]);
    expect(gardenSeasons(g, ctx(new Date(2026, 3, 1)))).toEqual([2029, 2027, 2026, 2024, 2023]);
  });
});
