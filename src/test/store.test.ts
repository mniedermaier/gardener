import { describe, it, expect, beforeEach } from "vitest";
import { create } from "zustand";
import { createSettingsSlice, type SettingsSlice } from "@/store/settingsSlice";
import { createGardenSlice, type GardenSlice } from "@/store/gardenSlice";
import { createTaskSlice, type TaskSlice } from "@/store/taskSlice";
import { useStore } from "@/store";
import type { Bed, CellPlanting, Garden, Planting } from "@/types/garden";
import { EPOCH, hashCells } from "@/lib/plantings";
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
    const newGid = store.getState().duplicateGarden(gid);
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

describe("archiveSeason on plantings", () => {
  beforeEach(() => {
    useStore.setState({ gardens: [], seasonArchives: [] });
  });

  it("writes the snapshot without plantings/cellsSig/plantingId and clears growing plantings into history", () => {
    const s = useStore.getState();
    const gid = s.addGarden("G");
    s.addBed(gid, { name: "B", x: 0, y: 0, width: 3, height: 3, environmentType: "outdoor_bed" });
    const bid = useStore.getState().gardens[0].beds[0].id;
    s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-05-01" });
    const season = useStore.getState().gardens[0].season;
    s.archiveSeason(gid);
    const { gardens, seasonArchives } = useStore.getState();
    checkInvariants(gardens);
    const archive = seasonArchives[0];
    expect(archive.season).toBe(season);
    expect(archive.inHistory).toBe(true);
    expect(archive.mappedBedIds).toEqual([bid]);
    expect(archive.beds[0].cells).toEqual([{ cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-05-01" }]);
    expect("plantings" in archive.beds[0]).toBe(false);
    expect("cellsSig" in archive.beds[0]).toBe(false);
    expect(gardens[0].season).toBe(String(Number(season) + 1));
    expect(gardens[0].beds[0].cells).toEqual([]);
    expect(gardens[0].beds[0].plantings).toMatchObject([{ status: "cleared", plantId: "tomato" }]);
  });
});
