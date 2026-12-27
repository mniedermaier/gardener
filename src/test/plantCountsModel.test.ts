/**
 * Plant counts, bed layouts and per-bed cell sizes in the model: sanitising,
 * key writers, joins, setBedGrid with the size lock, the updateBed filter and
 * cap, and the merge grid rule (docs/design/plant-counts-and-free-beds.md §3,
 * §6, §9, §12).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { create } from "zustand";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, PlantCount, Planting } from "@/types/garden";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import {
  applyCellsWins, deriveCells, fitToBed, h, handOverCells, hashCells, importedBedPlantings, joinTarget, LIMITS, mergeGarden,
  mergeGardenStates, mergePlantings, normalizeGardens, resolveDoubleClaims, sanitizeBedGrid, splitPlanting, withPlantings,
} from "@/lib/plantings";
import { bedCellCm, plantingAreaM2, plantingLayout, plantsInPlanting } from "@/lib/plantCounts";
import { clearInPlantings, gardenSeasonsList, promoteInPlantings } from "@/lib/lifecycle";
import { getHarvestReady } from "@/lib/season";
import { bedFootprintCm } from "@/lib/site";
import { forecastPlanting, type ForecastCtx } from "@/lib/sufficiency";
import { bedUseByMonth } from "@/lib/analytics";
import { validatePlacement } from "@/lib/placementValidation";
import { importTemplateToStore, isLinkBedTooLarge } from "@/lib/sharing";
import { checkInvariants, clone, garden, oldSetCell, rng } from "./plantingsFixtures";

const P = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const FT = 30.48;
const T0 = "2026-03-01T10:00:00.000Z";
const T1 = "2026-04-01T10:00:00.000Z";
const T2 = "2026-05-01T10:00:00.000Z";
const T3 = "2026-06-01T10:00:00.000Z";
const T4 = "2026-07-01T10:00:00.000Z";
const T5 = "2026-08-01T10:00:00.000Z";

const count = (plants: number, cells: number, plantId = "carrot"): PlantCount => ({ plants, cells, plantId });
const growing = (id: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId: "carrot", cells, status: "growing", plantedDate: "2026-04-10", plannedDate: "2026-04-10", updatedAt: T1, ...over,
});
const cleared = (id: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId: "carrot", cells, status: "cleared", plantedDate: "2025-04-10", plannedDate: "2025-04-10", clearedDate: "2025-07-10", updatedAt: T0, ...over,
});
const planned = (id: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId: "carrot", cells, status: "planned", plannedDate: "2027-04-10", updatedAt: T1, ...over,
});
function makeBed(plantings: Planting[], over: Partial<Bed> = {}): Bed {
  return withPlantings({ id: "b", name: "Bed", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], plantings: [], ...over }, plantings);
}
/** A stored bed with these plantings as they are (hostile values kept), cells and signature consistent. */
function rawBed(plantings: unknown[], over: Partial<Bed> = {}): Bed {
  const shape = { width: 4, height: 4, ...over };
  const cells = deriveCells(shape, plantings as Planting[]);
  return { id: "b", name: "Bed", x: 0, y: 0, environmentType: "outdoor_bed", ...shape, plantings: plantings as Planting[], cells, cellsSig: hashCells(cells) };
}
const byId = (ps: Planting[]) => [...ps].sort((a, b) => a.id.localeCompare(b.id));
/** A merged garden for comparison: normalised, plantings in id order (merge keeps local order first). */
const canon = (g: Garden) => {
  const [n] = normalizeGardens([g], [], { now: 0 }).gardens;
  return n.beds.map((b) => ({ ...b, plantings: byId(b.plantings), cells: [...b.cells].sort((x, y) => x.cellX - y.cellX || x.cellY - y.cellY) }));
};

type TestStore = SettingsSlice & GardenSlice;
const createTestStore = () => create<TestStore>()((...a) => ({ ...createSettingsSlice(...a), ...createGardenSlice(...a) }));

/** A store with one garden and one bed holding `plantings`; returns the ids. */
function storeWith(store: ReturnType<typeof createTestStore>, plantings: Planting[], over: Partial<Bed> = {}): { gid: string; bid: string } {
  const gid = store.getState().addGarden("G");
  const bid = store.getState().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", ...over })!;
  store.getState().setBedPlantings(gid, bid, plantings);
  return { gid, bid };
}
const bedOf = (store: ReturnType<typeof createTestStore>, gid: string, bid: string) =>
  store.getState().gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;

describe("density through key writers (property test)", () => {
  it("fitToBed, resolveDoubleClaims, applyCellsWins, splitPlanting and onKeys keep count and grownAs", () => {
    const r = rng(141);
    for (let round = 0; round < 60; round++) {
      const plantings: Planting[] = [];
      for (let i = 0; i < 4; i++) {
        const keys = [...new Set(Array.from({ length: 1 + r.int(6) }, () => `${r.int(6)}-${r.int(6)}`))];
        const c = r.next() < 0.7 ? count(1 + r.int(40), 1 + r.int(4)) : undefined;
        const p = growing(`p${i}`, keys, { plantedDate: `2026-04-1${i}`, plannedDate: `2026-04-1${i}`, updatedAt: `2026-04-0${1 + i}T00:00:00.000Z` });
        if (c) p.count = c;
        plantings.push(p);
      }
      const hist = cleared("h", ["0-0", "7-7"], { count: count(5, 2), grownAs: r.pick(["grid", "squares", "free"] as const) });
      const all = [...plantings, hist];
      const original = (id: string) => all.find((p) => id === p.id || id.startsWith(`${p.id}~`))!;
      const same = (out: Planting[]) => {
        for (const p of out) {
          const o = original(p.id);
          expect(p.count).toEqual(o.count);
          if (p.status === "cleared" && o.status === "cleared") expect(p.grownAs).toEqual(o.grownAs);
          else expect(p.grownAs).toBeUndefined();
        }
      };
      same(fitToBed({ width: 3, height: 3 }, all, T2));
      same(resolveDoubleClaims(all));
      const bed = makeBed(resolveDoubleClaims(all), { width: 6, height: 6 });
      same(applyCellsWins({ id: "g", season: "2026" }, bed, bed.plantings, bed.cells.filter(() => r.next() < 0.6), T2));
      const target = plantings.find((p) => p.cells.length > 1);
      if (target) {
        const { kept, split } = splitPlanting(target, [target.cells[0]], `${target.id}~s`, T2);
        same([kept!, split!]);
        // The cleared part splits off under a fresh id: it keeps the target's density, no grownAs.
        const partial = clearInPlantings(all, target.id, "2026-06-01", [target.cells[0]], "2026-06-02", T2)!;
        for (const p of partial.filter((x) => !all.some((o) => o.id === x.id))) {
          expect(p.count).toEqual(target.count);
          expect(p.grownAs).toBeUndefined();
        }
        same(partial.filter((x) => all.some((o) => o.id === x.id)));
      }
      const plan = planned("pl", ["0-1", "1-1"], { count: count(7, 2) });
      const promoted = promoteInPlantings([plan], "pl", "2026-05-01", ["0-1"], "2026-05-02", T2, {})!;
      for (const p of promoted.plantings) expect(p.count).toEqual(plan.count);
    }
  });
});

describe("crop changes and joins", () => {
  let store: ReturnType<typeof createTestStore>;
  beforeEach(() => {
    store = createTestStore();
    store.setState({ gridCellSizeCm: 30 });
  });

  it("a crop change drops the count (applyFields), a variety change keeps the density", () => {
    const { gid, bid } = storeWith(store, [growing("a", ["0-0"], { count: count(9, 1) }), growing("b", ["2-0", "3-0"], { count: count(18, 2) })]);
    store.getState().updateCell(gid, bid, 0, 0, { plantId: "tomato" });
    const a = bedOf(store, gid, bid).plantings.find((p) => p.cells.includes("0-0"))!;
    expect(a.plantId).toBe("tomato");
    expect(a.count).toBeUndefined();

    store.getState().updateCell(gid, bid, 2, 0, { plantId: "tomato" });
    const ps = bedOf(store, gid, bid).plantings;
    expect(ps.find((p) => p.cells.includes("3-0"))!.count).toEqual(count(18, 2));
    // The cell turned tomato joins the uncounted tomato block, never a counted one.
    expect(ps.find((p) => p.cells.includes("2-0"))!.count).toBeUndefined();

    store.getState().updateCell(gid, bid, 3, 0, { variety: "Nantes" });
    const nantes = bedOf(store, gid, bid).plantings.find((p) => p.cells.includes("3-0"))!;
    expect(nantes.variety).toBe("Nantes");
    expect(nantes.count).toEqual(count(18, 2));
  });

  it("joinTarget joins equal densities only and keeps the target's count", () => {
    const fields = { plantId: "carrot", plantedDate: "2026-04-10" };
    const ps = [
      growing("a", ["0-0"], { count: count(9, 1) }),
      growing("b", ["1-0", "2-0", "3-0", "0-1"], { count: count(36, 4) }),
      growing("c", ["1-1"]),
      growing("d", ["2-1"], { count: count(16, 1, "pea") }),
    ];
    expect(joinTarget(ps, fields, undefined, count(9, 1))?.id).toBe("b");
    expect(joinTarget(ps, fields, "a", count(18, 2))?.id).toBe("a");
    expect(joinTarget(ps, fields, undefined, count(10, 1))).toBeUndefined();
    // Without a count: only blocks without one, or with a count for another crop (= absent).
    expect(joinTarget(ps, fields)?.id).toBe("c");
    expect(joinTarget([ps[3]], fields)?.id).toBe("d");

    const { gid, bid } = storeWith(store, [growing("b", ["1-0", "2-0"], { count: count(18, 2) })]);
    // A new cell of the same crop does not join a counted block.
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "carrot", plantedDate: "2026-04-10" });
    expect(bedOf(store, gid, bid).plantings).toHaveLength(2);
    // An undo handing back a derived cell rejoins its own counted block, which keeps its count.
    store.getState().removeCell(gid, bid, 2, 0);
    store.getState().setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "carrot", plantedDate: "2026-04-10", plantingId: "b" });
    const b = bedOf(store, gid, bid).plantings.find((p) => p.id === "b")!;
    expect(b.cells).toEqual(["1-0", "2-0"]);
    expect(b.count).toEqual(count(18, 2));
  });

  it("an older build's join (no count check) inherits the density per key", () => {
    const p = growing("a", ["0-0", "1-0"], { count: count(18, 2) });
    const joined = { ...p, cells: [...p.cells, "2-0"] };
    expect(plantsInPlanting(joined, P.get("carrot"), { layout: "squares", cellSizeCm: 30 }, 30)).toBe(27);
  });

  it("updatePlanting writes the total as a density, null and the default remove it", () => {
    const { gid, bid } = storeWith(store, [growing("a", ["0-0", "1-0"])]);
    store.getState().updatePlanting(gid, bid, "a", { count: 5 });
    expect(bedOf(store, gid, bid).plantings[0].count).toEqual(count(5, 2));
    store.getState().updatePlanting(gid, bid, "a", { count: 2 });
    expect(bedOf(store, gid, bid).plantings[0].count).toBeUndefined();
    store.getState().updatePlanting(gid, bid, "a", { count: 7 });
    store.getState().updatePlanting(gid, bid, "a", { count: null });
    expect(bedOf(store, gid, bid).plantings[0].count).toBeUndefined();
  });
});

describe("grownAs never leaks", () => {
  const sq: Partial<Bed> = { layout: "squares", cellSizeCm: 30 };

  it("growing carrots in a square bed stay 16 per square through derive, merge and sanitising", () => {
    const bed = makeBed([growing("a", ["0-0", "1-0"], { grownAs: "grid" })], sq);
    expect(bed.plantings[0].grownAs).toBeUndefined();
    const plants = (b: Bed) => plantsInPlanting(b.plantings.find((p) => p.id === "a")!, P.get("carrot"), b, 30);
    expect(plants(bed)).toBe(32);
    const g = garden("g", [bed]);
    const [norm] = normalizeGardens([g], []).gardens;
    expect(plants(norm.beds[0])).toBe(32);
    const merged = mergeGardenStates({ gardens: [norm], archives: [] }, { gardens: clone([norm]), archives: [] }, 0, 25, P);
    expect(plants(merged.gardens[0].beds[0])).toBe(32);
  });

  it("sanitising drops grownAs on growing and planned plantings and plantingLayout ignores it", () => {
    const raw = rawBed([
      growing("a", ["0-0"], { grownAs: "grid" }), planned("b", ["1-0"], { grownAs: "free" }), cleared("c", ["2-0"], { grownAs: "grid" }),
      cleared("d", ["3-0"], { grownAs: "hexagons" as never }),
    ], sq);
    const [g] = normalizeGardens([garden("g", [raw])], []).gardens;
    const ps = Object.fromEntries(g.beds[0].plantings.map((p) => [p.id, p]));
    expect(ps.a.grownAs).toBeUndefined();
    expect(ps.b.grownAs).toBeUndefined();
    expect(ps.c.grownAs).toBe("grid");
    expect(ps.d.grownAs).toBeUndefined();
    expect(plantingLayout({ status: "planned", grownAs: "grid" }, sq)).toBe("squares");
  });

  it("duplicates and handover blocks never carry one", () => {
    const store = createTestStore();
    const { gid, bid } = storeWith(store, [growing("a", ["0-0"]), cleared("h", ["1-0"], { grownAs: "grid" })], sq);
    store.getState().duplicateBed(gid, bid);
    const copy = store.getState().gardens[0].beds[1];
    expect(copy.plantings.map((p) => p.grownAs)).toEqual([undefined]);
    // A loser that started earlier hands its key into a cleared block: no grownAs, even from a stray value.
    const loser = { ...growing("l", ["0-0"], { plantedDate: "2026-03-01", plannedDate: "2026-03-01" }), grownAs: "grid" as const };
    const out = resolveDoubleClaims([loser, growing("w", ["0-0"], { updatedAt: T2 })]);
    const block = out.find((p) => p.id.startsWith("l~c-"))!;
    expect(block.status).toBe("cleared");
    expect(block.grownAs).toBeUndefined();
  });
});

describe("setBedGrid: layout switch", () => {
  let store: ReturnType<typeof createTestStore>;
  beforeEach(() => {
    store = createTestStore();
    store.setState({ gridCellSizeCm: FT });
  });
  const ctx = (): ForecastCtx => ({ lastFrostDate: "2026-05-15", today: new Date(2026, 8, 1), plantMap: P, locationLat: null, gardenCreatedAt: "2025-01-01", gridCellSizeCm: FT });

  it("classic → squares at the same size freezes history and moves growing crops to the new default", () => {
    const history = cleared("h", ["0-0", "1-0"], { updatedAt: T0 });
    const tomatoHistory = cleared("t", ["2-0"], { plantId: "tomato", updatedAt: T0 });
    const { gid, bid } = storeWith(store, [history, tomatoHistory, growing("g", ["0-1"])]);
    const before = bedOf(store, gid, bid);
    const forecast = (b: Bed, id: string) => forecastPlanting(b.plantings.find((p) => p.id === id)!, b, ctx());
    const areas = (b: Bed) => b.plantings.map((p) => plantingAreaM2(p, P.get(p.plantId), b, FT));

    expect(store.getState().setBedGrid(gid, bid, { layout: "squares", cellSizeCm: FT, widthM: 1.2, heightM: 1.2 }, T3)).toBe("ok");
    const after = bedOf(store, gid, bid);
    expect(after.layout).toBe("squares");
    expect(after.cellSizeCm).toBe(FT);
    expect(after.gridUpdatedAt).toBe(T3);
    expect([after.width, after.height, after.paths]).toEqual([before.width, before.height, before.paths]);
    const ps = Object.fromEntries(after.plantings.map((p) => [p.id, p]));
    expect(ps.h.grownAs).toBe("grid");
    expect(ps.h.updatedAt).toBe(T0);
    expect(ps.g.grownAs).toBeUndefined();
    expect(after.plantings.map((p) => p.cells)).toEqual(before.plantings.map((p) => p.cells));
    expect(plantsInPlanting(ps.h, P.get("carrot"), after, FT)).toBe(2);
    expect(plantsInPlanting(ps.g, P.get("carrot"), after, FT)).toBe(16);
    expect(areas(after).slice(0, 2)).toEqual(areas(before).slice(0, 2));
    expect(forecast(after, "h")).toEqual(forecast(before, "h"));
    expect(forecast(after, "t")).toEqual(forecast(before, "t"));

    // Squares → free at the same size: the first grownAs stays, a planting cleared since gets "squares".
    store.getState().clearPlanting(gid, bid, "g", "2026-07-01");
    expect(store.getState().setBedGrid(gid, bid, { layout: "free", cellSizeCm: FT, widthM: 1.2, heightM: 1.2 }, T4)).toBe("ok");
    const third = Object.fromEntries(bedOf(store, gid, bid).plantings.map((p) => [p.id, p]));
    expect(third.h.grownAs).toBe("grid");
    expect(third.g.grownAs).toBe("squares");
    expect(store.getState().setBedGrid(gid, bid, { layout: "free", cellSizeCm: FT, widthM: 1.2, heightM: 1.2 }, T5)).toBe("unchanged");
  });

  it("a bed switched back to Grid keeps its own cell size when the global size changes", () => {
    const { gid, bid } = storeWith(store, []);
    store.getState().setBedGrid(gid, bid, { layout: "squares", cellSizeCm: FT, widthM: 1.2, heightM: 1.2 }, T3);
    store.getState().setBedGrid(gid, bid, { layout: "grid", cellSizeCm: FT, widthM: 1.2, heightM: 1.2 }, T4);
    store.getState().setGridCellSizeCm(25);
    const bed = bedOf(store, gid, bid);
    expect(bed.layout).toBeUndefined();
    expect(bedCellCm(bed, 25)).toBe(FT);
    expect(bedFootprintCm(bed, 25).widthCm).toBeCloseTo(4 * FT, 0);
  });
});

describe("setBedGrid: size lock and caps", () => {
  let store: ReturnType<typeof createTestStore>;
  beforeEach(() => {
    store = createTestStore();
    store.setState({ gridCellSizeCm: 30 });
  });

  for (const [name, p] of [["planned", planned("x", ["0-0"])], ["growing", growing("x", ["0-0"])], ["cleared", cleared("x", ["0-0"])]] as const) {
    it(`refuses a new cell size on a bed with only a ${name} planting`, () => {
      const { gid, bid } = storeWith(store, [p]);
      const before = bedOf(store, gid, bid);
      expect(store.getState().setBedGrid(gid, bid, { layout: "squares", cellSizeCm: FT, widthM: 1.2, heightM: 1.2 }, T3)).toBe("sizeLocked");
      expect(bedOf(store, gid, bid)).toBe(before);
    });
  }

  it("changes the size of an empty bed: cells from the metres, paths by the centre rule", () => {
    const { gid, bid } = storeWith(store, [], { width: 3, height: 2, paths: ["1-0"] });
    expect(store.getState().setBedGrid(gid, bid, { layout: "grid", cellSizeCm: 10, widthM: 0.9, heightM: 0.6 }, T3)).toBe("ok");
    const bed = bedOf(store, gid, bid);
    expect([bed.width, bed.height, bed.cellSizeCm, bed.gridUpdatedAt, bed.layout]).toEqual([9, 6, 10, T3, undefined]);
    expect(bed.paths).toEqual(["3-0", "4-0", "5-0", "3-1", "4-1", "5-1", "3-2", "4-2", "5-2"]);
  });

  it("refuses invalid input and free beds above the cell cap", () => {
    const { gid, bid } = storeWith(store, [], { width: 60, height: 40 });
    expect(store.getState().setBedGrid(gid, bid, { layout: "squares", cellSizeCm: 5, widthM: 1, heightM: 1 }, T3)).toBe("invalid");
    expect(store.getState().setBedGrid(gid, bid, { layout: "hex" as never, cellSizeCm: 30, widthM: 1, heightM: 1 }, T3)).toBe("invalid");
    expect(store.getState().setBedGrid(gid, bid, { layout: "squares", cellSizeCm: 30, widthM: 0, heightM: 1 }, T3)).toBe("invalid");
    expect(store.getState().setBedGrid(gid, "nope", { layout: "squares", cellSizeCm: 30, widthM: 1, heightM: 1 }, T3)).toBe("missing");
    // 60 × 40 = 2,400 cells at the same size: too large for a free bed.
    expect(store.getState().setBedGrid(gid, bid, { layout: "free", cellSizeCm: 30, widthM: 18, heightM: 12 }, T3)).toBe("tooLarge");
    expect(bedOf(store, gid, bid).layout).toBeUndefined();
    // A new size: 2 × 1.5 m at 10 cm = 300 cells.
    expect(store.getState().setBedGrid(gid, bid, { layout: "free", cellSizeCm: 10, widthM: 2, heightM: 1.5 }, T3)).toBe("ok");
    expect(bedOf(store, gid, bid)).toMatchObject({ layout: "free", width: 20, height: 15, cellSizeCm: 10 });
  });

  it("updateBed ignores grid fields and refuses a free-bed resize past the cap (planner and map)", () => {
    const { gid, bid } = storeWith(store, [growing("a", ["0-0"])], { width: 4, height: 4 });
    store.getState().updateBed(gid, bid, { layout: "free", cellSizeCm: 10, gridUpdatedAt: T3 } as never);
    const bed = bedOf(store, gid, bid);
    expect([bed.layout, bed.cellSizeCm, bed.gridUpdatedAt]).toEqual([undefined, undefined, undefined]);

    const free = storeWith(store, [], { width: 40, height: 50 });
    store.getState().setBedGrid(free.gid, free.bid, { layout: "free", cellSizeCm: 30, widthM: 12, heightM: 15 }, T3);
    expect(bedOf(store, free.gid, free.bid).layout).toBe("free");
    const before = bedOf(store, free.gid, free.bid);
    store.getState().updateBed(free.gid, free.bid, { width: 41 });
    expect(bedOf(store, free.gid, free.bid)).toBe(before);
    store.getState().updateBed(free.gid, free.bid, { width: 30 });
    expect(bedOf(store, free.gid, free.bid)).toMatchObject({ width: 30, layout: "free" });
    // Width and height are capped for every bed.
    store.getState().updateBed(gid, bid, { width: 1e7 });
    expect(bedOf(store, gid, bid).width).toBe(LIMITS.bedSide);
  });
});

describe("sanitising bed fields and counts (§9)", () => {
  it("drops hostile grid fields and caps sizes", () => {
    const cases: Array<[Record<string, unknown>, Partial<Bed>]> = [
      [{ cellSizeCm: "30", layout: "squares" }, {}],
      [{ cellSizeCm: Number.NaN, layout: "free", gridUpdatedAt: T1 }, {}],
      [{ cellSizeCm: 5 }, {}],
      [{ cellSizeCm: 1e9 }, {}],
      [{ cellSizeCm: 30.4801, layout: "squares", gridUpdatedAt: T1 }, { cellSizeCm: FT, layout: "squares", gridUpdatedAt: T1 }],
      [{ cellSizeCm: 30, layout: "triangles" }, { cellSizeCm: 30 }],
      [{ layout: "squares" }, {}],
      [{ gridUpdatedAt: T1 }, {}],
      [{ cellSizeCm: 30, gridUpdatedAt: "yesterday" }, { cellSizeCm: 30 }],
      [{ width: 1e7, height: -3 }, { width: LIMITS.bedSide, height: 0 }],
      [{ width: Number.NaN, height: "5" }, { width: 0, height: 0 }],
      [{ width: 3.7, height: 2 }, { width: 3, height: 2 }],
    ];
    for (const [raw, expected] of cases) {
      const bed = { id: "b", name: "B", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], ...raw };
      const [g] = normalizeGardens([{ id: "g", name: "G", season: "2026", createdAt: "", updatedAt: "", beds: [bed] }], []).gardens;
      const out = g.beds[0];
      const pick = { cellSizeCm: out.cellSizeCm, layout: out.layout, gridUpdatedAt: out.gridUpdatedAt };
      const want = { cellSizeCm: undefined, layout: undefined, gridUpdatedAt: undefined, ...expected };
      expect({ ...pick, ...(expected.width !== undefined ? { width: out.width, height: out.height } : {}) }, JSON.stringify(raw))
        .toEqual({ cellSizeCm: want.cellSizeCm, layout: want.layout, gridUpdatedAt: want.gridUpdatedAt, ...(expected.width !== undefined ? { width: expected.width, height: expected.height } : {}) });
    }
    // Prototype keys never become fields.
    const hostile = JSON.parse('{"id":"b","name":"B","x":0,"y":0,"width":2,"height":2,"cells":[{"cellX":0,"cellY":0,"plantId":"carrot"}],"__proto__":{"layout":"free"},"plantings":[{"id":"p","plantId":"carrot","cells":["0-0"],"status":"growing","updatedAt":"2026-01-01T00:00:00.000Z","count":{"plants":9,"cells":1,"plantId":"carrot","__proto__":{"x":1}}}]}');
    const [g] = normalizeGardens([{ id: "g", name: "G", season: "2026", beds: [hostile] }], []).gardens;
    expect(g.beds[0].layout).toBeUndefined();
    expect(g.beds[0].plantings[0].count).toEqual(count(9, 1));
    expect(Object.getPrototypeOf(g.beds[0].plantings[0].count)).toBe(Object.prototype);
  });

  it("a free bed above the cap becomes classic with every key; a dropped layout keeps every planting", () => {
    const keys = Array.from({ length: 50 }, (_, i) => `${i}-0`);
    const raw = makeBed([growing("a", keys, { count: count(10, 50) }), cleared("h", ["0-1"], { grownAs: "free" })], { width: 60, height: 40, layout: "free", cellSizeCm: 10 });
    const [g] = checkInvariants(normalizeGardens([garden("g", [raw])], []).gardens);
    expect(g.beds[0].layout).toBeUndefined();
    expect(g.beds[0].cellSizeCm).toBe(10);
    expect(g.beds[0].plantings).toEqual(raw.plantings);

    const noSize = { ...raw, width: 50, height: 2, cellSizeCm: undefined };
    const [g2] = normalizeGardens([garden("g", [noSize])], []).gardens;
    expect(g2.beds[0].layout).toBeUndefined();
    expect(g2.beds[0].plantings).toEqual(raw.plantings);
  });

  it("drops hostile counts and keeps valid ones", () => {
    const raw = rawBed([
      growing("a", ["0-0"], { count: count(9, 1) }),
      growing("b", ["1-0"], { count: count(9, 1, "pea") }),
      growing("c", ["2-0"], { count: { plants: 1e12, cells: 1, plantId: "carrot" } }),
      growing("d", ["3-0"], { count: "nine" as never }),
    ]);
    const ps = Object.fromEntries(normalizeGardens([garden("g", [raw])], []).gardens[0].beds[0].plantings.map((p) => [p.id, p]));
    expect(ps.a.count).toEqual(count(9, 1));
    for (const id of ["b", "c", "d"]) expect(ps[id].count, id).toBeUndefined();
  });

  it("sanitizeBedGrid returns the bed itself when nothing changes", () => {
    const bed = makeBed([], { layout: "squares", cellSizeCm: FT, gridUpdatedAt: T1 });
    expect(sanitizeBedGrid(bed)).toBe(bed);
  });

  it("addBed sanitises garden-file fields; the planner file keeps counts and grownAs", () => {
    const store = createTestStore();
    const gid = store.getState().addGarden("G");
    const bad = store.getState().addBed(gid, { name: "B", x: 0, y: 0, width: 1e7, height: 2, environmentType: "outdoor_bed", cellSizeCm: 5, layout: "free", gridUpdatedAt: "x" })!;
    expect(bedOf(store, gid, bad)).toMatchObject({ width: LIMITS.bedSide });
    expect(bedOf(store, gid, bad).layout).toBeUndefined();
    expect("cellSizeCm" in bedOf(store, gid, bad)).toBe(false);
    const ok = store.getState().addBed(gid, { name: "S", x: 0, y: 0, width: 4, height: 8, environmentType: "raised_bed", cellSizeCm: FT, layout: "squares", gridUpdatedAt: T1 })!;
    const target = bedOf(store, gid, ok);
    expect(target).toMatchObject({ layout: "squares", cellSizeCm: FT, gridUpdatedAt: T1 });
    const exported = makeBed([growing("a", ["0-0"], { count: count(9, 1) }), cleared("h", ["1-0"], { grownAs: "grid" })], { layout: "squares", cellSizeCm: FT });
    const imported = importedBedPlantings({ id: gid, season: "2026" }, target, clone(exported), T2);
    expect(imported.map((p) => [p.count, p.grownAs])).toEqual([[count(9, 1), undefined], [undefined, "grid"]]);
  });
});

describe("merge grid rule (§6.3)", () => {
  const GRID = FT;

  it("equal stamps merge exactly as before, whatever the global sizes", () => {
    const a = garden("g", [makeBed([growing("x", ["0-0"], { updatedAt: T2 })])]);
    const b = garden("g", [makeBed([growing("x", ["0-0"], { updatedAt: T1, notes: "old" }), growing("y", ["1-0"])], { width: 5 })]);
    const plain = mergeGarden(a, b, 0);
    expect(mergeGarden(a, b, 0, 25, P)).toEqual(plain);
    expect(mergeGarden(a, b, 0, 10, P)).toEqual(plain);
    expect(plain.beds[0].width).toBe(4);
  });

  it("layout-only: the newer grid wins, history of the older side keeps its layout, both directions agree", () => {
    const shared = growing("s", ["0-0"]);
    const a = garden("g", [makeBed([shared, cleared("ha", ["2-2"], { updatedAt: T4 })], { layout: "squares", cellSizeCm: GRID, gridUpdatedAt: T3, name: "A" })]);
    const b = garden("g", [makeBed([shared, cleared("y", ["1-1"], { updatedAt: T2 })], { name: "B" })]);
    const ab = mergeGarden(a, b, 0, GRID, P);
    const ba = mergeGarden(b, a, 0, GRID, P);
    expect(ab.beds[0].name).toBe("A");
    expect(ba.beds[0].name).toBe("B");
    for (const m of [ab, ba]) {
      const bed = m.beds[0];
      expect([bed.layout, bed.cellSizeCm, bed.gridUpdatedAt]).toEqual(["squares", GRID, T3]);
      const y = bed.plantings.find((p) => p.id === "y")!;
      expect([y.grownAs, y.updatedAt, y.cells, y.count]).toEqual(["grid", T2, ["1-1"], undefined]);
      expect(bed.plantings.find((p) => p.id === "ha")!.grownAs).toBeUndefined();
      expect(bed.plantings.find((p) => p.id === "s")!.grownAs).toBeUndefined();
    }
    const strip = (g: Garden) => canon(g).map((b) => ({ ...b, name: "" }));
    expect(strip(ab)).toEqual(strip(ba));
  });

  it("layout stamp on shared ids: an older build's note edit keeps the winner's reading", () => {
    // A switched classic → squares at T3, then cleared X (square era, no grownAs).
    const xA = cleared("X", ["0-0"], { clearedDate: "2026-08-01", plantedDate: "2026-05-01", plannedDate: "2026-05-01", updatedAt: T4 });
    // B (older build) got X and edited its note later; B also cleared Y before syncing.
    const xB = { ...xA, notes: "from B", updatedAt: T5 };
    const yB = cleared("Y", ["1-0"], { updatedAt: T2 });
    const a = garden("g", [makeBed([xA], { layout: "squares", cellSizeCm: GRID, gridUpdatedAt: T3 })]);
    const b = garden("g", [makeBed([xB, yB])]);
    for (const m of [mergeGarden(a, b, 0, GRID, P), mergeGarden(b, a, 0, GRID, P)]) {
      const ps = Object.fromEntries(m.beds[0].plantings.map((p) => [p.id, p]));
      expect(ps.X.grownAs).toBeUndefined();
      expect(ps.X.notes).toBe("from B");
      expect(ps.Y.grownAs).toBe("grid");
      expect(ps.Y.updatedAt).toBe(T2);
    }
    expect(canon(mergeGarden(a, b, 0, GRID, P)).map((x) => x.plantings)).toEqual(canon(mergeGarden(b, a, 0, GRID, P)).map((x) => x.plantings));
  });

  it("size race: older-side plantings are converted once by overlap with their totals, all merge orders agree", () => {
    // A changed the empty bed from 30 cm to 10 cm (12 × 6 cells) and planted; B, unsynced, planted on the 30 cm grid.
    const a = garden("g", [makeBed([growing("a1", ["0-0", "1-0"], { plantId: "garlic", updatedAt: T4, plantedDate: "2026-07-01", plannedDate: "2026-07-01" })],
      { width: 12, height: 6, cellSizeCm: 10, gridUpdatedAt: T3 })]);
    const b = garden("g", [makeBed([
      growing("b1", ["0-0"], { updatedAt: T2 }),
      growing("b2", ["3-1"], { plantId: "tomato", updatedAt: T2 }),
      cleared("b3", ["1-1", "2-1"], { updatedAt: T2, count: count(30, 2) }),
    ], { width: 4, height: 2 })]);
    const ab = mergeGarden(a, b, 0, 30, P);
    const ba = mergeGarden(b, a, 0, 30, P);
    const relay = mergeGarden(a, mergeGarden(b, a, 0, 30, P), 0, 30, P);
    for (const m of [ab, ba, relay]) checkInvariants([m]);
    expect(canon(ab).map((x) => ({ ...x, name: "" }))).toEqual(canon(ba).map((x) => ({ ...x, name: "" })));
    expect(canon(relay)).toEqual(canon(ab));

    const bed = ab.beds[0];
    expect([bed.width, bed.height, bed.cellSizeCm, bed.gridUpdatedAt]).toEqual([12, 6, 10, T3]);
    const ps = Object.fromEntries(bed.plantings.map((p) => [p.id, p]));
    // b1's 9 keys of 10 cm minus the two A planted later (a1 wins them).
    expect(ps.a1.cells).toEqual(["0-0", "1-0"]);
    expect(ps.b1.cells).toEqual(["2-0", "0-1", "1-1", "2-1", "0-2", "1-2", "2-2"]);
    expect(ps.b1.count).toEqual(count(1, 9));
    expect(plantsInPlanting(ps.b1, P.get("carrot"), bed, 30)).toBe(1);
    // A tomato on the old 30 cm cell (3, 1) covers 10 cm cells 9..11 × 3..5.
    expect(ps.b2.cells).toHaveLength(9);
    expect(plantsInPlanting(ps.b2, P.get("tomato"), bed, 30)).toBe(1);
    // History keeps its plant number through the explicit count.
    expect(ps.b3.cells).toHaveLength(18);
    expect(plantsInPlanting(ps.b3, P.get("carrot"), bed, 30)).toBe(30);
    expect(ps.b3.updatedAt).toBe(T2);
  });

  it("size race: a planting on both sides takes the winner's keys and count", () => {
    const converted = growing("s", ["0-0", "1-0", "2-0", "0-1", "1-1", "2-1", "0-2", "1-2", "2-2"], { updatedAt: T3, count: count(9, 9) });
    const old = growing("s", ["0-0"], { updatedAt: T4, notes: "edited on B", count: count(9, 1) });
    const a = garden("g", [makeBed([converted], { width: 12, height: 6, cellSizeCm: 10, gridUpdatedAt: T3 })]);
    const b = garden("g", [makeBed([old], { width: 4, height: 2 })]);
    for (const m of [mergeGarden(a, b, 0, 30, P), mergeGarden(b, a, 0, 30, P)]) {
      const s = m.beds[0].plantings[0];
      expect(s.cells).toEqual(converted.cells);
      expect(s.count).toEqual(count(9, 9));
      expect(s.notes).toBe("edited on B");
    }
  });

  it("an older build's merge in between cuts keys (named residual); the next new-build merge restores the grid", () => {
    const a = garden("g", [makeBed([growing("a1", ["10-5"], { updatedAt: T4 })], { width: 12, height: 6, cellSizeCm: 10, gridUpdatedAt: T3 })]);
    // An older build keeps its local bed (4 × 2 cells) and filters A's crop out: fitToBed with the old size.
    const olderB = garden("g", [makeBed([], { width: 4, height: 2 })]);
    const olderMerge: Garden = { ...olderB, beds: [withPlantings(olderB.beds[0], fitToBed(olderB.beds[0], mergePlantings([], a.beds[0].plantings)))] };
    expect(olderMerge.beds[0].plantings).toEqual([]);
    const next = mergeGarden(olderMerge, a, 0, 30, P);
    expect([next.beds[0].width, next.beds[0].cellSizeCm]).toEqual([12, 10]);
    expect(next.beds[0].plantings.map((p) => p.id)).toEqual(["a1"]);
  });

  it("handover onto a block frozen in an older layout creates a new block; onto one without, it extends", () => {
    const loser = growing("l", ["0-0", "1-0"], { plantedDate: "2026-03-01", plannedDate: "2026-03-01" });
    const winner = growing("w", ["0-0"], { updatedAt: T2 });
    const base = `l~c-${h("w", "2026-04-10")}`;
    const frozen = cleared(base, ["5-5"], { grownAs: "grid" });
    const out = resolveDoubleClaims([loser, winner, frozen]);
    expect(out.find((p) => p.id === base)!.cells).toEqual(["5-5"]);
    expect(out.find((p) => p.id === `${base}~2`)!.cells).toEqual(["0-0"]);
    const plain = resolveDoubleClaims([loser, winner, { ...frozen, grownAs: undefined }]);
    expect(plain.find((p) => p.id === base)!.cells).toEqual(["5-5", "0-0"]);
  });

  it("counts and grownAs follow updatedAt; an older-build round trip keeps them and free beds", () => {
    const local = [growing("x", ["0-0"], { count: count(9, 1), updatedAt: T2 }), cleared("h", ["1-0"], { grownAs: "grid", updatedAt: T1 })];
    const remote = [growing("x", ["0-0"], { count: count(4, 1), updatedAt: T3 }), cleared("h", ["1-0"], { updatedAt: T0 })];
    const merged = mergePlantings(local, remote);
    expect(merged[0].count).toEqual(count(4, 1));
    expect(merged[1].grownAs).toBe("grid");

    const freeBed = makeBed([growing("g", ["0-0", "1-0", "2-0"], { plantId: "garlic", count: count(6, 3, "garlic") }), cleared("c", ["5-5"], { grownAs: "squares" })],
      { width: 12, height: 10, layout: "free", cellSizeCm: 10, gridUpdatedAt: T1 });
    const state = [garden("g", [freeBed])];
    const roundTrip = normalizeGardens(JSON.parse(JSON.stringify(state)), []).gardens;
    expect(roundTrip).toEqual(normalizeGardens(state, []).gardens);
    expect(roundTrip[0].beds[0]).toMatchObject({ layout: "free", cellSizeCm: 10, gridUpdatedAt: T1 });
  });
});

describe("older builds and stored free beds (§4.1)", () => {
  const keys = Array.from({ length: 24 }, (_, i) => `${i % 12}-${Math.floor(i / 12)}`);
  const freeBed = () => makeBed([growing("garlic", keys, { plantId: "garlic" })], { width: 12, height: 10, layout: "free", cellSizeCm: 10 });

  it("stores full rows with a matching signature", () => {
    const bed = freeBed();
    expect(bed.cells).toHaveLength(24);
    expect(bed.cellsSig).toBe(hashCells(bed.cells));
    expect(bed.cells).toEqual(deriveCells(bed, bed.plantings));
  });

  it("an older auto-fill and an older tap change only the touched cells", () => {
    const bed = freeBed();
    const g = garden("g", [bed]);
    const filled = handOverCells(g, bed, [...bed.cells, { cellX: 0, cellY: 5, plantId: "pea" }], T3);
    expect(filled.plantings.find((p) => p.id === "garlic")!.cells).toEqual(keys);
    expect(filled.cells).toHaveLength(25);

    const tapped = oldSetCell(g, "b", { cellX: 3, cellY: 0, plantId: "pea" });
    const [n] = normalizeGardens([tapped], []).gardens;
    const garlic = n.beds[0].plantings.find((p) => p.id === "garlic")!;
    expect(garlic.cells).toEqual(keys.filter((k) => k !== "3-0"));
    expect(n.beds[0].layout).toBe("free");
  });
});

describe("readers with a bed's own cell size", () => {
  it("bedUseByMonth weighs beds by area; classic beds unchanged", () => {
    const ctx: ForecastCtx = { lastFrostDate: "2026-05-15", today: new Date(2026, 0, 1), plantMap: P, locationLat: null, gardenCreatedAt: "2026-01-01", gridCellSizeCm: 30 };
    const plant = growing("p", ["0-0"], { plantedDate: "2026-04-01", plannedDate: "2026-04-01" });
    const small = makeBed([plant], { width: 1, height: 1 });
    const big = makeBed([], { id: "b2", width: 1, height: 1, layout: "squares", cellSizeCm: 60 });
    const one = bedUseByMonth([small], 2026, ctx);
    const both = bedUseByMonth([small, big], 2026, ctx);
    const april = one.findIndex((m) => m.month === 3);
    // The 60 cm bed is four cells of the global size: the used share drops to a fifth.
    expect(both[april].usable).toBeCloseTo(one[april].usable * 5, 6);
    expect(both[april].used).toBe(one[april].used);
  });

  it("validatePlacement keeps cell radii in classic beds and uses cm in square beds", () => {
    const antagonist = [...P.values()].find((p) => p.antagonists.length > 0 && P.has(p.antagonists[0]))!;
    const other = antagonist.antagonists[0];
    const rows = [{ cellX: 0, cellY: 0, plantId: other }];
    const classic = { ...makeBed([]), cells: rows };
    const squares = { ...classic, layout: "squares" as const, cellSizeCm: FT };
    const near = (bed: Bed, x: number) => validatePlacement(antagonist.id, x, 0, bed, P, FT).issues.filter((i) => i.type === "antagonist").map((i) => i.messageKey);
    expect(near(classic, 3)).toEqual(["validation.antagonistNear"]);
    // 3 squares of 1 ft are 91 cm: outside the 90 cm radius.
    expect(near(squares, 3)).toEqual([]);
    expect(near(squares, 2)).toEqual(["validation.antagonistNear"]);
    expect(near(squares, 1)).toEqual(["validation.antagonistDirect"]);
  });
});

describe("shared links (§9)", () => {
  it("refuses link beds above linkBedCells", () => {
    expect(isLinkBedTooLarge({ w: 100, h: 100 })).toBe(false);
    expect(isLinkBedTooLarge({ w: 100, h: 101 })).toBe(true);
    expect(isLinkBedTooLarge({ w: 1e7, h: 1e7 })).toBe(true);
    expect(isLinkBedTooLarge({ w: "x", h: 5 })).toBe(false);
    // A side below one cell counts as one: a 1e7 × 0 bed is no way around the limit.
    expect(isLinkBedTooLarge({ w: 1e7, h: 0 })).toBe(true);
    expect(isLinkBedTooLarge({ w: 1e7, h: -4 })).toBe(true);

    const store = createTestStore();
    const template = { v: 1 as const, name: "T", beds: [
      { name: "Huge", w: 1e7, h: 2, env: "outdoor_bed", cells: [[0, 0, "carrot"]] as Array<[number, number, string]> },
      { name: "Fine", w: 4, h: 2, env: "outdoor_bed", cells: [[0, 0, "carrot"]] as Array<[number, number, string]> },
      { name: "Flat", w: 3, h: 0, env: "outdoor_bed", cells: [[2, 0, "pea"]] as Array<[number, number, string]> },
      { name: "Broken", w: Number.NaN, h: 2, env: "outdoor_bed", cells: [] as Array<[number, number, string]> },
      { name: "Text", w: "4" as unknown as number, h: 2, env: "outdoor_bed", cells: [] as Array<[number, number, string]> },
    ] };
    const gid = importTemplateToStore(template, store.getState().addGarden, (g, b) => { store.getState().addBed(g, b as never); }, store.getState().setCell, store.getState);
    const beds = store.getState().gardens.find((g) => g.id === gid)!.beds;
    // Huge is too large; a bed whose size is not a number is left out; a zero side becomes one cell.
    expect(beds.map((b) => b.name)).toEqual(["Fine", "Flat"]);
    expect(beds[0].cells).toHaveLength(1);
    expect([beds[1].width, beds[1].height, beds[1].cells.map((c) => c.plantId)]).toEqual([3, 1, ["pea"]]);
  });
});

describe("plant numbers on classic beds are cell counts (no behaviour change)", () => {
  it("every label helper equals the row count for random classic beds", async () => {
    const { plantsOnRows, plantsByCrop } = await import("@/lib/plantCounts");
    const r = rng(7);
    for (let i = 0; i < 30; i++) {
      const plantings: Planting[] = [];
      for (let j = 0; j < 5; j++) plantings.push(growing(`p${j}`, [`${r.int(5)}-${r.int(5)}`, `${r.int(5)}-${r.int(5)}`].filter((k, n, a) => a.indexOf(k) === n), { plantId: r.pick(["carrot", "tomato", "garlic"]) }));
      const bed = makeBed(resolveDoubleClaims(plantings), { width: 5, height: 5 });
      expect(plantsOnRows(bed, P, 30)).toBe(bed.cells.length);
      for (const [id, n] of plantsByCrop(bed, bed.cells, P, 30)) expect(n).toBe(bed.cells.filter((c) => c.plantId === id).length);
    }
  });
});

describe("backup import: the global cell size is range-checked (§15.2)", () => {
  it("keeps the current value for 0 or a string and takes a valid one", async () => {
    const { importAllData } = await import("@/lib/dataImport");
    const { buildExportData } = await import("@/lib/dataExport");
    const { useStore } = await import("@/store");
    const backup = (gridCellSizeCm: unknown) => {
      const data = buildExportData();
      return { ...data, data: { ...data.data, settings: { ...data.data.settings, gridCellSizeCm } } } as typeof data;
    };
    useStore.setState({ gridCellSizeCm: 30 });
    for (const bad of [0, "30", Number.NaN, 500]) {
      await importAllData(backup(bad), "overwrite");
      expect(useStore.getState().gridCellSizeCm, String(bad)).toBe(30);
    }
    await importAllData(backup(FT), "overwrite");
    expect(useStore.getState().gridCellSizeCm).toBe(FT);
  });
});

describe("yield and plant numbers in square beds", () => {
  const ctx = (): ForecastCtx => ({ lastFrostDate: "2026-05-15", today: new Date(2026, 8, 1), plantMap: P, locationLat: null, gardenCreatedAt: "2025-01-01", gridCellSizeCm: 30 });
  const sq: Partial<Bed> = { width: 2, height: 2, layout: "squares", cellSizeCm: 30 };

  it("forecastPlanting = plantingAreaM2 × kg/m², never scaled by density, even in a crowded bed", () => {
    const carrot = P.get("carrot")!;
    // Every key taken, carrots far above their default: classic beds would scale these down.
    const crowded = makeBed([
      growing("c", ["0-0", "1-0"], { count: count(400, 2) }),
      growing("t", ["0-1", "1-1"], { plantId: "tomato", count: count(12, 2, "tomato") }),
    ], sq);
    const plain = makeBed([growing("c", ["0-0", "1-0"])], sq);
    for (const bed of [crowded, plain]) {
      const c = bed.plantings.find((p) => p.id === "c")!;
      const f = forecastPlanting(c, bed, ctx())!;
      expect(f.areaM2).toBeCloseTo(plantingAreaM2(c, carrot, bed, 30), 10);
      expect(f.kg).toBeCloseTo(plantingAreaM2(c, carrot, bed, 30) * carrot.expectedYieldKgPerM2!, 10);
    }
    // Each planting is capped by its own footprint (2 squares of 30 cm), not shared with its neighbour.
    expect(forecastPlanting(crowded.plantings.find((p) => p.id === "c")!, crowded, ctx())!.areaM2).toBeCloseTo(0.18, 10);
  });

  it("getHarvestReady and gardenSeasonsList count plants: 16 carrots per square by default, an explicit count as given", () => {
    const bed = makeBed([
      growing("c", ["0-0", "1-0"]),
      growing("g", ["0-1", "1-1"], { plantId: "garlic", count: count(5, 2, "garlic"), plantedDate: "2025-10-10", plannedDate: "2025-10-10" }),
    ], sq);
    const g = garden("g", [bed]);
    const ready = getHarvestReady([g], P, new Date(2026, 5, 15), "2026-05-15", 30);
    expect(ready.find((r) => r.plantId === "carrot")!.cells).toBe(32);

    const seasons = gardenSeasonsList(g, [], { ...ctx(), today: new Date(2026, 5, 15) }, 30);
    const total = seasons.reduce((n, e) => n + e.plants, 0);
    expect(total).toBe(32 + 5);
    // The crop list per bed still counts cells (its unit is a cell).
    expect(seasons.flatMap((e) => e.beds.flatMap((b) => b.crops.map((c) => c.cells))).reduce((a, b) => a + b, 0)).toBe(4);
  });
});

describe("merge grid rule: ties and accepted residuals", () => {
  it("a shared id with equal updatedAt: the size race takes the winner's keys in both merge orders", () => {
    const converted = growing("s", ["0-0", "1-0", "2-0"], { updatedAt: T2, count: count(3, 3), notes: "A" });
    const old = growing("s", ["0-0"], { updatedAt: T2, notes: "B" });
    const a = garden("g", [makeBed([converted], { width: 12, height: 6, cellSizeCm: 10, gridUpdatedAt: T3 })]);
    const b = garden("g", [makeBed([old], { width: 4, height: 2 })]);
    const ab = mergeGarden(a, b, 0, 30, P).beds[0].plantings[0];
    const ba = mergeGarden(b, a, 0, 30, P).beds[0].plantings[0];
    // mergePlantings keeps the local copy on a tie; the grid rule follows that choice.
    expect([ab.notes, ba.notes]).toEqual(["A", "B"]);
    expect(ab.cells).toEqual(converted.cells);
    expect(ba.cells).toEqual(converted.cells);
    expect(ba.count).toEqual(converted.count);
  });

  it("accepted residual (§6.3): an older classic bed without its own size is read at each device's global size", () => {
    // B never stored a cell size; the size race exists only where B's effective size differs from A's.
    const a = garden("g", [makeBed([], { width: 12, height: 6, cellSizeCm: 10, gridUpdatedAt: T3 })]);
    const b = garden("g", [makeBed([growing("b1", ["0-0"], { updatedAt: T2 })], { width: 4, height: 2 })]);
    const at30 = mergeGarden(a, b, 0, 30, P).beds[0].plantings[0];
    const at10 = mergeGarden(a, b, 0, 10, P).beds[0].plantings[0];
    expect(at30.cells).toHaveLength(9);
    expect(at30.count).toEqual(count(1, 9));
    expect(at10.cells).toEqual(["0-0"]);
    expect(at10.count).toBeUndefined();
  });
});
