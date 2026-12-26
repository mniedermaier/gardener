import { beforeEach, describe, expect, it } from "vitest";
import plantsData from "@/data/plants.json";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { useStore } from "@/store";
import { joinTarget, mergeGarden, normalizeGardens, withPlantings } from "@/lib/plantings";
import { apportion, defaultPlants, intercropPlants, plantingAreaM2, plantsByCrop, plantsInPlanting, rowShape } from "@/lib/plantCounts";
import { freeIntercrops, freePlantingPlants, rectKeys } from "@/lib/freeBeds";
import { decodeGardenFromUrl, encodeGardenToUrl, importTemplateToStore, intercropsFromRects, plantingsFromRects } from "@/lib/sharing";

/** Rows in free beds (docs/design/plant-counts-and-free-beds.md §3.4): `Planting.rowDirection`. */

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const garlic = plantMap.get("garlic")!; // 15 × 30 cm
const T = "2026-04-01T10:00:00.000Z";
const T2 = "2026-04-02T10:00:00.000Z";
const rect = (x: number, y: number, w: number, h: number) => rectKeys({ x, y, w, h });
const row = (cells: string[], over: Partial<Planting> = {}): Planting => ({
  id: "a", plantId: "garlic", cells, status: "growing", plantedDate: "2026-04-01", plannedDate: "2026-04-01", updatedAt: T, rowDirection: "x", ...over,
});
const freeBed = (plantings: Planting[], over: Partial<Bed> = {}): Bed =>
  withPlantings({ id: "b1", name: "b1", x: 0, y: 0, width: 30, height: 30, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "free", cellSizeCm: 10, ...over }, plantings);
const garden = (bed: Bed): Garden => ({ id: "g1", name: "G", season: "2026", beds: [bed], createdAt: T, updatedAt: T });
const plants = (p: Planting, bed = freeBed([p])) => plantsInPlanting(p, garlic, bed, 30);
const seed = (bed: Bed) => useStore.setState({ gardens: [garden(bed)], activeGardenId: "g1", gridCellSizeCm: 30, customPlants: [] });
const stored = () => useStore.getState().gardens[0].beds[0].plantings[0];

describe("counting a row", () => {
  it("counts the length, whatever the width; without a direction the area rule stays", () => {
    expect(plants(row(rect(0, 0, 12, 2)))).toBe(8);
    expect(plants(row(rect(0, 0, 12, 5)))).toBe(8);
    expect(plants(row(rect(0, 0, 2, 12), { rowDirection: "y" }))).toBe(8);
    expect(plants(row(rect(0, 0, 12, 2), { rowDirection: undefined }))).toBe(5);
    expect(plantsInPlanting(row(rect(0, 0, 12, 2)), { ...garlic, spacingCm: 10 }, freeBed([]), 30)).toBe(12);
    // 30 cm at 10 cm: exact floors stay exact.
    expect(defaultPlants(row(rect(0, 0, 3, 1)), { spacingCm: 10, rowSpacingCm: 10 }, 10)).toBe(3);
  });

  it("is at least one plant, also across a short side or without a spacing", () => {
    expect(plants(row(rect(0, 0, 1, 6)))).toBe(1);
    expect(defaultPlants(row(rect(0, 0, 12, 2)), undefined, 10)).toBe(1);
  });

  it("falls back to the area rule for another shape and outside free beds", () => {
    const l = [...rect(0, 0, 12, 2), "0-2"];
    expect(rowShape(row(l))).toBeNull();
    // Duplicate keys do not fake a rectangle: 2 × 2 by its corners, but 1-0 is missing.
    expect(rowShape(row(["0-0", "1-1", "1-1", "0-1"]))).toBeNull();
    expect(plants(row(l))).toBe(Math.round(2500 / 450));
    expect(plants(row(rect(0, 0, 3, 2)), freeBed([], { layout: undefined, cellSizeCm: undefined }))).toBe(6);
  });

  it("part of the keys counts its share, and the area stays inside the footprint", () => {
    const p = row(rect(0, 0, 12, 2));
    const bed = freeBed([p]);
    expect(plantsByCrop(bed, bed.cells, plantMap, 30).get("garlic")).toBe(8);
    expect(plantsByCrop(bed, bed.cells.filter((c) => c.cellX < 6), plantMap, 30).get("garlic")).toBe(4);
    expect(plantingAreaM2(p, garlic, bed, 30)).toBeCloseTo(0.24);
  });
});

describe("editing a row", () => {
  beforeEach(() => seed(freeBed([row(rect(0, 0, 12, 2))])));
  const s = () => useStore.getState();
  const move = (keys: string[], turned?: boolean) => s().setPlantingKeys("g1", "b1", "a", keys, turned ? { turned } : undefined);

  it("a turn takes the direction along; the number stays, also a number of one's own", () => {
    expect(move(rect(5, 0, 2, 12), true)).toBe("ok");
    expect(stored().rowDirection).toBe("y");
    expect(plants(stored())).toBe(8);
    s().updatePlanting("g1", "b1", "a", { count: 12 });
    move(rect(0, 5, 12, 2), true);
    expect(stored().rowDirection).toBe("x");
    expect(plants(stored())).toBe(12);
  });

  it("a number of one's own follows the length, not the width, without drift", () => {
    s().updatePlanting("g1", "b1", "a", { count: 12 });
    for (const w of [3, 5, 7, 1, 2]) {
      move(rect(0, 0, 12, w));
      expect(plants(stored())).toBe(12);
    }
    // The same density as at first, as a reduced fraction.
    expect(stored().count).toEqual({ plants: 1, cells: 2, plantId: "garlic" });
    move(rect(0, 0, 24, 3));
    expect(plants(stored())).toBe(24);
  });

  it("without a direction a wider planting keeps its density, as before", () => {
    s().updatePlanting("g1", "b1", "a", { rowDirection: undefined });
    s().updatePlanting("g1", "b1", "a", { count: 12 });
    move(rect(0, 0, 12, 3));
    expect(plants(stored())).toBe(18);
  });

  it("the direction is set and cleared; a bad value clears it; a number of one's own stays", () => {
    s().updatePlanting("g1", "b1", "a", { count: 20 });
    s().updatePlanting("g1", "b1", "a", { rowDirection: "y" });
    expect(stored()).toMatchObject({ rowDirection: "y", count: { plants: 20 } });
    s().updatePlanting("g1", "b1", "a", { rowDirection: "z" as never });
    expect("rowDirection" in stored()).toBe(false);
  });

  it("splitting another shape keeps its plants: the parts are no rows, each carries its share", () => {
    const l = row([...rect(0, 0, 12, 2), ...rect(0, 2, 3, 2)]);
    expect(plants(l)).toBe(7); // the area rule: an L is no row
    seed(freeBed([l]));
    s().splitPlantingIntoRects("g1", "b1", "a");
    const bed = s().gardens[0].beds[0];
    expect(bed.plantings.map((p) => "rowDirection" in p)).toEqual([false, false]);
    expect(bed.plantings.reduce((n, p) => n + plants(p, bed), 0)).toBe(7);
  });

  it("splitting a counted row of another shape keeps the number of one's own", () => {
    seed(freeBed([row([...rect(0, 0, 12, 2), ...rect(0, 2, 3, 2)], { count: { plants: 13, cells: 30, plantId: "garlic" } })]));
    s().splitPlantingIntoRects("g1", "b1", "a");
    const bed = s().gardens[0].beds[0];
    expect(bed.plantings.reduce((n, p) => n + plants(p, bed), 0)).toBe(13);
  });

  it("a new cell does not join a row; an undone cell rejoins its own", () => {
    const p = row(rect(0, 0, 12, 2));
    expect(joinTarget([p], p)).toBeUndefined();
    expect(joinTarget([p], p, "a")).toBe(p);
  });
});

describe("files, sync and links", () => {
  it("drops an invalid direction, keeps a valid one", () => {
    const clean = (dir: unknown) => normalizeGardens([garden(freeBed([row(rect(0, 0, 12, 2), { rowDirection: dir as never })]))], []).gardens[0].beds[0].plantings[0];
    expect(clean("y").rowDirection).toBe("y");
    for (const bad of ["z", 1, null, {}]) expect("rowDirection" in clean(bad)).toBe(false);
  });

  it("the newer copy wins with its keys and its direction, whichever side it is on", () => {
    const old = garden(freeBed([row(rect(0, 0, 12, 2))]));
    const turned = garden(freeBed([row(rect(0, 0, 2, 12), { rowDirection: "y", updatedAt: T2 })]));
    for (const [a, b] of [[old, turned], [turned, old]]) {
      const p = mergeGarden(a, b).beds[0].plantings[0];
      expect([p.rowDirection, p.cells.length, plants(p)]).toEqual(["y", 24, 8]);
    }
  });

  it("a grid changed on the other side brings its keys and its direction together", () => {
    const coarse = garden(freeBed([row(rect(0, 0, 1, 6), { rowDirection: "y" })], { cellSizeCm: 20, width: 15, height: 15, gridUpdatedAt: T2 }));
    // Edited later under the old grid: it wins the planting, the other side wins the grid.
    const fine = garden(freeBed([row(rect(0, 0, 12, 2), { updatedAt: T2, notes: "later" })]));
    for (const [a, b] of [[coarse, fine], [fine, coarse]]) {
      const bed = mergeGarden(a, b).beds[0];
      expect([bed.cellSizeCm, bed.plantings[0].rowDirection, bed.plantings[0].cells.length, plants(bed.plantings[0], bed)]).toEqual([20, "y", 6, 8]);
    }
  });

  it("an intercrop is a row like a main crop: counted, turned, kept in a link and counted in part", () => {
    seed({ ...freeBed([]), intercrops: [row(rect(0, 0, 12, 2))] });
    const s = () => useStore.getState();
    expect(s().setPlantingKeys("g1", "b1", "a", rect(5, 0, 2, 12), { turned: true })).toBe("ok");
    const bed = s().gardens[0].beds[0];
    expect(bed.intercrops![0].rowDirection).toBe("y");
    const [g] = freeIntercrops(bed);
    expect(freePlantingPlants(g, bed, plantMap, 30)).toBe(8);
    expect(freePlantingPlants({ ...g, keys: g.keys.slice(0, 12) }, bed, plantMap, 30)).toBe(4);
    const template = decodeGardenFromUrl(encodeGardenToUrl(garden(bed)))!;
    expect(template.beds[0].ir).toEqual([[5, 0, 2, 12, "garlic", 0, "y"]]);
    expect(intercropsFromRects(template.beds[0].ir, bed, undefined, T)[0].rowDirection).toBe("y");
  });

  it("a row of another shape goes into a link as counted rectangles with its plants", () => {
    const bed = freeBed([row([...rect(0, 0, 12, 2), ...rect(0, 2, 3, 2)])]);
    expect(plants(bed.plantings![0], bed)).toBe(7);
    const template = decodeGardenFromUrl(encodeGardenToUrl(garden(bed)))!;
    expect(template.beds[0].r!.every((r) => r.length === 6)).toBe(true);
    const imported = freeBed(plantingsFromRects(template.beds[0].r, bed, undefined, T));
    expect(imported.plantings!.reduce((n, p) => n + plants(p, imported), 0)).toBe(7);
    // The same for an intercrop.
    const ic = { ...freeBed([]), intercrops: [row([...rect(0, 0, 12, 2), ...rect(0, 2, 3, 2)])] };
    const back = intercropsFromRects(decodeGardenFromUrl(encodeGardenToUrl(garden(ic)))!.beds[0].ir, ic, undefined, T);
    expect(back.map((p) => "rowDirection" in p)).toEqual([false, false]);
    expect(back.reduce((n, p) => n + plants(p, freeBed([])), 0)).toBe(7);
  });

  it("an intercrop row of another shape over a path counts its usable keys, before and after a link", () => {
    const l = row([...rect(0, 0, 12, 2), ...rect(0, 2, 3, 2)]);
    const ic = { ...freeBed([]), intercrops: [l], paths: rect(0, 0, 4, 2) };
    expect(intercropPlants(l, garlic, ic, 30)).toBe(5); // 22 usable keys
    const back = intercropsFromRects(decodeGardenFromUrl(encodeGardenToUrl(garden(ic)))!.beds[0].ir, ic, undefined, T);
    expect(back.reduce((n, p) => n + plants(p, freeBed([])), 0)).toBe(5);
  });

  it("splitting an intercrop row over a path keeps its plants on the usable keys", () => {
    const l = row([...rect(0, 0, 12, 2), ...rect(0, 2, 3, 2)]);
    seed({ ...freeBed([]), intercrops: [l], paths: rect(0, 0, 4, 2) });
    const s = () => useStore.getState();
    expect(s().splitPlantingIntoRects("g1", "b1", "a")).toHaveLength(2);
    const bed = s().gardens[0].beds[0];
    expect(bed.intercrops!.map((p) => "rowDirection" in p)).toEqual([false, false]);
    expect(bed.intercrops!.reduce((n, p) => n + intercropPlants(p, garlic, bed, 30), 0)).toBe(5);
  });

  it("apportion shares a total out exactly, at least one each; a part of no keys gets none", () => {
    expect(apportion(7, [24, 6])).toEqual([6, 1]);
    expect(apportion(10, [1, 1, 1])).toEqual([3, 4, 3]);
    expect(apportion(1, [5, 5])).toEqual([1, 1]);
    expect(apportion(5, [0, 16, 6])).toEqual([0, 4, 1]);
  });

  it("a link carries the direction with and without a number; bad directions are dropped", () => {
    const bed = freeBed([row(rect(0, 0, 12, 2)), row(rect(0, 5, 2, 12), { id: "b", rowDirection: "y", count: { plants: 20, cells: 24, plantId: "garlic" } })]);
    const template = decodeGardenFromUrl(encodeGardenToUrl(garden(bed)))!;
    expect(template.beds[0].r).toEqual([[0, 0, 12, 2, "garlic", 0, "x"], [0, 5, 2, 12, "garlic", 20, "y"]]);
    useStore.setState({ gardens: [], activeGardenId: null, gridCellSizeCm: 30, customPlants: [] });
    const s = () => useStore.getState();
    importTemplateToStore(template, s().addGarden, (g, b) => { s().addBed(g, b as never); }, s().setCell, s, s().setBedPlantings);
    expect(s().gardens[0].beds[0].plantings.map((p) => [p.rowDirection, p.count?.plants])).toEqual([["x", undefined], ["y", 20]]);
    const bad = plantingsFromRects([[0, 0, 2, 2, "garlic", 0, "z"], [4, 0, 2, 2, "garlic", 3, {}]], { width: 30, height: 30 }, undefined, T);
    expect(bad.map((p) => "rowDirection" in p)).toEqual([false, false]);
  });
});
