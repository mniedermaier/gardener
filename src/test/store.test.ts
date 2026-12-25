import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { create } from "zustand";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import { createTaskSlice, type TaskSlice } from "@/store/taskSlice";
import { createSiteSlice, type SiteSlice } from "@/store/siteSlice";
import type { Bed, CellPlanting, Garden, Planting, SiteBedObject, SiteImage, SiteLayer, SiteObject } from "@/types/garden";
import { siteByteSize, siteLimits } from "@/lib/site";
import { EPOCH, hashCells, mergeGarden, mergeGardenStates } from "@/lib/plantings";
import { checkInvariants, rng } from "./plantingsFixtures";

type TestStore = SettingsSlice & GardenSlice & TaskSlice;

function createTestStore() {
  return create<TestStore>()((...a) => ({
    ...createSettingsSlice(...a),
    ...createGardenSlice(...a),
    ...createTaskSlice(...a),
  }));
}

describe("Zustand store", () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    store = createTestStore();
  });

  describe("Garden operations", () => {
    it("should add a garden", () => {
      const id = store.getState().addGarden("Test Garden");
      expect(id).toBeTruthy();
      expect(store.getState().gardens).toHaveLength(1);
      expect(store.getState().gardens[0].name).toBe("Test Garden");
      expect(store.getState().activeGardenId).toBe(id);
    });

    it("should delete a garden", () => {
      const id = store.getState().addGarden("Test");
      store.getState().deleteGarden(id);
      expect(store.getState().gardens).toHaveLength(0);
      expect(store.getState().activeGardenId).toBeNull();
    });

    it("should add a bed to a garden", () => {
      const gardenId = store.getState().addGarden("Test");
      store.getState().addBed(gardenId, {
        name: "Bed 1",
        x: 0,
        y: 0,
        width: 4,
        height: 3,
        environmentType: "outdoor_bed" as const,
      });
      const garden = store.getState().gardens[0];
      expect(garden.beds).toHaveLength(1);
      expect(garden.beds[0].name).toBe("Bed 1");
      expect(garden.beds[0].width).toBe(4);
      expect(garden.beds[0].cells).toHaveLength(0);
    });

    it("should set and remove cells in a bed", () => {
      const gardenId = store.getState().addGarden("Test");
      store.getState().addBed(gardenId, { name: "B", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed" as const });
      const bedId = store.getState().gardens[0].beds[0].id;

      store.getState().setCell(gardenId, bedId, { cellX: 0, cellY: 0, plantId: "tomato" });
      store.getState().setCell(gardenId, bedId, { cellX: 1, cellY: 0, plantId: "basil" });

      let bed = store.getState().gardens[0].beds[0];
      expect(bed.cells).toHaveLength(2);

      store.getState().removeCell(gardenId, bedId, 0, 0);
      bed = store.getState().gardens[0].beds[0];
      expect(bed.cells).toHaveLength(1);
      expect(bed.cells[0].plantId).toBe("basil");
    });

    it("should overwrite a cell when placing in same position", () => {
      const gardenId = store.getState().addGarden("Test");
      store.getState().addBed(gardenId, { name: "B", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed" as const });
      const bedId = store.getState().gardens[0].beds[0].id;

      store.getState().setCell(gardenId, bedId, { cellX: 0, cellY: 0, plantId: "tomato" });
      store.getState().setCell(gardenId, bedId, { cellX: 0, cellY: 0, plantId: "basil" });

      const bed = store.getState().gardens[0].beds[0];
      expect(bed.cells).toHaveLength(1);
      expect(bed.cells[0].plantId).toBe("basil");
    });
  });

  describe("Task operations", () => {
    it("should add and complete a task", () => {
      store.getState().addTask({
        gardenId: "g1",
        type: "custom",
        title: "Water tomatoes",
        dueDate: "2026-05-01",
      });
      expect(store.getState().tasks).toHaveLength(1);
      expect(store.getState().tasks[0].completedDate).toBeUndefined();

      const taskId = store.getState().tasks[0].id;
      store.getState().completeTask(taskId);
      expect(store.getState().tasks[0].completedDate).toBeTruthy();
    });

    it("should delete a task", () => {
      store.getState().addTask({
        gardenId: "g1",
        type: "harvest",
        title: "Harvest carrots",
        dueDate: "2026-08-15",
      });
      const taskId = store.getState().tasks[0].id;
      store.getState().deleteTask(taskId);
      expect(store.getState().tasks).toHaveLength(0);
    });
  });

  describe("Settings", () => {
    it("should update locale", () => {
      store.getState().setLocale("en");
      expect(store.getState().locale).toBe("en");
      store.getState().setLocale("de");
      expect(store.getState().locale).toBe("de");
    });

    it("should update location", () => {
      store.getState().setLocation(48.1351, 11.582, "Munich");
      expect(store.getState().locationLat).toBe(48.1351);
      expect(store.getState().locationLon).toBe(11.582);
      expect(store.getState().locationName).toBe("Munich");
    });

    it("keeps the region of a searched place and clears it for a new place without one", () => {
      store.getState().setLocation(48.1351, 11.582, "München", "Bayern, Deutschland");
      expect(store.getState().locationRegion).toBe("Bayern, Deutschland");
      store.getState().setLocation(48.2, 11.6, "Garten");
      expect(store.getState().locationRegion).toBe("");
    });
  });
});

// --- plantings: every action writes through withPlantings ---------------------------------

/** The pre-v6 slice on cells, as the reference for what `cells` must hold after each action. */
const reference = {
  setCell: (cells: CellPlanting[], cell: CellPlanting) => [...cells.filter((c) => !(c.cellX === cell.cellX && c.cellY === cell.cellY)), cell],
  updateCell: (cells: CellPlanting[], x: number, y: number, u: Partial<CellPlanting>) => cells.map((c) => (c.cellX === x && c.cellY === y ? { ...c, ...u } : c)),
  removeCell: (cells: CellPlanting[], x: number, y: number) => cells.filter((c) => !(c.cellX === x && c.cellY === y)),
};

describe("garden actions on plantings", () => {
  let store: ReturnType<typeof createTestStore>;
  let gid: string;
  let bid: string;
  const bed = (): Bed => store.getState().gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;
  const check = () => checkInvariants(store.getState().gardens);

  beforeEach(() => {
    store = createTestStore();
    gid = store.getState().addGarden("G");
    store.getState().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed" });
    bid = store.getState().gardens[0].beds[0].id;
    check();
  });

  it("random action sequences keep cells equal to the pre-v6 semantics and every invariant", () => {
    const r = rng(99);
    const plants = ["tomato", "basil", "carrot"];
    for (let run = 0; run < 30; run++) {
      store = createTestStore();
      gid = store.getState().addGarden("G");
      store.getState().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 3, environmentType: "outdoor_bed" });
      bid = store.getState().gardens[0].beds[0].id;
      let ref: CellPlanting[] = [];
      for (let step = 0; step < 25; step++) {
        const x = r.int(4);
        const y = r.int(3);
        const op = r.int(4);
        if (op === 0 || op === 1) {
          const cell: CellPlanting = { cellX: x, cellY: y, plantId: r.pick(plants), ...(r.next() < 0.3 ? { plantedDate: "2026-05-01" } : {}) };
          store.getState().setCell(gid, bid, cell);
          ref = reference.setCell(ref, cell);
        } else if (op === 2) {
          const u: Partial<CellPlanting> = r.next() < 0.5 ? { variety: r.pick(["A", "B"]) } : { notes: "n" };
          store.getState().updateCell(gid, bid, x, y, u);
          ref = reference.updateCell(ref, x, y, u);
        } else {
          store.getState().removeCell(gid, bid, x, y);
          ref = reference.removeCell(ref, x, y);
        }
        check();
        expect(hashCells(bed().cells)).toBe(hashCells(ref));
        expect(new Set(bed().cells.map((c) => c.plantId))).toEqual(new Set(ref.map((c) => c.plantId)));
      }
    }
  });

  it("setCell joins a block with equal fields; an undo hands back a derived cell into its own block", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "carrot" });
    store.getState().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "carrot" });
    expect(bed().plantings).toHaveLength(1);
    expect(bed().plantings[0].cells).toEqual(["0-0", "1-0"]);
    const removed = bed().cells[0];
    store.getState().removeCell(gid, bid, 0, 0);
    store.getState().setCell(gid, bid, removed);
    expect(bed().plantings).toHaveLength(1);
    check();
  });

  it("setCell ignores cells outside the bed or on a path", () => {
    store.getState().setCell(gid, bid, { cellX: 9, cellY: 0, plantId: "carrot" });
    store.getState().togglePath(gid, bid, 1, 1);
    store.getState().setCell(gid, bid, { cellX: 1, cellY: 1, plantId: "carrot" });
    expect(bed().cells).toEqual([]);
    check();
  });

  it("updateCell edits a single-cell planting in place and splits a block, keeping crop order", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const id = bed().plantings[0].id;
    store.getState().updateCell(gid, bid, 0, 0, { plantedDate: "2026-05-02" });
    expect(bed().plantings[0]).toMatchObject({ id, plantedDate: "2026-05-02", plannedDate: "2026-05-02" });
    expect(bed().plantings[0].updatedAt).not.toBe(EPOCH);

    store.getState().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "tomato", plantedDate: "2026-05-02" });
    store.getState().setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "basil" });
    store.getState().updateCell(gid, bid, 0, 0, { variety: "Matina" });
    expect(bed().cells.map((c) => `${c.plantId}@${c.cellX}`)).toEqual(["tomato@0", "tomato@1", "basil@2"]);
    expect(bed().plantings.map((p) => p.cells)).toEqual([["0-0"], ["1-0"], ["2-0"]]);
    expect(bed().plantings[1].id).toBe(id);
    // the original block's last cell is edited in place: it keeps its id (no join, no id loss)
    store.getState().updateCell(gid, bid, 1, 0, { variety: "Matina" });
    expect(bed().plantings[1]).toMatchObject({ id, variety: "Matina", cells: ["1-0"] });
    expect(bed().cells.map((c) => c.variety)).toEqual(["Matina", "Matina", undefined]);
    // a cell of a block that gets fields an existing block has joins that block
    store.getState().setCell(gid, bid, { cellX: 3, cellY: 0, plantId: "basil" });
    store.getState().updateCell(gid, bid, 3, 0, { plantId: "tomato", plantedDate: "2026-05-02", variety: "Matina" });
    expect(bed().plantings.find((p) => p.cells.includes("2-0"))!.cells).toEqual(["2-0"]);
    const joined = bed().plantings.find((p) => p.cells.includes("3-0"))!;
    expect(joined.cells).toHaveLength(2); // one of the two equal Matina blocks (tie: smaller id)
    expect(bed().plantings).toHaveLength(3);
    check();
  });

  it("user edits keep their strings and intermediate dates as typed", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const variety = "v".repeat(101); // over the input's maxLength, under the hard cap: kept whole
    store.getState().updateCell(gid, bid, 0, 0, { variety });
    expect(bed().cells[0].variety).toBe(variety);
    store.getState().updateCell(gid, bid, 0, 0, { plantedDate: "0002-05-01" }); // the date field while the year is typed
    expect(bed().cells[0].plantedDate).toBe("0002-05-01");
    store.getState().updateCell(gid, bid, 0, 0, { plantedDate: "2026-05-01" });
    expect(bed().cells[0].plantedDate).toBe("2026-05-01");
    check();
  });

  it("updateCell joining a later block with the owner's first cell keeps the crop's anchor", () => {
    // tomato block [0-0, 1-0], basil, then a Matina tomato block [3-0]
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    store.getState().setCell(gid, bid, { cellX: 1, cellY: 0, plantId: "tomato" });
    store.getState().setCell(gid, bid, { cellX: 2, cellY: 0, plantId: "basil" });
    store.getState().setCell(gid, bid, { cellX: 3, cellY: 0, plantId: "tomato", variety: "Matina" });
    const firstOf = (plantId: string) => bed().cells.find((c) => c.plantId === plantId)!;
    store.getState().updateCell(gid, bid, 0, 0, { variety: "Matina" });
    expect([firstOf("tomato").cellX, firstOf("tomato").cellY]).toEqual([0, 0]);
    expect(bed().cells.map((c) => c.plantId)).toEqual(["tomato", "tomato", "tomato", "basil"]);
    expect(bed().plantings.find((p) => p.variety === "Matina")!.cells).toEqual(["0-0", "3-0"]);
    check();
  });

  it("togglePath removes the growing crop and plans on the key, untoggling keeps history", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const plan: Planting = { id: "plan", plantId: "kale", cells: ["0-0", "1-0"], status: "planned", plannedDate: "2026-09-01", updatedAt: EPOCH };
    const hist: Planting = { id: "hist", plantId: "pea", cells: ["0-0"], status: "cleared", clearedDate: "2026-04-01", updatedAt: EPOCH };
    store.getState().setBedPlantings(gid, bid, [...bed().plantings, plan, hist]);
    store.getState().togglePath(gid, bid, 0, 0);
    expect(bed().cells).toEqual([]);
    expect(bed().plantings.find((p) => p.id === "plan")!.cells).toEqual(["1-0"]);
    expect(bed().plantings.find((p) => p.id === "hist")!.cells).toEqual(["0-0"]);
    store.getState().togglePath(gid, bid, 0, 0);
    expect(bed().paths).toEqual([]);
    check();
  });

  it("updateBed: a resize drops keys outside, a cells hand-over is reconciled with stamp now", () => {
    store.getState().setCell(gid, bid, { cellX: 3, cellY: 2, plantId: "tomato" });
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const before = bed().cells;
    store.getState().updateBed(gid, bid, { width: 2, height: 2 });
    expect(bed().plantings[0].cells).toEqual(["0-0"]);
    check();
    store.getState().updateBed(gid, bid, { cells: [] });
    expect(bed().plantings).toEqual([]);
    store.getState().updateBed(gid, bid, { width: 4, height: 3, cells: before });
    expect(hashCells(bed().cells)).toBe(hashCells(before));
    for (const p of bed().plantings) {
      expect(p.id).toMatch(/^pl-r-/);
      expect(p.updatedAt).not.toBe(EPOCH);
    }
    store.getState().updateBed(gid, bid, { name: "Renamed" });
    expect(bed().name).toBe("Renamed");
    check();
  });

  it("duplicates copy growing + planned plantings with fresh ids, not history", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const plan: Planting = { id: "plan", plantId: "kale", cells: ["1-0"], status: "planned", plannedDate: "2026-09-01", successionOf: "missing", updatedAt: EPOCH };
    const hist: Planting = { id: "hist", plantId: "pea", cells: ["2-0"], status: "cleared", clearedDate: "2026-04-01", updatedAt: EPOCH };
    store.getState().setBedPlantings(gid, bid, [...bed().plantings, plan, hist]);
    store.getState().duplicateBed(gid, bid);
    const copy = store.getState().gardens[0].beds[1];
    expect(copy.plantings.map((p) => p.status)).toEqual(["growing", "planned"]);
    expect(copy.plantings.map((p) => p.id)).not.toContain("plan");
    expect(copy.plantings[1].successionOf).toBeUndefined();
    expect(copy.cells.map((c) => c.plantId)).toEqual(["tomato"]);
    const newGid = store.getState().duplicateGarden(gid).id;
    expect(store.getState().gardens.find((g) => g.id === newGid)!.beds).toHaveLength(2);
    check();
  });

  it("deleteBed + restoreBed and deleteGarden + restoreGarden bring back the plantings", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const snapshot = bed();
    store.getState().deleteBed(gid, bid);
    check();
    store.getState().restoreBed(gid, snapshot, 0);
    expect(bed()).toEqual(snapshot);
    store.getState().restoreBed(gid, snapshot, 0); // insert-only: a second call is a no-op
    expect(store.getState().gardens[0].beds).toHaveLength(1);
    const g: Garden = store.getState().gardens[0];
    store.getState().deleteGarden(gid);
    store.getState().restoreGarden(g, 0);
    expect(store.getState().gardens[0]).toEqual(g);
    check();
  });

  it("replaceGarden re-derives every bed", () => {
    store.getState().setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato" });
    const snapshot = store.getState().gardens[0];
    store.getState().removeCell(gid, bid, 0, 0);
    store.getState().replaceGarden(snapshot);
    expect(bed().cells.map((c) => c.plantId)).toEqual(["tomato"]);
    check();
  });
});

// --- property map (docs/design/property-map.md §3.4) ----------------------------------------

type SiteStore = SettingsSlice & GardenSlice & SiteSlice;

function createSiteStore() {
  return create<SiteStore>()((...a) => ({
    ...createSettingsSlice(...a),
    ...createGardenSlice(...a),
    ...createSiteSlice(...a),
  }));
}

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const IMAGE: SiteImage = {
  ref: "photo:site-abcdefgh12", sourceHash: "abcdefgh12", processing: 1, mime: "image/jpeg", bytes: 1000,
  widthPx: 3000, heightPx: 2000, cmPerPx: null, x: 0, y: 0, rotationDeg: 0, opacity: 0.85,
};
const notePot = (id: string, notes: string): SiteObject =>
  ({ id, kind: "pot", x: 0, y: 0, rotationDeg: 0, z: 300, diameterCm: 40, notes, updatedAt: "2026-01-01T00:00:00.000Z" });

describe("site actions", () => {
  let store: ReturnType<typeof createSiteStore>;
  let gid = "";
  let bid = "";
  const g = () => store.getState().gardens.find((x) => x.id === gid)!;
  const site = () => g().site!;
  const obj = (id: string) => site().objects.find((o) => o.id === id)!;
  /** Replaces the site of garden `id` directly (as a merge or import would). */
  const putSite = (id: string, s: SiteLayer) =>
    store.setState({ gardens: store.getState().gardens.map((x) => (x.id === id ? { ...x, site: s } : x)) });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-06-01T10:00:00.000Z");
    store = createSiteStore();
    store.setState({ unitSystem: "metric", gridCellSizeCm: 30 });
    gid = store.getState().addGarden("G");
    bid = store.getState().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed" })!;
  });
  afterEach(() => vi.useRealTimers());

  it("addBed returns the new bed's id", () => {
    expect(g().beds.map((b) => b.id)).toEqual([bid]);
    const second = store.getState().addBed(gid, { name: "C", x: 0, y: 1, width: 1, height: 1, environmentType: "outdoor_bed" });
    expect(g().beds[1].id).toBe(second);
  });

  it("every action stamps what it changes and garden.updatedAt, and rounds", () => {
    expect(store.getState().initSite(gid)).toBe(true);
    expect(site()).toMatchObject({ version: 1, snapStepCm: 50, updatedAt: "2026-06-01T10:00:00.000Z" });
    expect(site().objects).toEqual([{ id: `so-bed-${bid}`, kind: "bed", bedId: bid, x: 0, y: 0, rotationDeg: 0, z: 200, updatedAt: "2026-06-01T10:00:00.000Z" }]);

    at("2026-06-01T10:00:01.000Z");
    const id = store.getState().addSiteObject(gid, { kind: "pot", x: 12.345, y: 7.77, diameterCm: 40.04, junk: 1 } as never)!;
    expect(obj(id)).toEqual({ id, kind: "pot", x: 12.3, y: 7.8, rotationDeg: 0, z: 300, diameterCm: 40, updatedAt: "2026-06-01T10:00:01.000Z" });
    expect(g().updatedAt).toBe("2026-06-01T10:00:01.000Z");

    at("2026-06-01T10:00:02.000Z");
    expect(store.getState().updateSiteObject(gid, id, { name: "Topf", rotationDeg: 370.06 })).toBe(true);
    expect(obj(id)).toMatchObject({ name: "Topf", rotationDeg: 10.1, updatedAt: "2026-06-01T10:00:02.000Z" });
    const before = store.getState().gardens;
    at("2026-06-01T10:00:03.000Z");
    store.getState().updateSiteObject(gid, id, { name: "Topf" });
    store.getState().moveSiteObjects(gid, [{ id, x: 12.31, y: 7.8 }]);
    expect(store.getState().gardens).toBe(before); // nothing changed: same state
    store.getState().updateSiteObject(gid, id, { name: undefined });
    expect(obj(id)).not.toHaveProperty("name");

    at("2026-06-01T10:00:04.000Z");
    store.getState().moveSiteObjects(gid, [{ id, x: 100.04, y: 1, rotationDeg: -90 }, { id: "missing", x: 0, y: 0 }]);
    expect(obj(id)).toMatchObject({ x: 100, y: 1, rotationDeg: 270, updatedAt: "2026-06-01T10:00:04.000Z" });

    at("2026-06-01T10:00:05.000Z");
    store.getState().updateSiteSettings(gid, { northDeg: 12.345, snapStepCm: 15.2399, boundsCm: { width: 2000.04, height: 1000 } });
    expect(site()).toMatchObject({ northDeg: 12.3, snapStepCm: 15.24, boundsCm: { width: 2000, height: 1000 }, updatedAt: "2026-06-01T10:00:05.000Z" });
    store.getState().updateSiteSettings(gid, { boundsCm: undefined });
    expect(site()).not.toHaveProperty("boundsCm");

    at("2026-06-01T10:00:06.000Z");
    expect(store.getState().setSiteImage(gid, IMAGE)).toBe(true);
    expect(site().imageUpdatedAt).toBe("2026-06-01T10:00:06.000Z");
    at("2026-06-01T10:00:07.000Z");
    expect(store.getState().updateSiteImage(gid, { opacity: 0.5, x: 10.06, ref: "photo:site-other12345" } as never)).toBe(true);
    expect(site().image).toMatchObject({ ref: IMAGE.ref, opacity: 0.5, x: 10.1 });
    expect(site().imageUpdatedAt).toBe("2026-06-01T10:00:07.000Z");
    expect(store.getState().setSiteImage(gid, { ...IMAGE, ref: "photo:../../etc" })).toBe(false);
    expect(site().image!.ref).toBe(IMAGE.ref);

    at("2026-06-01T10:00:08.000Z");
    expect(store.getState().placeBed(gid, bid, [300.06, 40])).toBe(true);
    expect(obj(`so-bed-${bid}`)).toMatchObject({ x: 300.1, y: 40, updatedAt: "2026-06-01T10:00:08.000Z" });
    expect(store.getState().placeBed(gid, "no-such-bed", [0, 0])).toBe(false);

    at("2026-06-01T10:00:09.000Z");
    expect(store.getState().removeSiteObjects(gid, [id]).map((o) => o.id)).toEqual([id]);
    expect(site().removed).toEqual({ [id]: "2026-06-01T10:00:09.000Z" });
    expect(g().updatedAt).toBe("2026-06-01T10:00:09.000Z");
  });

  it("deleteSite leaves a site tombstone; restoreSite re-stamps everything and drops object tombstones", () => {
    store.getState().initSite(gid);
    const id = store.getState().addSiteObject(gid, { kind: "tree", x: 0, y: 0, diameterCm: 400 })!;
    store.getState().removeSiteObjects(gid, [id]);
    store.getState().setSiteImage(gid, IMAGE);
    at("2026-06-02T10:00:00.000Z");
    const removed = store.getState().deleteSite(gid)!;
    expect(g()).not.toHaveProperty("site");
    expect(g().siteRemovedAt).toBe("2026-06-02T10:00:00.000Z");
    at("2026-06-02T10:00:01.000Z");
    store.getState().restoreSite(gid, removed);
    const now = "2026-06-02T10:00:01.000Z";
    expect(site().updatedAt).toBe(now);
    expect(site().imageUpdatedAt).toBe(now);
    expect(site().objects.every((o) => o.updatedAt === now)).toBe(true);
    expect(site()).not.toHaveProperty("removed");
    expect(g().siteRemovedAt).toBe("2026-06-02T10:00:00.000Z");
    // initSite on an existing site is a no-op; "Create map" after a delete keeps the tombstone.
    const state = store.getState().gardens;
    expect(store.getState().initSite(gid)).toBe(true);
    expect(store.getState().gardens).toBe(state);
    store.getState().deleteSite(gid);
    store.getState().initSite(gid);
    expect(g().site).toBeDefined();
    expect(g().siteRemovedAt).toBe(now);
  });

  it("imperial users start with a 1 ft snap step", () => {
    store.getState().setUnitSystem("imperial");
    store.getState().initSite(gid);
    expect(site().snapStepCm).toBe(30.48);
  });

  it("deleteBed drops the placement; restoreBed puts it back, insert-only", () => {
    store.getState().initSite(gid);
    store.getState().placeBed(gid, bid, [250, 120]);
    const snapshot = g().beds[0];
    const placement = obj(`so-bed-${bid}`) as SiteBedObject;
    at("2026-06-01T11:00:00.000Z");
    store.getState().deleteBed(gid, bid);
    expect(site().objects).toEqual([]);
    expect(site()).not.toHaveProperty("removed"); // the bed is gone, no tombstone needed
    store.getState().restoreBed(gid, snapshot, 0, placement);
    expect(site().objects).toEqual([{ ...placement, updatedAt: "2026-06-01T11:00:00.000Z" }]);
    // Insert-only: a placement that exists (here one a merge brought back) is not replaced.
    store.getState().deleteBed(gid, bid);
    putSite(gid, { ...site(), objects: [{ ...placement, x: 999 }] });
    store.getState().restoreBed(gid, snapshot, 0, placement);
    expect(site().objects.map((o) => o.x)).toEqual([999]);
  });

  it("duplicateGarden remaps bed ids, gives other objects fresh ids, shares the image and drops the tombstones", () => {
    store.getState().initSite(gid);
    const potId = store.getState().addSiteObject(gid, { kind: "pot", x: 5, y: 5, diameterCm: 40 })!;
    store.getState().setSiteImage(gid, IMAGE);
    const tmp = store.getState().addSiteObject(gid, { kind: "label", x: 0, y: 0, text: "x" })!;
    store.getState().removeSiteObjects(gid, [tmp]);
    store.setState({ gardens: store.getState().gardens.map((x) => ({ ...x, siteRemovedAt: "2026-05-01T00:00:00.000Z" })) });
    const source = g();
    at("2026-06-03T00:00:00.000Z");
    const { id, siteCopied } = store.getState().duplicateGarden(gid);
    expect(siteCopied).toBe(true);
    const copy = store.getState().gardens.find((x) => x.id === id)!;
    expect(copy).not.toHaveProperty("siteRemovedAt");
    const newBed = copy.beds[0].id;
    expect(newBed).not.toBe(bid);
    expect(copy.site!.objects.map((o) => (o.kind === "bed" ? [o.id, o.bedId] : [o.kind]))).toEqual([[`so-bed-${newBed}`, newBed], ["pot"]]);
    expect(copy.site!.objects[1].id).not.toBe(potId);
    expect(copy.site!.objects.every((o) => o.updatedAt === "2026-06-03T00:00:00.000Z")).toBe(true);
    expect(copy.site!.image!.ref).toBe(IMAGE.ref);
    expect(copy.site).not.toHaveProperty("removed");
    expect(g()).toBe(source);
    // Without the map, or from a garden without one.
    expect(store.getState().duplicateGarden(gid, { withSite: false })).toMatchObject({ siteCopied: false });
    expect(store.getState().gardens.at(-1)).not.toHaveProperty("site");
    const bare = store.getState().addGarden("Bare");
    expect(store.getState().duplicateGarden(bare).siteCopied).toBe(false);
  });

  it("duplicateBed places the copy beside a placed original", () => {
    store.getState().initSite(gid);
    store.getState().moveSiteObjects(gid, [{ id: `so-bed-${bid}`, x: 100, y: 40, rotationDeg: 30 }]);
    store.getState().duplicateBed(gid, bid);
    const copyId = g().beds[1].id;
    // 4 cells × 30 cm + 50 cm aisle to the right, same y and rotation.
    expect(obj(`so-bed-${copyId}`)).toMatchObject({ bedId: copyId, x: 270, y: 40, rotationDeg: 30 });
    // An unplaced original gives an unplaced copy.
    store.getState().removeSiteObjects(gid, [`so-bed-${bid}`]);
    store.getState().duplicateBed(gid, bid);
    expect(site().objects.map((o) => o.id)).toEqual([`so-bed-${copyId}`]);
  });

  it("undo after a push survives the next both-changed merge (move, delete, add)", () => {
    store.getState().initSite(gid);
    const id = store.getState().addSiteObject(gid, { kind: "pot", x: 0, y: 0, diameterCm: 40 })!;
    const before = structuredClone(obj(id));
    const merged = () => {
      const a = mergeGarden(g(), pushed);
      const b = mergeGarden(pushed, g());
      expect(a.site).toEqual(b.site);
      return a.site!;
    };
    // Move at t1, push, undo at t2.
    at("2026-06-01T10:01:00.000Z");
    store.getState().moveSiteObjects(gid, [{ id, x: 500, y: 0 }]);
    let pushed: Garden = structuredClone(g());
    at("2026-06-01T10:02:00.000Z");
    store.getState().restoreSiteObjects(gid, [before]);
    expect(merged().objects.find((o) => o.id === id)!.x).toBe(0);
    // Delete, push, undo: the tombstone is lifted and the object wins.
    at("2026-06-01T10:03:00.000Z");
    const gone = store.getState().removeSiteObjects(gid, [id]);
    pushed = structuredClone(g());
    at("2026-06-01T10:04:00.000Z");
    store.getState().restoreSiteObjects(gid, gone);
    expect(site().removed ?? {}).not.toHaveProperty(id);
    expect(merged().objects.map((o) => o.id)).toContain(id);
    // Add, push, undo: dropIds are tombstoned, so the pushed copy does not come back.
    at("2026-06-01T10:05:00.000Z");
    const added = store.getState().addSiteObject(gid, { kind: "water", x: 1, y: 1, waterKind: "tap" })!;
    pushed = structuredClone(g());
    at("2026-06-01T10:06:00.000Z");
    store.getState().restoreSiteObjects(gid, [], [added]);
    expect(site().removed![added]).toBe("2026-06-01T10:06:00.000Z");
    expect(merged().objects.map((o) => o.id)).not.toContain(added);
  });

  it("refuses growing writes at the caps and leaves the state unchanged", () => {
    store.getState().initSite(gid);
    putSite(gid, { ...site(), objects: Array.from({ length: 500 }, (_, i) => notePot(`p${i}`, "")) });
    let state = store.getState();
    expect(store.getState().addSiteObject(gid, { kind: "pot", x: 0, y: 0, diameterCm: 40 })).toBeNull();
    expect(store.getState().placeBed(gid, bid, [0, 0])).toBe(false);
    expect(store.getState()).toBe(state);
    // Notes that would cross 256 KB: refused, through add and through update.
    putSite(gid, { ...site(), objects: Array.from({ length: 123 }, (_, i) => notePot(`n${i}`, "x".repeat(2000))).concat(notePot("short", "")) });
    expect(siteByteSize(site())).toBeLessThan(256 * 1024);
    expect(siteByteSize(site()) + 2000).toBeGreaterThan(256 * 1024);
    state = store.getState();
    expect(store.getState().addSiteObject(gid, { kind: "pot", x: 0, y: 0, diameterCm: 40, notes: "y".repeat(2000) })).toBeNull();
    expect(store.getState().updateSiteObject(gid, "short", { notes: "y".repeat(2000) })).toBe(false);
    expect(store.getState()).toBe(state);
    // With room made (deleting always passes), the same write goes through.
    store.getState().removeSiteObjects(gid, ["n0", "n1"]);
    expect(store.getState().updateSiteObject(gid, "short", { notes: "y".repeat(2000) })).toBe(true);
  });

  it("over a cap after a merge: moves, rotations, deletes and shorter notes pass; growth is refused; undo writes", () => {
    store.getState().initSite(gid);
    const line: SiteObject = { id: "line", kind: "fence", x: 0, y: 0, rotationDeg: 0, z: 450, points: [[0, 0], [100, 0]], widthCm: 5, updatedAt: "2026-01-01T00:00:00.000Z" };
    putSite(gid, { ...site(), objects: [...Array.from({ length: 800 }, (_, i) => notePot(`p${i}`, "x".repeat(300))), line] });
    expect(site().objects).toHaveLength(801);
    expect(siteByteSize(site())).toBeGreaterThan(300 * 1024);
    store.getState().moveSiteObjects(gid, [{ id: "p1", x: 12345.6, y: 7 }]);
    expect(obj("p1").x).toBe(12345.6);
    expect(store.getState().updateSiteObject(gid, "p2", { rotationDeg: 45, x: 99999 })).toBe(true);
    expect(store.getState().updateSiteObject(gid, "p3", { notes: "short" })).toBe(true);
    const gone = store.getState().removeSiteObjects(gid, ["p4"]);
    expect(gone).toHaveLength(1);
    const state = store.getState();
    expect(store.getState().addSiteObject(gid, { kind: "pot", x: 0, y: 0, diameterCm: 40 })).toBeNull();
    expect(store.getState().updateSiteObject(gid, "line", { points: [[0, 0], [50, 50], [100, 0]] })).toBe(false);
    expect(store.getState().updateSiteObject(gid, "p5", { notes: "x".repeat(400) })).toBe(false);
    expect(store.getState()).toBe(state);
    // Removing a vertex (points shrink) passes; undo of the delete writes.
    expect(store.getState().updateSiteObject(gid, "line", { points: [[0, 0], [90, 0]] })).toBe(true);
    store.getState().restoreSiteObjects(gid, gone);
    expect(obj("p4")).toBeDefined();
    expect(site().objects).toHaveLength(801);
  });

  it("the total cap: canCloneSite is false and duplicateGarden copies without the map, never partially", () => {
    store.getState().initSite(gid);
    store.getState().addSiteObject(gid, { kind: "pot", x: 0, y: 0, diameterCm: 40 });
    expect(store.getState().canCloneSite(gid)).toBe(true);
    const roomy = store.getState().duplicateGarden(gid);
    expect(roomy.siteCopied).toBe(true);
    expect(store.getState().gardens.find((x) => x.id === roomy.id)!.site!.objects).toHaveLength(2);
    // Four other maps take the 1 MB.
    for (let i = 0; i < 4; i++) {
      const other = store.getState().addGarden(`O${i}`);
      store.getState().initSite(other);
      putSite(other, { ...store.getState().gardens.find((x) => x.id === other)!.site!, objects: Array.from({ length: 125 }, (_, j) => notePot(`o${i}-${j}`, "x".repeat(2000))) });
    }
    expect(siteLimits(site(), store.getState().gardens).cause).toBe("total");
    expect(store.getState().canCloneSite(gid)).toBe(false);
    const count = store.getState().gardens.length;
    const result = store.getState().duplicateGarden(gid, { withSite: true });
    expect(result.siteCopied).toBe(false);
    expect(store.getState().gardens).toHaveLength(count + 1);
    const copy = store.getState().gardens.find((x) => x.id === result.id)!;
    expect(copy).not.toHaveProperty("site");
    expect(copy.beds).toHaveLength(1);
    // A new map is refused too.
    const fresh = store.getState().addGarden("Fresh");
    expect(store.getState().initSite(fresh)).toBe(false);
    expect(store.getState().gardens.find((x) => x.id === fresh)).not.toHaveProperty("site");
  });

  describe("undoing Delete map on a map from a newer build survives the next merge", () => {
    const v2 = { version: 2, objects: "opaque", updatedAt: "2026-05-01T00:00:00.000Z" } as unknown as SiteLayer;
    const deleteAndRestore = () => {
      putSite(gid, v2);
      const before = structuredClone(g());
      at("2026-06-02T10:00:00.000Z");
      const removed = store.getState().deleteSite(gid)!;
      const pushed = structuredClone(g());
      at("2026-06-02T10:00:01.000Z");
      store.getState().restoreSite(gid, removed);
      // Verbatim apart from the re-stamped top-level updatedAt.
      expect(g().site).toEqual({ ...v2, updatedAt: "2026-06-02T10:00:01.000Z" });
      return { before, pushed };
    };
    const mergedSite = (remote: Garden) => {
      const merged = mergeGardenStates({ gardens: store.getState().gardens, archives: [] }, { gardens: [remote], archives: [] }, Date.now());
      return merged.gardens.find((x) => x.id === gid)!.site as unknown as { objects: unknown };
    };

    it("against the pre-delete snapshot", () => {
      const { before } = deleteAndRestore();
      expect(mergedSite(before)?.objects).toBe("opaque");
    });

    it("against a pushed post-delete snapshot (siteRemovedAt, no site)", () => {
      const { pushed } = deleteAndRestore();
      expect(pushed).not.toHaveProperty("site");
      expect(pushed.siteRemovedAt).toBe("2026-06-02T10:00:00.000Z");
      expect(mergedSite(pushed)?.objects).toBe("opaque");
    });
  });

  it("a map from a newer build is read-only", () => {
    const v2 = { version: 2, objects: "opaque" } as unknown as SiteLayer;
    putSite(gid, v2);
    const state = store.getState();
    expect(store.getState().addSiteObject(gid, { kind: "pot", x: 0, y: 0, diameterCm: 40 })).toBeNull();
    store.getState().moveSiteObjects(gid, [{ id: "x", x: 1, y: 1 }]);
    expect(store.getState().placeBed(gid, bid, [0, 0])).toBe(false);
    store.getState().deleteBed(gid, bid);
    expect(g().site).toBe(v2);
    // Duplicating is not blocked by a size limit: the copy simply has no map.
    expect(store.getState().canCloneSite(gid)).toBe(true);
    expect(store.getState().duplicateGarden(gid).siteCopied).toBe(false);
    void state;
  });

  it("addBed on a missing garden returns null and writes nothing", () => {
    const state = store.getState().gardens;
    expect(store.getState().addBed("no-such-garden", { name: "X", x: 0, y: 0, width: 1, height: 1, environmentType: "outdoor_bed" })).toBeNull();
    expect(store.getState().gardens).toBe(state);
  });

  it("duplicateBed clamps the copy's placement to the ±2 km plan", () => {
    store.getState().initSite(gid);
    store.getState().moveSiteObjects(gid, [{ id: `so-bed-${bid}`, x: 199950, y: 0 }]);
    store.getState().duplicateBed(gid, bid);
    expect(obj(`so-bed-${g().beds[1].id}`).x).toBe(200000);
  });
});
