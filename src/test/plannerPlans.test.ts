import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { useStore } from "@/store";
import { deriveCells, hashCells } from "@/lib/plantings";
import { isSkippedPlan } from "@/lib/occupancy";
import type { Bed } from "@/types/garden";

/** Store actions for plans (seasonal planning PR 3): addPlanting, updatePlanting, deletePlanting, postpone, skip. */

let gid = "";
let bid = "";
const bed = (): Bed => useStore.getState().gardens.find((g) => g.id === gid)!.beds.find((b) => b.id === bid)!;

function expectDerived(b: Bed) {
  expect(b.cells).toEqual(deriveCells(b, b.plantings));
  expect(b.cellsSig).toBe(hashCells(b.cells));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-04-01T10:00:00Z"));
  useStore.setState({ gardens: [], seasonArchives: [] });
  const s = useStore.getState();
  gid = s.addGarden("G");
  s.addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed" });
  bid = useStore.getState().gardens[0].beds[0].id;
  s.setCell(gid, bid, { cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-03-20" });
});
afterEach(() => vi.useRealTimers());

describe("addPlanting", () => {
  it("adds a plan without touching what grows now (cells and cellsSig unchanged)", () => {
    const before = bed();
    vi.setSystemTime(new Date("2026-04-02T08:00:00Z"));
    const id = useStore.getState().addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0", "1-0"], plannedDate: "2026-05-10" });
    const after = bed();
    expect(id).toMatch(/^pl-/);
    expect(after.cells).toEqual(before.cells);
    expect(after.cellsSig).toBe(before.cellsSig);
    const plan = after.plantings.find((p) => p.id === id)!;
    expect(plan).toMatchObject({ plantId: "lettuce", cells: ["0-0", "1-0"], status: "planned", plannedDate: "2026-05-10", updatedAt: "2026-04-02T08:00:00.000Z" });
    expect(plan.plantedDate).toBeUndefined();
    expectDerived(after);
  });

  it("gives every plan a fresh id", () => {
    const s = useStore.getState();
    const a = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-10" });
    const b = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["2-0"], plannedDate: "2026-05-10" });
    expect(a).not.toBe(b);
    expect(new Set(bed().plantings.map((p) => p.id)).size).toBe(bed().plantings.length);
  });

  it("refuses path keys, keys outside the bed, an invalid date or no plant", () => {
    const s = useStore.getState();
    s.togglePath(gid, bid, 3, 1);
    const n = bed().plantings.length;
    expect(s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["3-1", "9-9", "x"], plannedDate: "2026-05-10" })).toBeNull();
    expect(s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-02-30" })).toBeNull();
    expect(s.addPlanting(gid, bid, { plantId: "", cells: ["1-0"], plannedDate: "2026-05-10" })).toBeNull();
    expect(bed().plantings).toHaveLength(n);
    // Usable keys of a mixed list are kept.
    const id = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0", "3-1", "1-0"], plannedDate: "2026-05-10" });
    expect(bed().plantings.find((p) => p.id === id)!.cells).toEqual(["1-0"]);
  });

  it("sets successionOf only to a planting of the bed", () => {
    const s = useStore.getState();
    const radish = bed().plantings.find((p) => p.plantId === "radish")!;
    const a = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0"], plannedDate: "2026-04-25", successionOf: radish.id });
    const b = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-04-25", successionOf: "nope" });
    expect(bed().plantings.find((p) => p.id === a)!.successionOf).toBe(radish.id);
    expect(bed().plantings.find((p) => p.id === b)!.successionOf).toBeUndefined();
  });

  it("extends the previous block for the same plant and day; another day or plant starts a new one", () => {
    const s = useStore.getState();
    const first = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-10" })!;
    const same = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["2-0"], plannedDate: "2026-05-10" }, { extend: first });
    expect(same).toBe(first);
    expect(bed().plantings.find((p) => p.id === first)!.cells).toEqual(["1-0", "2-0"]);
    // A repeated key is not added twice.
    s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["2-0"], plannedDate: "2026-05-10" }, { extend: first });
    expect(bed().plantings.find((p) => p.id === first)!.cells).toEqual(["1-0", "2-0"]);

    const otherDay = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["3-0"], plannedDate: "2026-05-11" }, { extend: first });
    const otherPlant = s.addPlanting(gid, bid, { plantId: "radish", cells: ["3-1"], plannedDate: "2026-05-10" }, { extend: first });
    expect(otherDay).not.toBe(first);
    expect(otherPlant).not.toBe(first);
    expect(bed().plantings.filter((p) => p.status === "planned")).toHaveLength(3);
    expectDerived(bed());
  });
});

describe("plan edits", () => {
  let id = "";
  beforeEach(() => {
    id = useStore.getState().addPlanting(gid, bid, { plantId: "lettuce", cells: ["1-0"], plannedDate: "2026-05-10" })!;
  });
  const plan = () => bed().plantings.find((p) => p.id === id);

  it("postpones by a week (and by any number of days)", () => {
    const cells = bed().cells;
    useStore.getState().postponePlanting(gid, bid, id);
    expect(plan()!.plannedDate).toBe("2026-05-17");
    useStore.getState().postponePlanting(gid, bid, id, 20);
    expect(plan()!.plannedDate).toBe("2026-06-06");
    expect(bed().cells).toEqual(cells);
  });

  it("does not postpone a growing planting", () => {
    const radish = bed().plantings.find((p) => p.plantId === "radish")!;
    useStore.getState().postponePlanting(gid, bid, radish.id);
    expect(bed().plantings.find((p) => p.id === radish.id)).toEqual(radish);
  });

  it("skips a plan: cleared today, never planted, kept as history", () => {
    useStore.getState().skipPlanting(gid, bid, id);
    const p = plan()!;
    expect(p.status).toBe("cleared");
    expect(p.clearedDate).toBe("2026-04-01");
    expect(p.plannedDate).toBe("2026-05-10");
    expect(p.plantedDate).toBeUndefined();
    expect(isSkippedPlan(p)).toBe(true);
    expectDerived(bed());
  });

  it("deletes a plan; a plan that followed it takes over its predecessor", () => {
    const radish = bed().plantings.find((p) => p.plantId === "radish")!;
    const s = useStore.getState();
    const mid = s.addPlanting(gid, bid, { plantId: "lettuce", cells: ["0-0"], plannedDate: "2026-04-25", successionOf: radish.id })!;
    const next = s.addPlanting(gid, bid, { plantId: "spinach", cells: ["0-0"], plannedDate: "2026-07-01", successionOf: mid })!;
    const cells = bed().cells;
    s.deletePlanting(gid, bid, mid);
    expect(bed().plantings.some((p) => p.id === mid)).toBe(false);
    expect(bed().plantings.find((p) => p.id === next)!.successionOf).toBe(radish.id);
    expect(bed().cells).toEqual(cells);
  });

  it("updatePlanting changes the day of a plan only, and variety/notes", () => {
    const s = useStore.getState();
    s.updatePlanting(gid, bid, id, { plannedDate: "2026-06-01", variety: "Batavia" });
    expect(plan()).toMatchObject({ plannedDate: "2026-06-01", variety: "Batavia" });
    s.updatePlanting(gid, bid, id, { variety: undefined, plannedDate: "nope" });
    expect(plan()).toMatchObject({ plannedDate: "2026-06-01", variety: "Batavia" });
    s.updatePlanting(gid, bid, id, { variety: undefined });
    expect(plan()!.variety).toBeUndefined();
    const radish = bed().plantings.find((p) => p.plantId === "radish")!;
    s.updatePlanting(gid, bid, radish.id, { plannedDate: "2026-06-01" });
    expect(bed().plantings.find((p) => p.id === radish.id)!.plannedDate).toBe(radish.plannedDate);
  });
});
