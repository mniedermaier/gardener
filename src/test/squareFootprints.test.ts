/**
 * One plant across a rectangle of squares and trellis edges (docs/design/plant-counts-and-free-beds.md §6.4, §7.2):
 * the explicit `onePlant` flag, what the store does with such a planting, sanitising of hostile values, links.
 */
import { describe, it, expect } from "vitest";
import { create } from "zustand";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden, Planting } from "@/types/garden";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import { joinTarget, normalizeGardens, sanitizeBedGrid, splitPlanting, withPlantings } from "@/lib/plantings";
import { isSquareFootprint, plantsInPlanting, squareFootprintMarks } from "@/lib/plantCounts";
import { decodeGardenFromUrl, encodeGardenToUrl, importTemplateToStore } from "@/lib/sharing";

const P = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const FT = 30.48;
const T1 = "2026-04-01T10:00:00.000Z";

const growing = (id: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId: "tomato", cells, status: "growing", plantedDate: "2026-04-10", plannedDate: "2026-04-10", updatedAt: T1, ...over,
});
const one = (id: string, cells: string[], over: Partial<Planting> = {}) =>
  growing(id, cells, { onePlant: true, count: { plants: 1, cells: cells.length, plantId: "tomato" }, ...over });
function squareBed(plantings: Planting[], over: Partial<Bed> = {}): Bed {
  return withPlantings({ id: "b", name: "Bed", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "squares", cellSizeCm: FT, ...over }, plantings);
}
const garden = (bed: Bed): Garden => ({ id: "g", name: "G", season: "2026", beds: [bed], createdAt: T1, updatedAt: T1 });

type Store = SettingsSlice & GardenSlice;
function setup() {
  const store = create<Store>()((...a) => ({ ...createSettingsSlice(...a), ...createGardenSlice(...a) }));
  const s = store.getState();
  const gid = s.addGarden("G");
  const bid = s.addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", layout: "squares", cellSizeCm: FT })!;
  const bed = () => store.getState().gardens[0].beds[0];
  const find = (id: string) => bed().plantings.find((p) => p.id === id)!;
  return { store, s, gid, bid, bed, find };
}

describe("isSquareFootprint", () => {
  it("is the flag, in a square bed, on two or more keys that form one rectangle; a count alone never is", () => {
    const bed = squareBed([]);
    expect(isSquareFootprint(bed, one("a", ["0-0", "1-0", "0-1", "1-1"]))).toBe(true);
    // A typed count of one plant over several squares: an ordinary planting.
    expect(isSquareFootprint(bed, growing("a", ["0-0", "1-0"], { count: { plants: 1, cells: 2, plantId: "tomato" } }))).toBe(false);
    expect(isSquareFootprint(bed, one("a", ["0-0"]))).toBe(false);
    expect(isSquareFootprint(bed, one("a", ["0-0", "1-1"]))).toBe(false);
    expect(isSquareFootprint(bed, one("a", ["0-0", "1-0", "1-1"]))).toBe(false);
    expect(isSquareFootprint({ layout: undefined, cellSizeCm: undefined }, one("a", ["0-0", "1-0"]))).toBe(false);
    expect(isSquareFootprint({ layout: "free", cellSizeCm: 10 }, one("a", ["0-0", "1-0"]))).toBe(false);
  });

  it("squareFootprintMarks: the perimeter of each footprint, one anchor per planting", () => {
    const bed = squareBed([one("a", ["0-0", "1-0", "0-1", "1-1"]), growing("c", ["3-3"], { plantId: "carrot" })]);
    const marks = squareFootprintMarks(bed);
    expect([...marks.keys()].sort()).toEqual(["0-0", "0-1", "1-0", "1-1"]);
    expect(marks.get("0-0")).toEqual({ anchor: true, squares: 4, top: true, left: true, right: false, bottom: false });
    expect(marks.get("1-1")).toEqual({ anchor: false, squares: 4, top: false, left: false, right: true, bottom: true });
    expect([...marks.values()].filter((m) => m.anchor)).toHaveLength(1);
    expect(squareFootprintMarks(squareBed([one("a", ["0-0", "1-0"])], { layout: undefined, cellSizeCm: undefined })).size).toBe(0);
  });

  it("a footprint holds one plant; older builds read the same from its count", () => {
    const p = one("a", ["0-0", "1-0", "0-1", "1-1"]);
    expect(plantsInPlanting(p, P.get("tomato"), squareBed([p]), 30)).toBe(1);
    const { onePlant: _o, ...older } = p;
    void _o;
    expect(plantsInPlanting(older, P.get("tomato"), squareBed([older]), 30)).toBe(1);
  });
});

describe("the store with footprints", () => {
  it("only the one-plant placement makes one; a 1 × 1 gets only the count", () => {
    const { s, gid, bid, find } = setup();
    const a = s.placePlanting(gid, bid, { plantId: "tomato", cells: ["0-0", "1-0"], onePlant: true })!;
    expect(find(a)).toMatchObject({ onePlant: true, count: { plants: 1, cells: 2 } });
    const b = s.placePlanting(gid, bid, { plantId: "tomato", cells: ["3-3"], onePlant: true })!;
    expect(find(b).onePlant).toBeUndefined();
    expect(find(b).count).toMatchObject({ plants: 1, cells: 1 });
    const c = s.addPlanting(gid, bid, { plantId: "tomato", cells: ["0-2", "1-2", "0-3", "1-3"], plannedDate: "2026-05-01", onePlant: true })!;
    expect(find(c)).toMatchObject({ onePlant: true, status: "planned", count: { plants: 1, cells: 4 } });
    // Not a rectangle, or keys outside the bed: refused whole.
    expect(s.addPlanting(gid, bid, { plantId: "tomato", cells: ["2-0", "3-1"], plannedDate: "2026-05-01", onePlant: true })).toBeNull();
    expect(s.placePlanting(gid, bid, { plantId: "tomato", cells: ["3-0", "4-0"], onePlant: true })).toBeNull();
  });

  it("a count edit on an ordinary planting never locks it", () => {
    const { s, gid, bid, find, bed } = setup();
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    s.setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "tomato" });
    const id = bed().plantings[0].id;
    s.updatePlanting(gid, bid, id, { count: 1 });
    expect(find(id).onePlant).toBeUndefined();
    expect(isSquareFootprint(bed(), find(id))).toBe(false);
    // Still per square: "This square only" splits it.
    expect(s.splitCell(gid, bid, 1, 0)).not.toBe(id);
  });

  it("Count per square and a count edit end the footprint", () => {
    const { s, gid, bid, find, bed } = setup();
    const a = s.placePlanting(gid, bid, { plantId: "tomato", cells: ["0-0", "1-0"], onePlant: true })!;
    s.updatePlanting(gid, bid, a, { onePlant: null });
    expect(find(a).onePlant).toBeUndefined();
    expect(find(a).count).toMatchObject({ plants: 1, cells: 2 });
    const b = s.placePlanting(gid, bid, { plantId: "tomato", cells: ["0-1", "1-1"], onePlant: true })!;
    s.updatePlanting(gid, bid, b, { count: 4 });
    expect(find(b).onePlant).toBeUndefined();
    expect(plantsInPlanting(find(b), P.get("tomato"), bed(), 30)).toBe(4);
    // Other field edits keep it.
    const c = s.placePlanting(gid, bid, { plantId: "tomato", cells: ["0-2", "1-2"], onePlant: true })!;
    s.updatePlanting(gid, bid, c, { notes: "Staked" });
    expect(find(c)).toMatchObject({ onePlant: true, notes: "Staked" });
  });

  it("cell actions act on the whole footprint or are refused", () => {
    const { s, gid, bid, find, bed } = setup();
    const a = s.placePlanting(gid, bid, { plantId: "tomato", cells: ["0-0", "1-0"], onePlant: true })!;
    // setCell on one of its squares, a crop change on one square, a path: refused.
    s.setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "carrot" });
    s.updateCell(gid, bid, 1, 0, { plantId: "carrot" });
    s.togglePath(gid, bid, 1, 0);
    expect(find(a)).toMatchObject({ plantId: "tomato", cells: ["0-0", "1-0"] });
    expect(bed().paths ?? []).toEqual([]);
    // Notes on one square: the whole planting.
    s.updateCell(gid, bid, 1, 0, { notes: "Pruned" });
    expect(bed().plantings).toHaveLength(1);
    expect(find(a)).toMatchObject({ notes: "Pruned", cells: ["0-0", "1-0"], onePlant: true });
    // Clearing one square clears the whole footprint.
    s.clearPlanting(gid, bid, a, "2026-04-20", ["1-0"]);
    expect(find(a)).toMatchObject({ status: "cleared", cells: ["0-0", "1-0"] });
    expect(bed().plantings.filter((p) => p.status === "growing")).toHaveLength(0);
  });

  it("removeCell removes the whole footprint", () => {
    const { s, gid, bid, bed } = setup();
    s.placePlanting(gid, bid, { plantId: "tomato", cells: ["0-0", "1-0", "0-1", "1-1"], onePlant: true });
    s.removeCell(gid, bid, 1, 1);
    expect(bed().plantings).toHaveLength(0);
  });
});

describe("plantings helpers and footprints", () => {
  it("joinTarget never grows a footprint, also when it is preferred", () => {
    const fp = one("a", ["0-0", "1-0"]);
    const count = { plants: 1, cells: 2, plantId: "tomato" };
    expect(joinTarget([fp], { plantId: "tomato", plantedDate: "2026-04-10" }, undefined, count)).toBeUndefined();
    expect(joinTarget([fp], { plantId: "tomato", plantedDate: "2026-04-10" }, "a", count)).toBeUndefined();
    const plain = growing("b", ["2-0", "3-0"], { count });
    expect(joinTarget([fp, plain], { plantId: "tomato", plantedDate: "2026-04-10" }, undefined, count)?.id).toBe("b");
  });

  it("splitPlanting drops the flag on both parts, a whole move keeps it", () => {
    const fp = one("a", ["0-0", "1-0"]);
    const { kept, split } = splitPlanting(fp, ["1-0"], "n");
    expect(kept?.onePlant).toBeUndefined();
    expect(split?.onePlant).toBeUndefined();
    expect(splitPlanting(fp, ["0-0", "1-0"], "n").split?.onePlant).toBe(true);
  });
});

describe("hostile values", () => {
  it("sanitizeBedGrid rebuilds the trellis or deletes it", () => {
    const extra = { edge: "left", updatedAt: T1, junk: "x".repeat(1000) };
    expect(sanitizeBedGrid({ trellis: extra } as never)).toEqual({ trellis: { edge: "left", updatedAt: T1 } });
    expect(sanitizeBedGrid({ trellis: { edge: null, updatedAt: T1 } } as never)).toEqual({ trellis: { edge: null, updatedAt: T1 } });
    for (const bad of [{ edge: "middle", updatedAt: T1 }, { edge: "top", updatedAt: "yesterday" }, { edge: "top" }, "top", null, 3, ["top", T1]]) {
      expect(sanitizeBedGrid({ trellis: bad } as never)).not.toHaveProperty("trellis");
    }
  });

  it("normalizeGardens keeps only a literal true onePlant and a clean trellis", () => {
    const raw = squareBed([
      one("a", ["0-0", "1-0"]),
      growing("b", ["0-1", "1-1"], { onePlant: "yes" as never }),
      growing("c", ["0-2", "1-2"], { onePlant: 1 as never }),
    ], { trellis: { edge: "bottom", updatedAt: T1, junk: 1 } as never });
    const bed = normalizeGardens([garden(raw)], []).gardens[0].beds[0];
    const of = (id: string) => bed.plantings.find((p) => p.id === id)!;
    expect(of("a").onePlant).toBe(true);
    expect(of("b")).not.toHaveProperty("onePlant");
    expect(of("c")).not.toHaveProperty("onePlant");
    expect(bed.trellis).toEqual({ edge: "bottom", updatedAt: T1 });
  });

  function importTemplate(template: unknown) {
    const store = create<Store>()((...a) => ({ ...createSettingsSlice(...a), ...createGardenSlice(...a) }));
    importTemplateToStore(template as never, (n) => store.getState().addGarden(n), (g, b) => { store.getState().addBed(g, b as never); },
      (g, b, c) => store.getState().setCell(g, b, c), store.getState, (g, b, p) => store.getState().setBedPlantings(g, b, p));
    return store.getState().gardens[0].beds;
  }

  it("a link keeps a footprint as one plant; hostile groups, flags and edges are dropped", () => {
    const source = squareBed([one("a", ["0-0", "1-0", "0-1", "1-1"]), growing("c", ["3-3"], { plantId: "carrot", count: { plants: 9, cells: 1, plantId: "carrot" } })],
      { trellis: { edge: "right", updatedAt: T1 } });
    const t = decodeGardenFromUrl(encodeGardenToUrl(garden(source)))!;
    expect(t.beds[0].te).toBe("right");
    expect(t.beds[0].cells).toContainEqual([0, 0, "tomato", 0.25, 0, 1]);
    expect(t.beds[0].cells).toContainEqual([3, 3, "carrot", 9, 1]);
    const [round] = importTemplate(t);
    expect(round.trellis?.edge).toBe("right");
    const fp = round.plantings.find((p) => p.plantId === "tomato")!;
    expect(fp).toMatchObject({ onePlant: true, cells: ["0-0", "1-0", "0-1", "1-1"] });
    expect(plantsInPlanting(fp, P.get("tomato"), round, 30)).toBe(1);

    const [x, y] = importTemplate({
      v: 1, name: "H",
      beds: [{
        name: "X", w: 4, h: 4, env: "outdoor_bed", cs: FT, l: "squares", te: "diagonal",
        cells: [
          // A flag without a group, and rows that do not form a rectangle: ordinary counts.
          [0, 0, "tomato", 0.5, undefined, 1], [1, 0, "tomato", 0.5, undefined, 1],
          [0, 2, "tomato", 0.5, 3, 1], [1, 3, "tomato", 0.5, 3, 1],
          // Hostile groups: dropped (rows group by crop and density as in older links).
          [3, 0, "carrot", 4, -1], [3, 1, "carrot", 4, 1.5], [3, 2, "carrot", 4, 1e9], [2, 3, "carrot", 4, "0"],
          // A group without a density is no group.
          [2, 0, "lettuce", undefined, 7],
        ],
      }, {
        name: "Y", w: 2, h: 2, env: "outdoor_bed", te: "top", cells: [[0, 0, "tomato", 0.5, 0, 1], [1, 0, "tomato", 0.5, 0, 1]],
      }],
    });
    expect(x.trellis).toBeUndefined();
    expect(x.plantings.some((p) => p.onePlant)).toBe(false);
    const carrots = x.plantings.filter((p) => p.plantId === "carrot");
    expect(carrots).toHaveLength(1);
    expect(carrots[0].cells).toHaveLength(4);
    expect(x.plantings.find((p) => p.plantId === "lettuce")?.count).toBeUndefined();
    // A classic bed: neither the trellis nor the flag.
    expect(y.layout).toBeUndefined();
    expect(y.trellis).toBeUndefined();
    expect(y.plantings.some((p) => p.onePlant)).toBe(false);
  });
});
