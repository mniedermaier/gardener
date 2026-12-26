/**
 * Square beds with plant counts, stage 2 (docs/design/plant-counts-and-free-beds.md
 * §5, §6.4, §7, §12): plants per square, the density note, "This square only",
 * the map swap of "Create a new bed with this grid", sharing links with cell
 * sizes, layouts and row densities, and auto-fill in square beds.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { create } from "zustand";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, Planting, SiteBedObject, SiteLayer, SiteObject } from "@/types/garden";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import { createSiteSlice, type SiteSlice } from "@/store/siteSlice";
import { mergeGarden, withPlantings } from "@/lib/plantings";
import { plantsInPlanting, plantsPerKey } from "@/lib/plantCounts";
import { densityIssue } from "@/lib/placementValidation";
import { bedFootprintCm, centreOf, originKeepingCentre, siteCtx } from "@/lib/site";
import { decodeGardenFromUrl, encodeGardenToUrl, importTemplateToStore } from "@/lib/sharing";
import { recommendBedPlanting } from "@/lib/bedRecommendation";

const plants = plantsData as Plant[];
const P = new Map(plants.map((p) => [p.id, p]));
const carrot = P.get("carrot")!;
const tomato = P.get("tomato")!;
const FT = 30.48;
const T1 = "2026-04-01T10:00:00.000Z";

const growing = (id: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId: "carrot", cells, status: "growing", plantedDate: "2026-04-10", plannedDate: "2026-04-10", updatedAt: T1, ...over,
});
function squareBed(plantings: Planting[], over: Partial<Bed> = {}): Bed {
  return withPlantings({ id: "b", name: "Bed", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "squares", cellSizeCm: FT, ...over }, plantings);
}

type Store = SettingsSlice & GardenSlice & SiteSlice;
const createStore = () => create<Store>()((...a) => ({ ...createSettingsSlice(...a), ...createGardenSlice(...a), ...createSiteSlice(...a) }));

describe("one plant in a square-bed rectangle", () => {
  it("places and promotes whole footprints and rejects blocked or incomplete rectangles", () => {
    const store = createStore();
    const actions = store.getState();
    const gid = actions.addGarden("G");
    const bid = actions.addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", layout: "squares", cellSizeCm: FT, paths: ["3-0"] })!;
    const bed = () => store.getState().gardens[0].beds[0];
    const crop = { plantId: "tomato", onePlant: true as const };
    expect(actions.placePlanting(gid, bid, { ...crop, cells: ["2-0", "3-0"] })).toBeNull();
    expect(actions.placePlanting(gid, bid, { ...crop, cells: ["0-0", "1-1"] })).toBeNull();
    const id = actions.placePlanting(gid, bid, { ...crop, cells: ["0-0", "1-0"] })!;
    expect(bed().plantings[0]).toMatchObject({ id, count: { plants: 1, cells: 2 } });
    expect(actions.placePlanting(gid, bid, { ...crop, cells: ["1-0", "2-0"] })).toBeNull();
    expect(actions.splitCell(gid, bid, 0, 0)).toBe(id);
    actions.togglePath(gid, bid, 1, 0);
    expect(bed().paths).toEqual(["3-0"]);
    actions.updateCell(gid, bid, 1, 0, { notes: "Pruned" });
    expect(bed().plantings[0]).toMatchObject({ notes: "Pruned", cells: ["0-0", "1-0"] });

    const keys = ["0-1", "1-1", "0-2", "1-2"];
    const plan = actions.addPlanting(gid, bid, { ...crop, cells: keys, plannedDate: "2026-04-15" })!;
    const promoted = actions.promotePlanting(gid, bid, plan, undefined, ["0-1"])!;
    expect(bed().plantings.find((p) => p.id === promoted)).toMatchObject({ status: "growing", cells: keys, count: { plants: 1, cells: 4 } });
    actions.removeCell(gid, bid, 1, 0);
    expect(bed().cells.map(({ cellX, cellY }) => `${cellX}-${cellY}`)).toEqual(keys);

    const next = actions.addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-1"], plannedDate: "2026-05-15" })!;
    expect(actions.promotePlanting(gid, bid, next)).toBeTruthy();
    expect(bed().plantings.find((p) => p.id === promoted)).toMatchObject({ status: "cleared", cells: keys });
    expect(bed().cells.map((cell) => cell.plantId)).toEqual(["lettuce"]);
  });

  it("merges a newer trellis edge and its later removal", () => {
    const withEdge = squareBed([], { trellis: { edge: "top", updatedAt: T1 } });
    const removed = { ...withEdge, trellis: { edge: null, updatedAt: "2026-04-02T10:00:00.000Z" } };
    const garden = (bed: Bed): Garden => ({ id: "g", name: "G", season: "2026", beds: [bed], createdAt: T1, updatedAt: T1 });
    expect(mergeGarden(garden(squareBed([])), garden(withEdge)).beds[0].trellis).toEqual(withEdge.trellis);
    expect(mergeGarden(garden(withEdge), garden(removed)).beds[0].trellis).toEqual(removed.trellis);
    expect(mergeGarden(garden(removed), garden(withEdge)).beds[0].trellis).toEqual(removed.trellis);
  });
});

describe("plantsPerKey", () => {
  it("square beds: the count's density, else the crop's default per square", () => {
    const bed = squareBed([]);
    expect(plantsPerKey(growing("a", ["0-0", "1-0"]), carrot, bed, 30)).toBe(16);
    expect(plantsPerKey(growing("a", ["0-0", "1-0", "2-0"], { count: { plants: 10, cells: 3, plantId: "carrot" } }), carrot, bed, 30)).toBeCloseTo(10 / 3);
    expect(plantsPerKey(growing("t", ["0-0"], { plantId: "tomato" }), tomato, bed, 30)).toBe(1);
  });

  it("classic beds: one per cell, a count's density when set; a foreign count is ignored", () => {
    const bed = squareBed([], { layout: undefined, cellSizeCm: undefined });
    expect(plantsPerKey(growing("a", ["0-0"]), carrot, bed, 30)).toBe(1);
    expect(plantsPerKey(growing("a", ["0-0"], { count: { plants: 4, cells: 1, plantId: "carrot" } }), carrot, bed, 30)).toBe(4);
    expect(plantsPerKey(growing("a", ["0-0"], { count: { plants: 4, cells: 1, plantId: "tomato" } }), carrot, bed, 30)).toBe(1);
  });

  it("free beds: the default stations spread over the keys", () => {
    const bed = squareBed([], { layout: "free", cellSizeCm: 10, width: 20, height: 20 });
    const garlic = P.get("garlic")!;
    const row = growing("g", Array.from({ length: 24 }, (_, i) => `${i % 12}-${Math.floor(i / 12)}`), { plantId: "garlic" });
    expect(plantsPerKey(row, garlic, bed, 30) * 24).toBeCloseTo(plantsInPlanting(row, garlic, bed, 30));
  });
});

describe("densityIssue (stage 2 density note)", () => {
  it("notes a square bed planting above twice the crop's default, never a classic bed or history", () => {
    const bed = squareBed([]);
    const at = (plantsPerSquare: number, over: Partial<Planting> = {}) =>
      densityIssue(growing("a", ["0-0", "1-0"], { count: { plants: plantsPerSquare * 2, cells: 2, plantId: "carrot" }, ...over }), carrot, bed, 30);
    expect(at(32)).toBeNull(); // exactly twice the default of 16
    expect(at(33)).toMatchObject({ messageKey: "validation.tooDense", type: "spacing", perSquare: 33, messageParams: { plant: "carrot" } });
    expect(at(33, { status: "cleared" })).toBeNull();
    expect(densityIssue(growing("t", ["0-0"], { plantId: "tomato", count: { plants: 3, cells: 1, plantId: "tomato" } }), tomato, bed, 30)).toMatchObject({ perSquare: 3 });
    expect(densityIssue(growing("a", ["0-0"], { count: { plants: 99, cells: 1, plantId: "carrot" } }), carrot, squareBed([], { layout: undefined }), 30)).toBeNull();
    expect(densityIssue(growing("a", ["0-0"]), undefined, bed, 30)).toBeNull();
  });
});

describe("splitCell (\"This square only\")", () => {
  let store: ReturnType<typeof createStore>;
  let gid = "";
  let bid = "";
  const bed = () => store.getState().gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;
  beforeEach(() => {
    store = createStore();
    gid = store.getState().addGarden("G");
    bid = store.getState().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", layout: "squares", cellSizeCm: FT })!;
    store.getState().setBedPlantings(gid, bid, [growing("c", ["0-0", "1-0", "2-0", "3-0"], { count: { plants: 36, cells: 4, plantId: "carrot" } })]);
  });

  it("gives the square to a new planting with the same fields and density; a count edit then touches only it", () => {
    const id = store.getState().splitCell(gid, bid, 1, 0)!;
    expect(id).not.toBe("c");
    const split = bed().plantings.find((p) => p.id === id)!;
    const kept = bed().plantings.find((p) => p.id === "c")!;
    expect(split).toMatchObject({ cells: ["1-0"], plantId: "carrot", plantedDate: "2026-04-10", count: { plants: 36, cells: 4 } });
    expect(kept.cells).toEqual(["0-0", "2-0", "3-0"]);
    expect(plantsInPlanting(split, carrot, bed(), 30) + plantsInPlanting(kept, carrot, bed(), 30)).toBe(36);
    store.getState().updatePlanting(gid, bid, id, { count: 4 });
    expect(plantsInPlanting(bed().plantings.find((p) => p.id === id)!, carrot, bed(), 30)).toBe(4);
    expect(plantsInPlanting(bed().plantings.find((p) => p.id === "c")!, carrot, bed(), 30)).toBe(27);
    // Cells stay derived from the plantings.
    expect(bed().cells.find((c) => c.cellX === 1)?.plantingId).toBe(id);
  });

  it("returns the planting itself when it holds the square alone, and null on an empty square", () => {
    const id = store.getState().splitCell(gid, bid, 1, 0)!;
    const before = store.getState().gardens;
    expect(store.getState().splitCell(gid, bid, 1, 0)).toBe(id);
    expect(store.getState().gardens).toBe(before);
    expect(store.getState().splitCell(gid, bid, 0, 3)).toBeNull();
  });
});

describe("swapBedPlacement (Create a new bed with this grid, §3.6)", () => {
  let store: ReturnType<typeof createStore>;
  let gid = "";
  let oldId = "";
  let newId = "";
  const garden = () => store.getState().gardens.find((g) => g.id === gid)!;
  const site = () => garden().site!;
  const putSite = (s: SiteLayer) => store.setState({ gardens: store.getState().gardens.map((g) => (g.id === gid ? { ...g, site: s } : g)) });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T10:00:00.000Z"));
    store = createStore();
    store.setState({ unitSystem: "metric", gridCellSizeCm: 30 });
    gid = store.getState().addGarden("G");
    // Old: classic 4 × 8 cells at 30 cm (120 × 240 cm); new: 4 × 8 squares of 1 ft (121.9 × 243.8 cm).
    oldId = store.getState().addBed(gid, { name: "Old", x: 0, y: 0, width: 4, height: 8, environmentType: "outdoor_bed" })!;
    newId = store.getState().addBed(gid, { name: "New", x: 0, y: 1, width: 4, height: 8, environmentType: "outdoor_bed", layout: "squares", cellSizeCm: FT })!;
    store.getState().initSite(gid);
    // initSite places every bed; the new bed is not placed yet in the real flow.
    store.getState().removeSiteObjects(gid, [`so-bed-${newId}`]);
    const old = site().objects.find((o) => o.id === `so-bed-${oldId}`)!;
    store.getState().updateSiteObject(gid, old.id, { rotationDeg: 30, z: 7, notes: "by the fence" });
    store.getState().moveSiteObjects(gid, [{ id: old.id, x: 500, y: 300 }]);
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the centre (to 0.1 cm), rotation, z and the place's note; the old placement goes with a tombstone", () => {
    const old = site().objects.find((o) => o.id === `so-bed-${oldId}`)! as SiteBedObject;
    const ctxBefore = siteCtx(garden(), 30);
    const centreBefore = centreOf(old, ctxBefore);
    vi.setSystemTime(new Date("2026-06-01T10:00:05.000Z"));
    expect(store.getState().swapBedPlacement(gid, oldId, newId)).toBe("swapped");
    const placed = site().objects.find((o) => o.id === `so-bed-${newId}`)! as SiteBedObject;
    expect(site().objects.some((o) => o.id === `so-bed-${oldId}`)).toBe(false);
    expect(site().removed?.[`so-bed-${oldId}`]).toBe("2026-06-01T10:00:05.000Z");
    expect(placed).toMatchObject({ kind: "bed", bedId: newId, rotationDeg: 30, z: 7, notes: "by the fence", updatedAt: "2026-06-01T10:00:05.000Z" });
    const centreAfter = centreOf(placed, siteCtx(garden(), 30));
    expect(Math.abs(centreAfter[0] - centreBefore[0])).toBeLessThanOrEqual(0.1);
    expect(Math.abs(centreAfter[1] - centreBefore[1])).toBeLessThanOrEqual(0.1);
  });

  it("one undo (deleteBed + restoreSiteObjects) removes the new bed and restores the old object exactly", () => {
    const old = site().objects.find((o) => o.id === `so-bed-${oldId}`)! as SiteBedObject;
    store.getState().swapBedPlacement(gid, oldId, newId);
    store.getState().deleteBed(gid, newId);
    store.getState().restoreSiteObjects(gid, [old]);
    const back = site().objects.find((o) => o.id === `so-bed-${oldId}`)!;
    const { updatedAt: _a, ...rest } = back;
    const { updatedAt: _b, ...want } = old;
    void _a; void _b;
    expect(rest).toEqual(want);
    expect(site().objects.some((o) => o.id === `so-bed-${newId}`)).toBe(false);
    expect(site().removed?.[`so-bed-${oldId}`]).toBeUndefined();
  });

  it("refused by the map limits: nothing changes and the old object stays", () => {
    // A map already above its byte limit: the swap grows it (tombstone), so it is refused.
    const notes = "x".repeat(2000);
    const pots: SiteObject[] = Array.from({ length: 140 }, (_, i) => ({ id: `so-p${i}`, kind: "pot", x: i, y: 0, rotationDeg: 0, z: 300, diameterCm: 40, notes, updatedAt: "2026-01-01T00:00:00.000Z" }));
    putSite({ ...site(), objects: [...site().objects, ...pots] });
    const before = store.getState().gardens;
    expect(store.getState().swapBedPlacement(gid, oldId, newId)).toBe("refused");
    expect(store.getState().gardens).toBe(before);
  });

  it("unplaced: no placement of the old bed, no map, or an unknown bed", () => {
    expect(store.getState().swapBedPlacement(gid, newId, oldId)).toBe("unplaced");
    expect(store.getState().swapBedPlacement(gid, oldId, "nope")).toBe("unplaced");
    const other = store.getState().addGarden("No map");
    expect(store.getState().swapBedPlacement(other, oldId, newId)).toBe("unplaced");
  });

  it("originKeepingCentre at rotation 0 shifts by half the size difference", () => {
    const from = bedFootprintCm({ width: 4, height: 8 }, 30);
    const to = bedFootprintCm({ width: 4, height: 8, cellSizeCm: FT }, 30);
    expect(originKeepingCentre({ x: 100, y: 100, rotationDeg: 0 }, from, to)).toEqual([99.1, 98.1]);
  });
});

describe("sharing links: cs, l and row densities (§6.4)", () => {
  const garden = (bed: Bed): Garden => ({ id: "g", name: "G", season: "2026", beds: [bed], createdAt: T1, updatedAt: T1 });
  const counted = squareBed([
    growing("c", ["0-0", "1-0", "2-0"], { count: { plants: 10, cells: 3, plantId: "carrot" } }),
    growing("l", ["3-0"], { plantId: "lettuce" }),
  ]);

  function importInto(encoded: string) {
    const store = createStore();
    const template = decodeGardenFromUrl(encoded)!;
    const gid = importTemplateToStore(template, (n) => store.getState().addGarden(n), (g, b) => { store.getState().addBed(g, b as never); },
      (g, b, c) => store.getState().setCell(g, b, c), store.getState, (g, b, p) => store.getState().setBedPlantings(g, b, p));
    return store.getState().gardens.find((g) => g.id === gid)!.beds[0];
  }

  it("exports the bed's own size, the layout and densities only for counted plantings", () => {
    const t = decodeGardenFromUrl(encodeGardenToUrl(garden(counted)))!;
    expect(t.beds[0]).toMatchObject({ cs: FT, l: "squares" });
    expect(t.beds[0].cells).toEqual([[0, 0, "carrot", 3.33, 0], [1, 0, "carrot", 3.33, 0], [2, 0, "carrot", 3.33, 0], [3, 0, "lettuce"]]);
    // A classic bed exports as before.
    const classic = decodeGardenFromUrl(encodeGardenToUrl(garden(squareBed([growing("c", ["0-0"])], { layout: undefined, cellSizeCm: undefined }))))!;
    expect(classic.beds[0]).not.toHaveProperty("cs");
    expect(classic.beds[0]).not.toHaveProperty("l");
    expect(classic.beds[0].cells).toEqual([[0, 0, "carrot"]]);
  });

  it("round trip: the square bed comes back with its size, layout and plant numbers", () => {
    const bed = importInto(encodeGardenToUrl(garden(counted)));
    expect(bed).toMatchObject({ layout: "squares", cellSizeCm: FT, width: 4, height: 4 });
    const c = bed.plantings.find((p) => p.plantId === "carrot")!;
    const l = bed.plantings.find((p) => p.plantId === "lettuce")!;
    expect(c.cells).toEqual(["0-0", "1-0", "2-0"]);
    expect(plantsInPlanting(c, carrot, bed, 30)).toBe(10);
    expect(l.count).toBeUndefined();
    expect(bed.cells).toHaveLength(4);
  });

  it("keeps separate footprints and rounded counts of the same density, and the trellis", () => {
    const tomatoCount = { plants: 1, cells: 2, plantId: "tomato" };
    const carrotCount = { plants: 3, cells: 2, plantId: "carrot" };
    const source = squareBed([
      growing("t1", ["0-0", "1-0"], { plantId: "tomato", count: tomatoCount }),
      growing("t2", ["2-0", "3-0"], { plantId: "tomato", count: tomatoCount }),
      growing("c1", ["0-1"], { count: carrotCount }),
      growing("c2", ["1-1"], { count: carrotCount }),
    ], { trellis: { edge: "top", updatedAt: T1 } });
    const bed = importInto(encodeGardenToUrl(garden(source)));
    expect(bed.trellis?.edge).toBe("top");
    expect(bed.plantings.map((p) => [p.cells, plantsInPlanting(p, P.get(p.plantId), bed, 30)]))
      .toEqual([[["0-0", "1-0"], 1], [["2-0", "3-0"], 1], [["0-1"], 2], [["1-1"], 2]]);
  });

  it("equal crops with different densities stay apart; hostile values are dropped, not guessed", () => {
    const hostile = {
      v: 1, name: "H",
      beds: [{
        name: "X", w: 4, h: 4, env: "outdoor_bed", cs: 5, l: "squares",
        cells: [[0, 0, "carrot", 9], [1, 0, "carrot", 4], [2, 0, "carrot", -3], [3, 0, "carrot", "9"], [0, 1, "carrot", 1e12], [9, 9, "carrot", 4], [0, 0, "radish", 4]],
      }, {
        name: "Y", w: 2, h: 2, env: "outdoor_bed", cs: 30, l: "free", cells: [[0, 0, "carrot", 2]],
      }],
    };
    const store = createStore();
    importTemplateToStore(hostile as never, (n) => store.getState().addGarden(n), (g, b) => { store.getState().addBed(g, b as never); },
      (g, b, c) => store.getState().setCell(g, b, c), store.getState, (g, b, p) => store.getState().setBedPlantings(g, b, p));
    const [x, y] = store.getState().gardens[0].beds;
    // cs 5 is out of range: no own size, so no layout either (a classic bed at the global size).
    expect(x.cellSizeCm).toBeUndefined();
    expect(x.layout).toBeUndefined();
    const of = (key: string) => x.plantings.find((p) => p.cells.includes(key))!;
    expect(of("0-0").count).toEqual({ plants: 9, cells: 1, plantId: "carrot" });
    expect(of("1-0").count).toEqual({ plants: 4, cells: 1, plantId: "carrot" });
    expect(of("0-0").id).not.toBe(of("1-0").id);
    // Unreadable densities: the default (no count); they join one block.
    expect(of("2-0").count).toBeUndefined();
    expect(of("2-0").id).toBe(of("3-0").id);
    expect(of("0-1").count?.plants).toBe(1_000_000);
    expect(x.plantings.flatMap((p) => p.cells)).not.toContain("9-9");
    // First row wins a cell.
    expect(of("0-0").plantId).toBe("carrot");
    // Free beds come as rectangles in a later build: here a classic bed at its own size.
    expect(y).toMatchObject({ cellSizeCm: 30 });
    expect(y.layout).toBeUndefined();
  });

  it("an old template (three-element rows) imports exactly as before, through setCell", () => {
    const store = createStore();
    const setCell = vi.fn((g: string, b: string, c: { cellX: number; cellY: number; plantId: string }) => store.getState().setCell(g, b, c));
    const setBedPlantings = vi.fn();
    importTemplateToStore({ v: 1, name: "Old", beds: [{ name: "B", w: 2, h: 1, env: "outdoor_bed", cells: [[0, 0, "carrot"], [1, 0, "carrot"]] }] },
      (n) => store.getState().addGarden(n), (g, b) => { store.getState().addBed(g, b as never); }, setCell, store.getState, setBedPlantings);
    expect(setCell).toHaveBeenCalledTimes(2);
    expect(setBedPlantings).not.toHaveBeenCalled();
    const bed = store.getState().gardens[0].beds[0];
    expect(bed.plantings).toHaveLength(1);
    expect(bed.layout).toBeUndefined();
  });
});

describe("auto-fill in square beds (§5: step 1 with default counts)", () => {
  const cfg = { gridCellSizeCm: FT, lastFrostDate: "2026-05-15", strategy: "balanced" as const, direction: "rows_ew" as const };
  it("fills every square, while a classic bed at the same size leaves gaps for wide crops", () => {
    const square = squareBed([], { width: 4, height: 8 });
    const classic = squareBed([], { width: 4, height: 8, layout: undefined, cellSizeCm: undefined });
    const inSquares = recommendBedPlanting(square, plants, cfg);
    const inClassic = recommendBedPlanting(classic, plants, cfg);
    expect(new Set(inSquares.map((c) => `${c.cellX}-${c.cellY}`)).size).toBe(32);
    expect(inSquares).toHaveLength(32);
    expect(inClassic.length).toBeLessThanOrEqual(inSquares.length);
    for (const dir of ["rows_ns", "blocks", "companion_clusters"] as const) {
      const cells = recommendBedPlanting(square, plants, { ...cfg, direction: dir });
      expect(new Set(cells.map((c) => `${c.cellX}-${c.cellY}`)).size, dir).toBe(cells.length);
      expect(cells.length, dir).toBe(32);
    }
  });
});
