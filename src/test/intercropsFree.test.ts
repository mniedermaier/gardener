import { describe, it, expect, vi } from "vitest";
import { create } from "zustand";
import plantsData from "@/data/plants.json";
import type { Bed, Garden, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import { createSiteSlice, type SiteSlice } from "@/store/siteSlice";
import { LIMITS, withPlantings } from "@/lib/plantings";
import { bedIntercrops, withIntercrops } from "@/lib/layers";
import { freeBedBytes, GRID_LIMITS } from "@/lib/plantCounts";
import { FREE_PLANTING_KEYS, freeIntercrops, freeNeighbours, freePlantings, intercropIconBoxes, intercropIconLayout, rectKeys } from "@/lib/freeBeds";
import { intercropMarks, marksOver, type IntercropMark } from "@/lib/intercropMarks";
import { decodeGardenFromUrl, encodeGardenToUrl, importTemplateToStore, intercropsFromRects } from "@/lib/sharing";

/**
 * Intercrops in free beds, the model side (docs/design/intercropping.md §8.2,
 * §10, §12, §13): freeIntercrops (what the canvas and the picture draw), the
 * neighbour analysis with intercrops as sources (§7), the editor's store
 * actions in the intercrop layer (setPlantingKeys keeps bounds, paths, the key
 * cap and the three-per-key cap but not the overlap refusal; split within the
 * layer), "Intercrops here" over a whole planting, and the `ir` rectangles of
 * sharing links (untrusted, capped, within the bed, at most three per key).
 */

type Store = SettingsSlice & GardenSlice & SiteSlice;
const createStore = () => create<Store>()((...a) => ({ ...createSettingsSlice(...a), ...createGardenSlice(...a), ...createSiteSlice(...a) }));

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const T = "2026-05-01T10:00:00.000Z";
const rect = (x: number, y: number, w: number, h: number) => rectKeys({ x, y, w, h });
const p = (id: string, plantId: string, cells: string[], over: Partial<Planting> = {}): Planting => ({
  id, plantId, cells, status: "growing", plantedDate: "2026-05-01", plannedDate: "2026-05-01", updatedAt: T, ...over,
});
/** 3 × 1.2 m at 10 cm. */
const freeBed = (main: Planting[], intercrops: Planting[] = [], over: Partial<Bed> = {}): Bed =>
  withIntercrops(withPlantings({ id: "b1", name: "Free", x: 0, y: 0, width: 30, height: 12, environmentType: "outdoor_bed", cells: [], plantings: [], layout: "free", cellSizeCm: 10, ...over }, main), intercrops);
const garden = (...beds: Bed[]): Garden => ({ id: "g1", name: "G", season: "2026", beds, createdAt: T, updatedAt: T });

function storeWith(bed: Bed) {
  const store = createStore();
  store.setState({ gardens: [garden(bed)], activeGardenId: "g1", gridCellSizeCm: 30 });
  const stored = () => store.getState().gardens[0].beds[0];
  return { store, stored, ic: (id: string) => bedIntercrops(stored()).find((x) => x.id === id) };
}

describe("freeIntercrops (§8.2)", () => {
  it("one group per growing intercrop: usable keys merged into rectangles, its crop and variety, flagged intercrop", () => {
    const bed = freeBed([p("corn", "corn", rect(0, 0, 8, 6))], [
      p("bean", "bean", rect(0, 0, 8, 6), { variety: "Cobra" }),
      p("plan", "pumpkin", rect(10, 0, 4, 4), { status: "planned", plantedDate: undefined, plannedDate: "2026-07-01" }),
      p("old", "pea", rect(0, 0, 2, 2), { status: "cleared", clearedDate: "2026-04-30" }),
    ]);
    const groups = freeIntercrops(bed);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ plantingId: "bean", plantId: "bean", variety: "Cobra", layer: "intercrop", rects: [{ x: 0, y: 0, w: 8, h: 6 }], anchor: { x: 0, y: 0 } });
    // A group id of its own: never the key of a main planting's group.
    expect(groups[0].id).not.toBe("bean");
    // Memoised per bed; the main layer's groups carry no layer flag.
    expect(freeIntercrops(bed)).toBe(groups);
    expect(freePlantings(bed.cells).every((g) => g.layer === undefined)).toBe(true);
  });

  it("keys on a path or outside the bed are not drawn; a shown list draws exactly those plantings", () => {
    const bed = { ...freeBed([], [p("bean", "bean", rect(0, 0, 4, 2))]), paths: rect(0, 0, 4, 1) };
    // An older build's raw keys outside the bed (not fitted yet).
    const raw = { ...bed, intercrops: [p("bean", "bean", [...rect(0, 0, 4, 2), "40-0", "0-40"])] };
    expect(freeIntercrops(raw)[0].keys).toEqual(rect(0, 1, 4, 1));
    const plan = p("plan", "pumpkin", rect(10, 0, 2, 2), { status: "planned", plantedDate: undefined, plannedDate: "2026-07-01" });
    const shown = [plan];
    expect(freeIntercrops({ ...bed, intercrops: [plan] }, shown).map((g) => g.plantingId)).toEqual(["plan"]);
  });

  it("a bed without intercrops has none (one cached empty list)", () => {
    const bed = freeBed([p("corn", "corn", rect(0, 0, 8, 6))]);
    expect(freeIntercrops(bed)).toEqual([]);
    expect(bed).not.toHaveProperty("intercrops");
  });
});

describe("neighbour analysis with intercrops (§7)", () => {
  it("an intercrop is a source: an antagonist next to it is a conflict, keyed by the planting ids", () => {
    // Bean as an intercrop on the corn; garlic (an antagonist of beans) 10 cm to the right.
    const bed = freeBed([p("corn", "corn", rect(0, 0, 4, 4)), p("ga", "garlic", rect(5, 0, 2, 3))], [p("bean", "bean", rect(0, 0, 4, 4))]);
    const without = freeNeighbours(bed.cells, plantMap, 10);
    expect(without.conflicts).toEqual([]);
    const withIc = freeNeighbours(bed.cells, plantMap, 10, freeIntercrops(bed));
    expect(withIc.conflicts.map((c) => [c.a.id, c.b.id].sort())).toEqual([["bean", "ga"]]);
  });

  it("pairs that share keys are skipped (the issues speak for those); a bed without intercrops is unchanged", () => {
    // Bean on garlic (antagonists on the same ground) and on corn (companions on the same ground).
    const bed = freeBed([p("corn", "corn", rect(0, 0, 4, 4)), p("ga", "garlic", rect(4, 0, 2, 3))], [p("bean", "bean", rect(0, 0, 6, 4))]);
    const result = freeNeighbours(bed.cells, plantMap, 10, freeIntercrops(bed));
    expect(result.conflicts.filter((c) => c.a.id === "bean" || c.b.id === "bean")).toEqual([]);
    expect(result.companionPairs).toBe(freeNeighbours(bed.cells, plantMap, 10).companionPairs);
  });
});

describe("setPlantingKeys on an intercrop (§8.2)", () => {
  it("moves over main plantings; the main layer, its projection and its signature stay as they are", () => {
    const { store, stored, ic } = storeWith(freeBed([p("corn", "corn", rect(0, 0, 8, 6)), p("ca", "carrot", rect(10, 0, 2, 6))], [p("bean", "bean", rect(0, 0, 8, 6))]));
    const before = stored();
    expect(store.getState().setPlantingKeys("g1", "b1", "bean", rect(4, 0, 8, 6))).toBe("ok");
    expect(ic("bean")!.cells).toEqual(rect(4, 0, 8, 6));
    expect(stored().plantings).toBe(before.plantings);
    expect(stored().cells).toBe(before.cells);
    expect(stored().cellsSig).toBe(before.cellsSig);
  });

  it("keeps bounds, paths and the key cap; unchanged keys say so", () => {
    const { store, stored } = storeWith(freeBed([], [p("bean", "bean", rect(0, 0, 2, 2))], { paths: rect(20, 0, 1, 12), width: 40, height: 40 }));
    const before = stored();
    const set = (keys: string[]) => store.getState().setPlantingKeys("g1", "b1", "bean", keys);
    expect(set(rect(39, 0, 2, 2))).toBe("invalid");
    expect(set(rect(19, 0, 2, 2))).toBe("invalid");
    expect(set(rect(0, 0, 33, 32))).toBe("invalid");
    expect(33 * 32).toBeGreaterThan(FREE_PLANTING_KEYS);
    expect(set(rect(0, 0, 2, 2))).toBe("unchanged");
    expect(stored()).toBe(before);
  });

  it("a fourth growing intercrop on a key is refused (intercropFull); plans are not capped", () => {
    const three = [p("i1", "bean", rect(5, 0, 2, 2)), p("i2", "pumpkin", rect(5, 0, 2, 2)), p("i3", "squash", rect(5, 0, 2, 2))];
    const plan = p("pl", "pea", rect(0, 0, 2, 2), { status: "planned", plantedDate: undefined, plannedDate: "2026-07-01" });
    const { store, stored, ic } = storeWith(freeBed([], [...three, p("m", "lettuce", rect(0, 0, 2, 2)), plan]));
    const before = stored();
    expect(store.getState().setPlantingKeys("g1", "b1", "m", rect(4, 0, 2, 2))).toBe("intercropFull");
    expect(stored()).toBe(before);
    // Next to the full keys it goes; a plan may lie on them.
    expect(store.getState().setPlantingKeys("g1", "b1", "m", rect(3, 0, 2, 2))).toBe("ok");
    expect(store.getState().setPlantingKeys("g1", "b1", "pl", rect(5, 0, 2, 2))).toBe("ok");
    expect(ic("pl")!.cells).toEqual(rect(5, 0, 2, 2));
    // Moving one of the three within its own keys is no fourth.
    expect(store.getState().setPlantingKeys("g1", "b1", "i1", rect(5, 0, 2, 3))).toBe("ok");
  });

  it("main plantings ignore intercrops: a main crop moves under an intercrop, never onto another main crop", () => {
    const { store, stored } = storeWith(freeBed([p("corn", "corn", rect(0, 0, 4, 4)), p("ca", "carrot", rect(10, 0, 2, 4))], [p("bean", "bean", rect(5, 0, 4, 4))]));
    expect(store.getState().setPlantingKeys("g1", "b1", "corn", rect(5, 0, 4, 4))).toBe("ok");
    expect(store.getState().setPlantingKeys("g1", "b1", "corn", rect(9, 0, 4, 4))).toBe("invalid");
    expect(stored().plantings.find((x) => x.id === "corn")!.cells).toEqual(rect(5, 0, 4, 4));
    expect(bedIntercrops(stored()).find((x) => x.id === "bean")!.cells).toEqual(rect(5, 0, 4, 4));
  });

  it("the bed's byte budget still applies to the intercrop layer", () => {
    // Growing intercrops just under the bed's budget: a move that adds about 2 KB of keys is refused, a neutral one is not.
    const filler = (n: number) => Array.from({ length: n }, (_, i) => p(`n${i}`, "bean", ["29-11"], { notes: "x".repeat(LIMITS.notes) }));
    let n = 1;
    const bedOf = (k: number) => freeBed([], [...filler(k), p("big", "pea", ["0-0"])]);
    while (freeBedBytes(bedOf(n + 1)) < GRID_LIMITS.freeBedBytes - 1200) n++;
    const { store, stored } = storeWith(bedOf(n));
    const before = stored();
    expect(store.getState().setPlantingKeys("g1", "b1", "big", rect(0, 0, 29, 11))).toBe("budget");
    expect(stored()).toBe(before);
    expect(store.getState().setPlantingKeys("g1", "b1", "big", ["1-0"])).toBe("ok");
  });
});

describe("splitPlantingIntoRects within the layer (§8.2)", () => {
  it("an intercrop of another shape splits into intercrops; the main layer is untouched", () => {
    const shape = [...rect(0, 0, 4, 2), ...rect(0, 2, 1, 2)];
    const { store, stored } = storeWith(freeBed([p("corn", "corn", rect(0, 0, 4, 4))], [p("bean", "bean", shape, { count: { plants: 20, cells: 10, plantId: "bean" } })]));
    const before = stored();
    const ids = store.getState().splitPlantingIntoRects("g1", "b1", "bean");
    expect(ids).toHaveLength(2);
    expect(ids![0]).toBe("bean");
    const layer = bedIntercrops(stored());
    expect(layer.map((x) => x.cells)).toEqual([rect(0, 0, 4, 2), rect(0, 2, 1, 2)]);
    // The density stays (2 plants per key).
    expect(layer.every((x) => x.count?.plants === 20 && x.count.cells === 10)).toBe(true);
    expect(stored().plantings).toBe(before.plantings);
    // A rectangle is not split.
    expect(store.getState().splitPlantingIntoRects("g1", "b1", "bean")).toBeNull();
  });
});

describe("marksOver: Intercrops here for a whole planting (§8.2)", () => {
  it("each intercrop once, growing before plans, by start day", () => {
    const a = p("a", "bean", ["0-0"], { plantedDate: "2026-05-03" });
    const b = p("b", "pumpkin", ["1-0"], { plantedDate: "2026-05-01" });
    const c = p("c", "pea", ["1-0"], { status: "planned", plantedDate: undefined, plannedDate: "2026-04-01" });
    const marks = new Map<string, IntercropMark[]>([["0-0", [{ planting: a, status: "growing" }]], ["1-0", [{ planting: c, status: "planned" }, { planting: b, status: "growing" }, { planting: a, status: "growing" }]]]);
    expect(marksOver(marks, ["0-0", "1-0", "5-5"]).map((m) => m.planting.id)).toEqual(["b", "a", "c"]);
    expect(marksOver(new Map(), ["0-0"])).toEqual([]);
  });
});

type Template = NonNullable<ReturnType<typeof decodeGardenFromUrl>>;
function importInto(template: Template | Record<string, unknown>, withSetter = true) {
  const store = createStore();
  const setBedPlantings = vi.fn((g: string, b: string, pl: Planting[], ic?: Planting[]) => store.getState().setBedPlantings(g, b, pl, ic));
  const gid = importTemplateToStore(template as Template, (n) => store.getState().addGarden(n), (g, b) => { store.getState().addBed(g, b as never); },
    (g, b, c) => store.getState().setCell(g, b, c), store.getState, withSetter ? setBedPlantings : undefined);
  return { beds: store.getState().gardens.find((g) => g.id === gid)!.beds, setBedPlantings };
}
const linkBed = (ir: unknown, over: Record<string, unknown> = {}) => ({ v: 1, name: "L", beds: [{ name: "B", w: 30, h: 12, env: "outdoor_bed", cs: 10, l: "free", r: [[0, 0, 8, 6, "corn"]], ir, ...over }] });

describe("intercrops on the same ground (#125: three sisters)", () => {
  const corn = p("corn", "corn", rect(0, 0, 12, 30));
  // Ids sort against the order they were added in, which is the order that must win.
  const squash = p("z-squash", "pumpkin", rect(0, 0, 12, 30));
  const bean = p("a-bean", "bean", rect(0, 0, 12, 30));
  const pea = p("m-pea", "pea", rect(2, 2, 4, 4));
  const bed = freeBed([corn], [squash, bean, pea]);
  const ctx = { lastFrostDate: "2026-05-15", today: new Date(2026, 4, 10), plantMap, locationLat: null, gardenCreatedAt: T };

  // 8 px per 10 cm key: the corn-sized ones get 18 px icons.
  const layout = (b: Bed, shown?: Planting[]) => intercropIconLayout(intercropIconBoxes(freeIntercrops(b, shown), 8, 18), 3, 10, 44);
  type Box = { x: number; y: number; r: number; b: number };
  /** Icon boxes from the corner slot's top left (x leftwards negative). */
  const iconBox = (s: { dx: number; dy: number; icon: number }): Box => ({ x: s.dx - s.icon, y: s.dy, r: s.dx, b: s.dy + s.icon });
  const overlap = (a: Box, b: Box) => a.x < b.r && b.x < a.r && a.y < b.b && b.y < a.b;

  it("icons on the same corner go side by side in the layer's order; one elsewhere keeps its corner", () => {
    const l = layout(bed);
    expect(l.get("ic:z-squash")).toMatchObject({ dx: 0, dy: 0, icon: 18, shared: true });
    expect(l.get("ic:a-bean")).toMatchObject({ dx: -21, dy: 0, icon: 18, shared: true });
    expect(l.get("ic:m-pea")).toMatchObject({ dx: 0, dy: 0, shared: false });
    // A month view hands its intercrops in any order: still the layer's.
    const shuffled = layout(bed, [pea, bean, squash]);
    expect(shuffled.get("ic:z-squash")!.dx).toBe(0);
    expect(shuffled.get("ic:a-bean")!.dx).toBe(-21);
  });

  it("hit areas end halfway between neighbours and reach 22 px outwards, so none covers another icon", () => {
    const l = layout(bed);
    expect(l.get("ic:z-squash")!.hit).toEqual({ left: 10.5, right: 22, top: 22, bottom: 22 });
    expect(l.get("ic:a-bean")!.hit).toEqual({ left: 22, right: 10.5, top: 22, bottom: 22 });
    expect(l.get("ic:m-pea")!.hit).toEqual({ left: 22, right: 22, top: 22, bottom: 22 });
  });

  it("different sizes on one corner share the smallest, and never overlap", () => {
    // Squash over the corn, bean on a 8 × 2 strip at the same top right: 12 px icon.
    const b = freeBed([corn], [squash, p("a-bean", "bean", rect(4, 0, 8, 2))]);
    const l = layout(b);
    expect(l.get("ic:z-squash")!.icon).toBe(12);
    expect(l.get("ic:a-bean")!.icon).toBe(12);
    expect(overlap(iconBox(l.get("ic:z-squash")!), iconBox(l.get("ic:a-bean")!))).toBe(false);
  });

  it("they stay inside the smallest rectangle: wrap, shrink, and drop the icon only when nothing fits", () => {
    const three = (w: number, h: number) => intercropIconLayout(
      ["a", "b", "c"].map((id) => ({ id, corner: "c", w, h, icon: Math.min(18, Math.min(w, h) - 4) })), 3, 10, 44);
    const inside = (s: { dx: number; dy: number; icon: number }, w: number, h: number) =>
      s.icon === 0 || (-s.dx + s.icon + 4 <= w && s.dy + s.icon + 4 <= h);
    // 45 × 100: two per line, the third below the first.
    const wrap = three(45, 100);
    expect(wrap.get("c")).toMatchObject({ dx: 0, dy: 21, icon: 18 });
    expect(wrap.get("a")!.hit!.bottom).toBe(10.5);
    expect(wrap.get("b")!.hit!.bottom).toBe(22);
    // 30 × 30: one 18 px icon would fit, three at 11 px (two per line, two lines).
    const shrunk = three(30, 30);
    expect([...shrunk.values()].map((s) => s.icon)).toEqual([11, 11, 11]);
    for (const s of shrunk.values()) expect(inside(s, 30, 30)).toBe(true);
    // 20 × 20: room for one icon, at its own 16 px; the others are not drawn and take no press.
    const tight = three(20, 20);
    expect(tight.get("a")).toMatchObject({ icon: 16, shared: false });
    expect(tight.get("b")).toMatchObject({ icon: 0, hit: null });
    expect(tight.get("c")).toMatchObject({ icon: 0, hit: null });
    // A planting too small for any icon keeps its hit area on the corner, as before.
    expect(intercropIconLayout([{ id: "s", corner: "c", w: 8, h: 8, icon: 4 }], 3, 10, 44).get("s")).toMatchObject({ icon: 0, hit: { left: 22 } });
    // ... unless drawn icons share that corner: then it takes no press there (it would cover them).
    const mixed = intercropIconLayout([{ id: "big", corner: "c", w: 80, h: 80, icon: 18 }, { id: "s", corner: "c", w: 8, h: 8, icon: 4 }], 3, 10, 44);
    expect(mixed.get("s")).toMatchObject({ icon: 0, hit: null });
    expect(mixed.get("big")).toMatchObject({ icon: 18, hit: { left: 22 } });
    // Fractional sizes never shrink below the minimum.
    const frac = intercropIconLayout(["a", "b", "c"].map((id) => ({ id, corner: "c", w: 14.5, h: 26, icon: 10.5 })), 3, 10, 44);
    for (const s of frac.values()) expect(s.icon === 0 || s.icon >= 10).toBe(true);
  });

  it("Intercrops here lists same-day intercrops in the order they were added, not by id", () => {
    const marks = intercropMarks(bed, null, ctx);
    expect(marks.get("0-0")!.map((m) => m.planting.id)).toEqual(["z-squash", "a-bean"]);
    expect(marksOver(marks, corn.cells).map((m) => m.planting.id)).toEqual(["z-squash", "a-bean", "m-pea"]);
  });
});

describe("sharing links: free-bed intercrops (ir, §12)", () => {
  it("exports the growing intercrops as rectangles (a counted one with its plants); plans and history stay out; r is as before", () => {
    const shape = [...rect(10, 0, 4, 2), ...rect(10, 2, 1, 2)];
    const bed = freeBed([p("corn", "corn", rect(0, 0, 8, 6))], [
      p("bean", "bean", rect(0, 0, 8, 6), { count: { plants: 24, cells: 48, plantId: "bean" } }),
      p("pump", "pumpkin", shape),
      p("plan", "squash", rect(20, 0, 2, 2), { status: "planned", plantedDate: undefined, plannedDate: "2026-07-01" }),
      p("old", "pea", rect(0, 0, 2, 2), { status: "cleared", clearedDate: "2026-04-30" }),
    ]);
    const t = decodeGardenFromUrl(encodeGardenToUrl(garden(bed)))!;
    expect(t.beds[0].ir).toEqual([[0, 0, 8, 6, "bean", 24], [10, 0, 4, 2, "pumpkin"], [10, 2, 1, 2, "pumpkin"]]);
    expect(t.beds[0].r).toEqual(decodeGardenFromUrl(encodeGardenToUrl(garden(freeBed([p("corn", "corn", rect(0, 0, 8, 6))]))))!.beds[0].r);
    expect(t.beds[0]).not.toHaveProperty("ic");
  });

  it("a free bed without intercrops has no ir field (links stay as before)", () => {
    const t = decodeGardenFromUrl(encodeGardenToUrl(garden(freeBed([p("corn", "corn", rect(0, 0, 8, 6))]))))!;
    expect(t.beds[0]).not.toHaveProperty("ir");
  });

  it("round trip: the main layer and the intercrops in one write, fresh ids, growing, counts kept, projection main-only", () => {
    const source = freeBed([p("corn", "corn", rect(0, 0, 8, 6))], [p("bean", "bean", rect(0, 0, 8, 6), { count: { plants: 24, cells: 48, plantId: "bean" } }), p("pump", "pumpkin", rect(4, 2, 10, 6))]);
    const { beds: [bed], setBedPlantings } = importInto(decodeGardenFromUrl(encodeGardenToUrl(garden(source)))!);
    expect(bed.layout).toBe("free");
    expect(bed.plantings.map((x) => [x.plantId, x.cells])).toEqual([["corn", rect(0, 0, 8, 6)]]);
    const ic = bedIntercrops(bed);
    expect(ic.map((x) => [x.plantId, x.cells, x.status])).toEqual([["bean", rect(0, 0, 8, 6), "growing"], ["pumpkin", rect(4, 2, 10, 6), "growing"]]);
    expect(ic[0].count).toEqual({ plants: 24, cells: 48, plantId: "bean" });
    for (const x of ic) expect(["bean", "pump"]).not.toContain(x.id);
    expect(bed.cells.every((c) => c.plantId === "corn")).toBe(true);
    expect(setBedPlantings).toHaveBeenCalledTimes(1);
  });

  it("an older importer (no setBedPlantings) and a link without ir write as before", () => {
    const { beds: [older] } = importInto(linkBed([[0, 0, 4, 4, "bean"]]), false);
    expect(older).not.toHaveProperty("intercrops");
    const { beds: [plain], setBedPlantings } = importInto(linkBed(undefined));
    expect(plain).not.toHaveProperty("intercrops");
    expect(setBedPlantings.mock.calls[0]).toHaveLength(3);
  });

  it("untrusted rectangles: malformed, outside the bed, above the key cap, a fourth on a key, a crop twice on a key are dropped whole", () => {
    const ir: unknown[] = [
      "nope", null, [0, 0, 2, 2], [0, 0, 2, 2, ""], [0, 0, 2, 2, "x".repeat(65)], [0.5, 0, 2, 2, "bean"], [-1, 0, 2, 2, "bean"],
      [29, 0, 2, 2, "bean"], [0, 11, 2, 2, "bean"], [0, 0, 0, 2, "bean"],
      [0, 0, 4, 4, "bean", 3.5], [0, 0, 4, 4, "pumpkin", 0], [2, 2, 2, 2, "bean"], [0, 0, 1, 1, "squash"], [3, 3, 1, 1, "pea"], [0, 0, 1, 1, "pea"],
      { 0: 1 },
    ];
    const out = intercropsFromRects(ir, { width: 30, height: 12 }, "2026", T);
    // bean 4×4, pumpkin 4×4, squash on 0-0 (third), pea on 3-3 (third there); the bean on 2-2 (bean twice) and the pea on 0-0 (a fourth) are left out.
    expect(out.map((x) => [x.plantId, x.cells.length])).toEqual([["bean", 16], ["pumpkin", 16], ["squash", 1], ["pea", 1]]);
    expect(out.every((x) => x.count === undefined && x.season === "2026" && x.status === "growing")).toBe(true);
    // A rectangle above the key cap (32 × 33 cells) in a large enough bed.
    expect(intercropsFromRects([[0, 0, 32, 33, "bean"]], { width: 40, height: 40 }, undefined, T)).toEqual([]);
    expect(intercropsFromRects("x", { width: 30, height: 12 }, undefined, T)).toEqual([]);
    // Prototype names are plain crop ids: counted per key like any other, nothing leaks into Object.prototype.
    const proto = intercropsFromRects([[0, 0, 1, 1, "__proto__"], [0, 0, 1, 1, "constructor"], [0, 0, 1, 1, "__proto__"], [0, 0, 1, 1, "toString"], [0, 0, 1, 1, "bean"]], { width: 2, height: 2 }, undefined, T);
    expect(proto.map((x) => x.plantId)).toEqual(["__proto__", "constructor", "toString"]);
    expect(({} as Record<string, unknown>).plantId).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "0")).toBe(false);
    expect(intercropsFromRects([[0, 0, 1, 1, "bean"]], { width: 0, height: 12 }, undefined, T)).toEqual([]);
  });

  it("reads at most intercropsPerBed, 3 × the cells and linkBedCells rectangles; plant numbers are capped", () => {
    const many = Array.from({ length: 2000 }, (_, i) => [i % 30, Math.floor(i / 30) % 12, 1, 1, `crop${i}`]);
    expect(intercropsFromRects(many, { width: 30, height: 12 }, undefined, T)).toHaveLength(Math.min(LIMITS.intercropsPerBed, 3 * 360));
    const small = Array.from({ length: 20 }, (_, i) => [0, 0, 1, 1, `crop${i}`]);
    expect(intercropsFromRects(small, { width: 1, height: 1 }, undefined, T)).toHaveLength(3);
    const [counted] = intercropsFromRects([[0, 0, 1, 1, "bean", 1e9]], { width: 2, height: 2 }, undefined, T);
    expect(counted.count).toEqual({ plants: LIMITS.countPlants, cells: 1, plantId: "bean" });
  });
});
