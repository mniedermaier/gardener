import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useStore } from "@/store";
import type { Bed, Garden, Planting, SeasonArchive } from "@/types/garden";
import type { Plant } from "@/types/plant";
import plantsData from "@/data/plants.json";
import { normalizeGardens, stripArchive, withPlantings } from "@/lib/plantings";
import {
  defaultEndSeasonIds, endOfThisWeek, endSeasonItems, gardenSeasonsList, historySeasonCount, occupantsOf, plansDueBy, seasonMiddleMonth,
} from "@/lib/lifecycle";
import type { OccupancyCtx } from "@/lib/occupancy";
import { checkInvariants, clone } from "./plantingsFixtures";

/**
 * Lifecycle of plantings (seasonal planning PR 4, design §4.4): mark planted
 * (promotePlanting), clear, turn into plan, end of season, the Seasons list
 * and the archive stripping.
 */

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const ctxAt = (today: Date, over: Partial<OccupancyCtx> = {}): OccupancyCtx => ({
  lastFrostDate: "2026-05-15", today, plantMap, locationLat: 48, gardenCreatedAt: "2025-01-01T00:00:00.000Z", ...over,
});

let gid = "";
let bid = "";
const store = () => useStore.getState();
const garden = (): Garden => store().gardens.find((g) => g.id === gid)!;
const bed = (): Bed => garden().beds.find((b) => b.id === bid)!;
const byPlant = (plantId: string, status?: Planting["status"]) => bed().plantings.filter((p) => p.plantId === plantId && (!status || p.status === status));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 4, 10, 10));
  useStore.setState({ gardens: [], seasonArchives: [] });
  gid = store().addGarden("G");
  store().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed" });
  bid = garden().beds[0].id;
});
afterEach(() => vi.useRealTimers());

describe("promotePlanting", () => {
  it("marks the whole plan planted: same id, growing, plantedDate set, plannedDate kept, cells derived", () => {
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "2-0"], plannedDate: "2026-05-12" })!;
    expect(bed().cells).toEqual([]);
    const promoted = store().promotePlanting(gid, bid, id, "2026-05-09");
    expect(promoted).toBe(id);
    expect(bed().plantings.find((p) => p.id === id)).toMatchObject({ status: "growing", plantedDate: "2026-05-09", plannedDate: "2026-05-12" });
    expect(bed().cells.map((c) => [c.cellX, c.plantId, c.plantingId])).toEqual([[1, "lettuce", id], [2, "lettuce", id]]);
    checkInvariants(store().gardens);
  });

  it("defaults to today and never plants in the future", () => {
    const a = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-20" })!;
    const b = store().addPlanting(gid, bid, { plantId: "radish", cells: ["2-0"], plannedDate: "2026-05-20" })!;
    store().promotePlanting(gid, bid, a);
    store().promotePlanting(gid, bid, b, "2026-06-01");
    expect(bed().plantings.find((p) => p.id === a)!.plantedDate).toBe("2026-05-10");
    expect(bed().plantings.find((p) => p.id === b)!.plantedDate).toBe("2026-05-10");
  });

  it("promoting some cells splits the block: the rest stays planned under the original id", () => {
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0", "1-0", "2-0"], plannedDate: "2026-05-12" })!;
    const promoted = store().promotePlanting(gid, bid, id, "2026-05-10", ["1-0"])!;
    expect(promoted).not.toBe(id);
    const plan = bed().plantings.find((p) => p.id === id)!;
    const growing = bed().plantings.find((p) => p.id === promoted)!;
    expect(plan).toMatchObject({ status: "planned", cells: ["0-0", "2-0"] });
    expect(growing).toMatchObject({ status: "growing", cells: ["1-0"], plantedDate: "2026-05-10", plannedDate: "2026-05-12" });
    // The new block follows its origin.
    expect(bed().plantings.indexOf(growing)).toBe(bed().plantings.indexOf(plan) + 1);
    checkInvariants(store().gardens);
  });

  it("clears the growing crop on the promoted cells on the planting day (split when partial); undo restores the snapshot", () => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    store().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    const radishId = byPlant("radish")[0].id;
    expect(byPlant("radish")[0].cells).toEqual(["0-0", "1-0"]);
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "2-0"], plannedDate: "2026-05-10" })!;
    expect(occupantsOf(bed().plantings, ["1-0", "2-0"], id, bed()).map((o) => [o.planting.plantId, o.keys])).toEqual([["radish", ["1-0"]]]);
    const before = bed().plantings;

    store().promotePlanting(gid, bid, id, "2026-05-08");
    const radishGrowing = byPlant("radish", "growing");
    const radishCleared = byPlant("radish", "cleared");
    expect(radishGrowing).toMatchObject([{ id: radishId, cells: ["0-0"] }]);
    expect(radishCleared).toMatchObject([{ cells: ["1-0"], clearedDate: "2026-05-08", plantedDate: "2026-04-01" }]);
    expect(radishCleared[0].id).not.toBe(radishId);
    expect(bed().cells.map((c) => `${c.cellX}-${c.cellY}:${c.plantId}`).sort()).toEqual(["0-0:radish", "1-0:lettuce", "2-0:lettuce"]);
    checkInvariants(store().gardens);

    store().setBedPlantings(gid, bid, before);
    expect(bed().plantings).toEqual(before);
    expect(bed().cells.map((c) => c.plantId)).toEqual(["radish", "radish"]);
  });

  it("an occupant planted after the planting day is cleared on its own planting day, never before it", () => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-05-05" });
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0"], plannedDate: "2026-05-01" })!;
    store().promotePlanting(gid, bid, id, "2026-05-02");
    expect(byPlant("radish")[0]).toMatchObject({ status: "cleared", clearedDate: "2026-05-05" });
  });

  it("does nothing for an unknown id, a growing planting or keys outside the plan", () => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish" });
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-12" })!;
    const before = bed();
    expect(store().promotePlanting(gid, bid, "nope")).toBeNull();
    expect(store().promotePlanting(gid, bid, byPlant("radish")[0].id)).toBeNull();
    expect(store().promotePlanting(gid, bid, id, undefined, ["3-1"])).toBeNull();
    expect(bed()).toEqual(before);
  });
});

describe("clearPlanting", () => {
  it("moves a growing crop into history with a cleared date (default today); Remove still deletes", () => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    store().setCell(gid, bid, { cellX: 3, cellY: 1, plantId: "kale", plantedDate: "2026-04-01" });
    const radish = byPlant("radish")[0];
    store().clearPlanting(gid, bid, radish.id);
    expect(bed().plantings.find((p) => p.id === radish.id)).toMatchObject({ status: "cleared", clearedDate: "2026-05-10", plantedDate: "2026-04-01" });
    expect(bed().cells.map((c) => c.plantId)).toEqual(["kale"]);
    store().removeCell(gid, bid, 3, 1);
    expect(byPlant("kale")).toEqual([]);
    checkInvariants(store().gardens);
  });

  it("clears only the given cells (split), never before the crop went in, never in the future", () => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    store().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    const radish = byPlant("radish")[0];
    store().clearPlanting(gid, bid, radish.id, "2026-03-01", ["1-0"]);
    expect(byPlant("radish", "growing")).toMatchObject([{ id: radish.id, cells: ["0-0"] }]);
    expect(byPlant("radish", "cleared")).toMatchObject([{ cells: ["1-0"], clearedDate: "2026-04-01" }]);
    store().clearPlanting(gid, bid, radish.id, "2027-01-01");
    expect(bed().plantings.find((p) => p.id === radish.id)!.clearedDate).toBe("2026-05-10");
    checkInvariants(store().gardens);
  });

  it("skipPlanting is reused for plans: cleared without plantedDate", () => {
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-12" })!;
    store().skipPlanting(gid, bid, id);
    const p = bed().plantings.find((x) => x.id === id)!;
    expect(p).toMatchObject({ status: "cleared", clearedDate: "2026-05-10", plannedDate: "2026-05-12" });
    expect(p.plantedDate).toBeUndefined();
  });
});

describe("turnIntoPlan", () => {
  it("turns a growing crop with a future planting day into a plan for that day; others are left alone", () => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-06-01" });
    store().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "radish", plantedDate: "2026-05-01" });
    const tomato = byPlant("tomato")[0];
    const radish = byPlant("radish")[0];
    store().turnIntoPlan(gid, bid, tomato.id);
    store().turnIntoPlan(gid, bid, radish.id);
    const plan = bed().plantings.find((p) => p.id === tomato.id)!;
    expect(plan).toMatchObject({ status: "planned", plannedDate: "2026-06-01" });
    expect(plan.plantedDate).toBeUndefined();
    expect(bed().plantings.find((p) => p.id === radish.id)!.status).toBe("growing");
    expect(bed().cells.map((c) => c.plantId)).toEqual(["radish"]);
    checkInvariants(store().gardens);
  });
});

describe("endSeason", () => {
  beforeEach(() => vi.setSystemTime(new Date(2026, 9, 15, 10)));

  function seedSeason() {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "strawberry", plantedDate: "2025-04-01" });
    store().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "leek", plantedDate: "2026-07-15" });
    store().setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "radish", plantedDate: "2026-08-01" });
    store().addPlanting(gid, bid, { plantId: "garlic", cells: ["3-0"], plannedDate: "2026-10-20" });
  }

  it("proposes: perennials stay, open harvests stay by default, finished crops are cleared", () => {
    seedSeason();
    const items = endSeasonItems(garden(), ctxAt(new Date(2026, 9, 15)));
    expect(Object.fromEntries(items.map((i) => [i.planting.plantId, i.kind]))).toEqual({ strawberry: "perennial", leek: "open", radish: "done" });
    expect(defaultEndSeasonIds(items)).toEqual([byPlant("radish")[0].id]);
  });

  it("clears the chosen crops into history, keeps perennials, open harvests and plans, bumps the season; undo restores the garden", () => {
    seedSeason();
    const snapshot = garden();
    const ids = defaultEndSeasonIds(endSeasonItems(snapshot, ctxAt(new Date(2026, 9, 15))));
    store().endSeason(gid, ids, "2026-10-14");
    expect(byPlant("radish")[0]).toMatchObject({ status: "cleared", clearedDate: "2026-10-14" });
    expect(byPlant("strawberry")[0].status).toBe("growing");
    expect(byPlant("leek")[0].status).toBe("growing");
    expect(byPlant("garlic")[0].status).toBe("planned");
    expect(garden().season).toBe(String(Number(snapshot.season) + 1));
    expect(bed().cells.map((c) => c.plantId).sort()).toEqual(["leek", "strawberry"]);
    // No archive copy is written.
    expect(store().seasonArchives).toEqual([]);
    checkInvariants(store().gardens);

    store().replaceGarden(snapshot);
    expect(garden()).toEqual(snapshot);
  });

  it("a perennial id passed by mistake is cleared too (the dialog never passes one), unknown ids are ignored", () => {
    seedSeason();
    const strawberry = byPlant("strawberry")[0];
    store().endSeason(gid, [strawberry.id, "nope"]);
    expect(byPlant("strawberry")[0]).toMatchObject({ status: "cleared", clearedDate: "2026-10-15" });
  });

  it("the season becomes the one after today's and does not climb when the season is ended again", () => {
    seedSeason();
    useStore.setState({ gardens: store().gardens.map((g) => (g.id === gid ? { ...g, season: "2024" } : g)) });
    store().endSeason(gid, []);
    expect(garden().season).toBe("2027");
    store().endSeason(gid, []);
    expect(garden().season).toBe("2027");
    // A season already ahead stays.
    useStore.setState({ gardens: store().gardens.map((g) => (g.id === gid ? { ...g, season: "2030" } : g)) });
    store().endSeason(gid, []);
    expect(garden().season).toBe("2030");
    // South of the equator the season after 15 Oct 2026 is 2027 too (2026 runs Jul 2026–Jun 2027).
    useStore.setState({ locationLat: -33, gardens: store().gardens.map((g) => (g.id === gid ? { ...g, season: "2026" } : g)) });
    store().endSeason(gid, []);
    expect(garden().season).toBe("2027");
    useStore.setState({ locationLat: null });
  });
});

describe("no history row with a future date", () => {
  beforeEach(() => {
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-04-01" });
    store().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "tomato", plantedDate: "2026-06-01" }); // entered ahead
  });
  const noFutureDates = () => {
    for (const p of bed().plantings) {
      if (p.status !== "cleared") continue;
      expect(p.clearedDate! <= "2026-05-10").toBe(true);
      if (p.plantedDate) expect(p.plantedDate <= "2026-05-10").toBe(true);
    }
    checkInvariants(store().gardens);
  };

  it("Clear bed clears in one write and leaves crops with a future planting day growing", () => {
    const before = store().gardens;
    store().clearBed(gid, bid);
    expect(byPlant("radish")[0]).toMatchObject({ status: "cleared", clearedDate: "2026-05-10" });
    expect(byPlant("tomato")[0].status).toBe("growing");
    noFutureDates();
    // Nothing left to clear: the state is not touched.
    const after = store().gardens;
    store().clearBed(gid, bid);
    expect(store().gardens).toBe(after);
    expect(after).not.toBe(before);
  });

  it("end of season lists a future crop as kept (kind future) and never clears it, even when passed", () => {
    vi.setSystemTime(new Date(2026, 4, 10, 10));
    const items = endSeasonItems(garden(), ctxAt(new Date(2026, 4, 10)));
    expect(items.find((i) => i.planting.plantId === "tomato")!.kind).toBe("future");
    expect(defaultEndSeasonIds(items)).not.toContain(byPlant("tomato")[0].id);
    store().endSeason(gid, bed().plantings.map((p) => p.id));
    expect(byPlant("tomato")[0].status).toBe("growing");
    noFutureDates();
  });

  it("clearing a future crop directly records a skipped plan for its day, cleared today", () => {
    const tomato = byPlant("tomato")[0];
    store().clearPlanting(gid, bid, tomato.id, "2026-05-10");
    const p = bed().plantings.find((x) => x.id === tomato.id)!;
    expect(p).toMatchObject({ status: "cleared", plannedDate: "2026-06-01", clearedDate: "2026-05-10" });
    expect(p.plantedDate).toBeUndefined();
    noFutureDates();
  });

  it("promote: an occupant with a future planting day becomes a skipped plan; one planted after the promote day clears on its own day", () => {
    store().setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "kale", plantedDate: "2026-05-08" });
    const id = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "2-0"], plannedDate: "2026-05-01" })!;
    store().promotePlanting(gid, bid, id, "2026-05-05");
    const tomato = byPlant("tomato")[0];
    expect(tomato).toMatchObject({ status: "cleared", plannedDate: "2026-06-01", clearedDate: "2026-05-10" });
    expect(tomato.plantedDate).toBeUndefined();
    expect(byPlant("kale")[0]).toMatchObject({ status: "cleared", clearedDate: "2026-05-08" });
    noFutureDates();
  });
});

describe("historySeasonCount", () => {
  it("counts distinct seasons of history, without skipped plans and rows whose season cannot be told", () => {
    const at = (p: Partial<Planting>): Planting => ({ id: Math.random().toString(36), plantId: "radish", cells: ["0-0"], status: "cleared", updatedAt: "x", ...p }) as Planting;
    const b = { ...bed(), plantings: [
      at({ plantedDate: "2025-04-01", clearedDate: "2025-06-01" }),
      at({ plantedDate: "2025-07-01", clearedDate: "2025-09-01" }),
      at({ plantedDate: "2026-04-01", clearedDate: "2026-05-01" }),
      at({ plannedDate: "2024-04-01", clearedDate: "2024-04-02" }), // skipped plan
      at({ clearedDate: "2023-05-01" }), // no dates: season from the garden's creation, unknown here
    ] };
    const noCreated = { ...ctxAt(new Date(2026, 4, 10)), gardenCreatedAt: "not a date" };
    expect(historySeasonCount(b, noCreated)).toBe(2);
    expect(historySeasonCount({ ...b, plantings: [] }, noCreated)).toBe(0);
  });
});

describe("updateBedIn", () => {
  it("an action that changes nothing leaves the state, the garden and its updatedAt untouched", () => {
    const gardens = store().gardens;
    const stamp = garden().updatedAt;
    vi.setSystemTime(new Date(2026, 4, 11, 10));
    store().clearPlanting(gid, bid, "nope");
    store().promotePlanting(gid, bid, "nope");
    store().skipPlanting(gid, bid, "nope");
    store().postponePlanting(gid, bid, "nope");
    store().removeCell(gid, bid, 3, 1);
    expect(store().gardens).toBe(gardens);
    expect(garden().updatedAt).toBe(stamp);
    store().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish" });
    expect(garden().updatedAt).toBe(new Date(2026, 4, 11, 10).toISOString());
  });
});

describe("Seasons list", () => {
  const ctx = ctxAt(new Date(2026, 9, 15));

  function fixture() {
    const day = "2025-06-01";
    const history: Planting = { id: "h1", plantId: "carrot", cells: ["0-0", "1-0"], status: "cleared", plannedDate: day, plantedDate: day, clearedDate: "2025-09-01", updatedAt: "2025-09-01T00:00:00.000Z" };
    const now: Planting = { id: "n1", plantId: "kale", cells: ["0-0"], status: "growing", plannedDate: "2026-07-01", plantedDate: "2026-07-01", updatedAt: "2026-07-01T00:00:00.000Z" };
    const plan: Planting = { id: "p1", plantId: "pea", cells: ["1-0"], status: "planned", plannedDate: "2027-04-01", updatedAt: "2026-07-01T00:00:00.000Z" };
    const skipped: Planting = { id: "s1", plantId: "bean", cells: ["2-0"], status: "cleared", plannedDate: "2026-06-01", clearedDate: "2026-06-02", updatedAt: "2026-06-02T00:00:00.000Z" };
    const b1 = withPlantings({ id: "b1", name: "North", x: 0, y: 0, width: 3, height: 1, environmentType: "outdoor_bed", cells: [], plantings: [] }, [history, now, plan, skipped]);
    const g: Garden = { id: "g1", name: "G", season: "2026", beds: [b1], createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" };
    // 2025 archive by an older build: b1 is mapped (its history is in plantings), b9 was deleted since.
    const archive: SeasonArchive = {
      season: "2025", gardenId: "g1", gardenName: "G", archivedAt: "2025-10-01T10:00:00.000Z", mappedBedIds: ["b1"],
      beds: [
        { ...b1, cells: [{ cellX: 0, cellY: 0, plantId: "carrot" }] },
        { id: "b9", name: "Old bed", x: 0, y: 1, width: 2, height: 1, environmentType: "outdoor_bed", cells: [{ cellX: 0, cellY: 0, plantId: "onion" }, { cellX: 1, cellY: 0, plantId: "onion" }], plantings: [] },
      ],
    };
    return { g, archive };
  }

  it("lists a partially mapped season once: mapped beds from history, the rest from the archive", () => {
    const { g, archive } = fixture();
    const list = gardenSeasonsList(g, [archive], ctx);
    expect(list.map((e) => e.season)).toEqual([2027, 2026, 2025]);
    const s2025 = list.find((e) => e.season === 2025)!;
    expect(s2025.archivedAt).toBe(archive.archivedAt);
    expect(s2025.beds).toEqual([
      { bedId: "b1", name: "North", fromArchive: false, live: true, crops: [{ plantId: "carrot", cells: 2 }] },
      { bedId: "b9", name: "Old bed", fromArchive: true, live: false, crops: [{ plantId: "onion", cells: 2 }] },
    ]);
    expect(s2025.plants).toBe(4);
  });

  it("the same after the archive is stripped (normaliser); copies of deleted beds are kept and listed", () => {
    const { g, archive } = fixture();
    const stripped = stripArchive(archive, [g]);
    expect(stripped.beds.map((b) => b.id)).toEqual(["b9"]);
    expect(gardenSeasonsList(g, [stripped], ctx)).toEqual(gardenSeasonsList(g, [archive], ctx));
    // In history, b9 mapped too, but b9 no longer exists: its copy is the only record, so it stays and is listed.
    const inHistory: SeasonArchive = { ...archive, mappedBedIds: ["b1", "b9"], inHistory: true };
    expect(stripArchive(inHistory, [g]).beds.map((b) => b.id)).toEqual(["b9"]);
    expect(gardenSeasonsList(g, [inHistory], ctx).find((e) => e.season === 2025)!.beds.map((b) => [b.bedId, b.fromArchive])).toEqual([["b1", false], ["b9", true]]);
    // With every archived bed alive, only the header stays; without its garden nothing is stripped.
    const allLive: SeasonArchive = { ...inHistory, beds: [archive.beds[0]], mappedBedIds: ["b1"] };
    expect(stripArchive(allLive, [g]).beds).toEqual([]);
    expect(stripArchive(allLive, [])).toBe(allLive);
  });

  it("current and planned seasons come from growing crops and plans; skipped plans are left out", () => {
    const { g } = fixture();
    const list = gardenSeasonsList(g, [], ctx);
    expect(list.find((e) => e.season === 2026)!.beds[0].crops).toEqual([{ plantId: "kale", cells: 1 }]);
    expect(list.find((e) => e.season === 2027)).toMatchObject({ hasPlans: true, plants: 1 });
  });

  it("an archived season without any beds left is still listed", () => {
    const { g } = fixture();
    const header: SeasonArchive = { season: "2020", gardenId: "g1", gardenName: "G", beds: [], archivedAt: "2020-10-01T10:00:00.000Z", mappedBedIds: ["b1"], inHistory: true };
    expect(gardenSeasonsList(g, [header], ctx).map((e) => e.season)).toContain(2020);
  });

  it("opens a past season in its middle month (July, January south of the equator)", () => {
    expect(seasonMiddleMonth(2025, ctx)).toEqual(new Date(2025, 6, 1));
    expect(seasonMiddleMonth(2025, { ...ctx, locationLat: -33 })).toEqual(new Date(2026, 0, 1));
    expect(seasonMiddleMonth(2026, ctx)).toBeNull();
  });
});

describe("plans due this week", () => {
  it("lists plans until Sunday across gardens, overdue ones included, earliest first", () => {
    const today = new Date(2026, 4, 13); // a Wednesday
    expect(endOfThisWeek(today)).toEqual(new Date(2026, 4, 17));
    const a = store().addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0"], plannedDate: "2026-05-16" })!;
    const b = store().addPlanting(gid, bid, { plantId: "pea", cells: ["1-0"], plannedDate: "2026-05-02" })!;
    store().addPlanting(gid, bid, { plantId: "bean", cells: ["2-0"], plannedDate: "2026-05-18" });
    const other = store().addGarden("Other");
    store().addBed(other, { name: "O", x: 0, y: 0, width: 1, height: 1, environmentType: "outdoor_bed" });
    const obed = store().gardens.find((g) => g.id === other)!.beds[0].id;
    const c = store().addPlanting(other, obed, { plantId: "kale", cells: ["0-0"], plannedDate: "2026-05-17" })!;
    const due = plansDueBy(store().gardens, today, endOfThisWeek(today));
    expect(due.map((d) => [d.planting.id, d.overdue, d.gardenName])).toEqual([[b, true, "G"], [a, false, "G"], [c, false, "Other"]]);
  });
});

describe("archive stripping in the store", () => {
  it("normalizeGardens strips beds of archives in history and keeps unmapped beds of partial ones (idempotent)", () => {
    const g = clone(garden());
    const inHistory: SeasonArchive = { season: "2025", gardenId: g.id, gardenName: g.name, beds: clone(g.beds), archivedAt: "2025-10-01T10:00:00.000Z", mappedBedIds: [bid], inHistory: true };
    const once = normalizeGardens([g], [inHistory]);
    expect(once.archives).toEqual([{ ...inHistory, beds: [] }]);
    expect(normalizeGardens(once.gardens, once.archives)).toEqual(once);
  });
});
