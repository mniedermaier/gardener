import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useStore } from "@/store";
import { startPlanTaskSync } from "@/store/planTaskSync";
import { buildExportData } from "@/lib/dataExport";
import { importAllData } from "@/lib/dataImport";
import { mergePlantings, normalizeGardens } from "@/lib/plantings";
import type { Bed, Garden } from "@/types/garden";
import type { Task } from "@/types/task";

/**
 * Plan tasks in the store (seasonal planning PR 6, design §6.2): the
 * subscription that keeps them in step with the plantings, the task slice
 * (userEdited, tombstones, restore), the setting and export/import.
 */

const t = (key: string, o?: Record<string, unknown>) =>
  key === "calendar.generatedTitle" ? `${o!.action}: ${o!.plant}` : key.startsWith("calendar.taskTypes.") ? key.slice(19) : String(o?.defaultValue ?? key);

let gid = "";
let bid = "";
let stop: (() => void) | null = null;
const runs: string[] = [];
const store = () => useStore.getState();
const garden = (): Garden => store().gardens.find((g) => g.id === gid)!;
const bed = (): Bed => garden().beds.find((b) => b.id === bid)!;
const planTasks = () => store().tasks.filter((x) => x.source === "plan");
const task = (id: string) => store().tasks.find((x) => x.id === id);
const start = (language = "en") => { stop = startPlanTaskSync({ t, language, onRun: (g) => runs.push(g) }); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2027, 0, 10, 10));
  useStore.setState({
    gardens: [], seasonArchives: [], tasks: [], harvests: [], customPlants: [], syncEpoch: 0,
    lastFrostDate: "2027-05-15", locationLat: 48, planTaskMode: "auto",
  });
  gid = store().addGarden("G");
  store().addBed(gid, { name: "B", x: 0, y: 0, width: 4, height: 2, environmentType: "outdoor_bed" });
  bid = garden().beds[0].id;
  runs.length = 0;
});
afterEach(() => {
  stop?.();
  stop = null;
  vi.useRealTimers();
});

describe("plan task sync (store subscription)", () => {
  it("adding a planting creates its tasks; moving it moves them; deleting it removes them", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    expect(task(`${id}:transplant:0`)).toMatchObject({ dueDate: "2027-05-20", type: "transplant", bedId: bid, plantId: "tomato", title: "transplant: tomato" });
    expect(task(`${id}:sow_indoors:0`)!.dueDate).toBe("2027-03-11");

    store().postponePlanting(gid, bid, id, 7);
    expect(task(`${id}:transplant:0`)!.dueDate).toBe("2027-05-27");
    expect(task(`${id}:sow_indoors:0`)!.dueDate).toBe("2027-03-18");

    store().deletePlanting(gid, bid, id);
    expect(planTasks()).toEqual([]);
  });

  it("runs once at start for existing plantings, and not again on unrelated writes", () => {
    store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" });
    start();
    expect(runs).toEqual([gid]);
    expect(planTasks().map((x) => x.type)).toEqual(["sow_outdoors", "harvest", "clear"]);
    store().addHarvest({ plantId: "carrot", gardenId: gid, bedId: bid, date: "2027-01-10", weightGrams: 100 });
    store().addTask({ gardenId: gid, type: "custom", title: "Mine", dueDate: "2027-01-11" });
    store().setTheme("dark");
    store().setActiveGarden(gid);
    expect(runs).toEqual([gid]);
  });

  it("reruns a garden only when its beds change, and every garden when the frost date changes", () => {
    const other = store().addGarden("Other");
    start();
    runs.length = 0;
    store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" });
    expect(runs).toEqual([gid]);
    runs.length = 0;
    store().setLastFrostDate("2027-05-01");
    expect(runs.sort()).toEqual([gid, other].sort());
  });

  it("a frost date change moves the frost-bound dates of unedited tasks", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    expect(task(`${id}:clear:0`)!.dueDate).toBe("2027-10-12");
    store().setLastFrostDate("2027-05-01");
    expect(task(`${id}:clear:0`)!.dueDate).toBe("2027-09-28");
  });

  it("a new language re-renders the titles of unedited tasks", () => {
    store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" });
    start();
    stop!();
    stop = startPlanTaskSync({ t: (k: string, o?: Record<string, unknown>) => `DE ${t(k, o)}`, language: "de" });
    expect(planTasks().every((x) => x.title.startsWith("DE "))).toBe(true);
  });

  it("marking a plan planted in the planner removes its open sowing tasks and keeps harvest", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    vi.setSystemTime(new Date(2027, 4, 20, 10));
    store().promotePlanting(gid, bid, id);
    expect(task(`${id}:transplant:0`)).toBeUndefined();
    expect(task(`${id}:harvest:0`)).toBeDefined();
  });

  it("settings modes: suggest adds nothing but keeps existing plan tasks in step; off leaves everything alone", () => {
    useStore.setState({ planTaskMode: "suggest" });
    start();
    const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    expect(planTasks()).toEqual([]);
    useStore.setState({ planTaskMode: "auto" });
    expect(planTasks()).toHaveLength(3);
    useStore.setState({ planTaskMode: "suggest" });
    store().postponePlanting(gid, bid, id, 7);
    expect(task(`${id}:sow_outdoors:0`)!.dueDate).toBe("2027-04-08");
    useStore.setState({ planTaskMode: "off" });
    store().postponePlanting(gid, bid, id, 7);
    expect(task(`${id}:sow_outdoors:0`)!.dueDate).toBe("2027-04-08");
    store().deletePlanting(gid, bid, id);
    expect(planTasks()).toHaveLength(3);
  });

  it("starts only once the store has hydrated (native: asynchronous first read)", () => {
    let finish: (() => void) | null = null;
    const hasHydrated = vi.spyOn(useStore.persist, "hasHydrated").mockReturnValue(false);
    const onFinish = vi.spyOn(useStore.persist, "onFinishHydration").mockImplementation((cb) => {
      finish = () => cb(useStore.getState());
      return () => { finish = null; };
    });
    try {
      start();
      // The hydration write: stored plantings arrive while the defaults are still in place.
      const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
      expect(planTasks()).toEqual([]);
      expect(runs).toEqual([]);
      hasHydrated.mockReturnValue(true);
      finish!();
      expect(task(`${id}:sow_outdoors:0`)).toBeDefined();
      stop!();
      stop = null;
      expect(finish).toBeNull();
    } finally {
      hasHydrated.mockRestore();
      onFinish.mockRestore();
    }
  });

  it("deleting a garden drops its open plan tasks", () => {
    start();
    store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" });
    store().deleteGarden(gid);
    expect(planTasks()).toEqual([]);
  });
});

describe("task slice and plan tasks", () => {
  it("editing title, date or notes of a plan task marks it userEdited; completing does not; the sync then leaves it alone", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    const key = `${id}:harvest:0`;
    store().updateTask(key, { completedDate: "2027-05-31" });
    expect(task(key)!.userEdited).toBeUndefined();
    store().updateTask(key, { completedDate: undefined });
    // Saving the dialog unchanged is no edit.
    store().updateTask(key, { title: task(key)!.title, dueDate: task(key)!.dueDate, description: undefined });
    expect(task(key)!.userEdited).toBeUndefined();
    store().updateTask(key, { dueDate: "2027-06-02" });
    expect(task(key)!.userEdited).toBe(true);
    store().postponePlanting(gid, bid, id, 7);
    expect(task(key)!.dueDate).toBe("2027-06-02");
    expect(task(`${id}:clear:0`)!.dueDate).toBe("2027-06-27");
  });

  it("any real change but completing marks userEdited: a plan task moved to another garden survives syncs", () => {
    start();
    const other = store().addGarden("Other");
    const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    const key = `${id}:harvest:0`;
    store().updateTask(key, { type: "harvest", recurring: undefined });
    expect(task(key)!.userEdited).toBeUndefined();
    store().updateTask(key, { gardenId: other, bedId: undefined });
    expect(task(key)).toMatchObject({ gardenId: other, userEdited: true });
    store().postponePlanting(gid, bid, id, 7);
    store().setLastFrostDate("2027-05-01");
    store().deletePlanting(gid, bid, id);
    expect(task(key)).toMatchObject({ gardenId: other, dueDate: "2027-05-31" });
    expect(store().tasks.filter((x) => x.id === key)).toHaveLength(1);

    const id2 = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["2-0"], plannedDate: "2027-04-01" })!;
    store().updateTask(`${id2}:clear:0`, { recurring: { interval: "weekly" } });
    expect(task(`${id2}:clear:0`)!.userEdited).toBe(true);
    store().updateTask(`${id2}:harvest:0`, { type: "custom" });
    expect(task(`${id2}:harvest:0`)!.userEdited).toBe(true);
  });

  it("deleting a plan task records a tombstone, so it does not come back; undo (restoreTasks) lifts it", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    const key = `${id}:harvest:0`;
    const before = task(key)!;
    store().deleteTask(key);
    expect(bed().plantings.find((p) => p.id === id)!.dismissedTasks).toEqual(["harvest:0"]);
    store().postponePlanting(gid, bid, id, 7);
    expect(task(key)).toBeUndefined();

    store().restoreTasks([before]);
    expect(bed().plantings.find((p) => p.id === id)!.dismissedTasks).toBeUndefined();
    // Back with its id, and in step with the moved plan again.
    expect(task(key)!.dueDate).toBe("2027-06-07");
  });

  it("deleting a completed plan task keeps it from being re-created as an open one", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    store().updateTask(`${id}:sow_outdoors:0`, { completedDate: "2027-04-01" });
    store().deleteTask(`${id}:sow_outdoors:0`);
    store().postponePlanting(gid, bid, id, 7);
    expect(task(`${id}:sow_outdoors:0`)).toBeUndefined();
  });

  it("deleteTasks: one write to tasks and one to gardens for all tombstones; restoreTasks the same", () => {
    start();
    const a = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    const b = store().addPlanting(gid, bid, { plantId: "potato", cells: ["2-0"], plannedDate: "2027-05-01" })!;
    const ids = [`${a}:harvest:0`, `${a}:clear:0`, `${b}:fertilize:1`];
    const removed = ids.map((id) => task(id)!);
    let writes = 0;
    let gardenWrites = 0;
    const unsub = useStore.subscribe((s, prev) => { writes++; if (s.gardens !== prev.gardens) gardenWrites++; });
    store().deleteTasks(ids);
    expect([writes, gardenWrites]).toEqual([2, 1]);
    expect(bed().plantings.find((p) => p.id === a)!.dismissedTasks).toEqual(["harvest:0", "clear:0"]);
    expect(bed().plantings.find((p) => p.id === b)!.dismissedTasks).toEqual(["fertilize:1"]);
    writes = 0;
    gardenWrites = 0;
    store().restoreTasks(removed);
    unsub();
    expect([writes, gardenWrites]).toEqual([2, 1]);
    expect(bed().plantings.every((p) => p.dismissedTasks === undefined)).toBe(true);
    expect(ids.every((id) => task(id))).toBe(true);
  });

  it("the manual generator no longer replaces plan tasks", () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "tomato", cells: ["0-0"], plannedDate: "2027-05-20" })!;
    store().generateTasks(gid, [{ plantId: "tomato", bedId: bid, type: "transplant", title: "x", dueDate: "2027-05-20" }]);
    expect(task(`${id}:transplant:0`)).toBeDefined();
  });

  it("two devices: tombstones are unioned whichever side wins the merge (sorted, capped)", () => {
    const base = { id: "p1", plantId: "carrot", cells: ["0-0"], status: "planned" as const, plannedDate: "2027-04-01" };
    const local = { ...base, updatedAt: "2027-01-02T00:00:00.000Z", dismissedTasks: ["harvest:0"] };
    const remote = { ...base, plannedDate: "2027-04-08", updatedAt: "2027-01-03T00:00:00.000Z", dismissedTasks: ["clear:0"] };
    const [m1] = mergePlantings([local], [remote]);
    const [m2] = mergePlantings([remote], [local]);
    expect(m1).toMatchObject({ plannedDate: "2027-04-08", dismissedTasks: ["clear:0", "harvest:0"] });
    expect(m2).toEqual(m1);
    // Nothing new from the loser: the winner object itself.
    const [same] = mergePlantings([{ ...local, dismissedTasks: undefined }], [remote]);
    expect(same).toBe(remote);
    const many = (prefix: string) => Array.from({ length: 40 }, (_, i) => `${prefix}:${i}`);
    const [capped] = mergePlantings([{ ...local, dismissedTasks: many("fertilize") }], [{ ...remote, dismissedTasks: many("harvest") }]);
    expect(capped.dismissedTasks).toHaveLength(64);
  });

  it("tombstones survive sanitising (import, sync) and junk is dropped", () => {
    store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" });
    const g = structuredClone(garden());
    g.beds[0].plantings[0].dismissedTasks = ["harvest:0", "nope", 5 as unknown as string, "harvest:0"];
    const [n] = normalizeGardens([g], []).gardens;
    expect(n.beds[0].plantings[0].dismissedTasks).toEqual(["harvest:0"]);
  });
});

describe("export/import with plan tasks", () => {
  it("round trip keeps source, plantingId, generatedKey, userEdited, tombstones and the mode", async () => {
    start();
    const id = store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" })!;
    store().updateTask(`${id}:sow_outdoors:0`, { title: "Sow carrots early" });
    store().deleteTask(`${id}:clear:0`);
    useStore.setState({ planTaskMode: "suggest" });
    const exported = JSON.parse(JSON.stringify(buildExportData()));
    const tasksBefore: Task[] = store().tasks;
    expect(exported.data.settings.planTaskMode).toBe("suggest");

    useStore.setState({ tasks: [], gardens: [], planTaskMode: "auto" });
    const result = await importAllData(exported, "overwrite");
    expect(result.success).toBe(true);
    expect(store().planTaskMode).toBe("suggest");
    expect(store().tasks).toEqual(tasksBefore);
    expect(task(`${id}:sow_outdoors:0`)).toMatchObject({ source: "plan", plantingId: id, generatedKey: `${id}:sow_outdoors:0`, userEdited: true });
    expect(bed().plantings.find((p) => p.id === id)!.dismissedTasks).toEqual(["clear:0"]);
  });

  it("a suggest-only backup imported into an auto device creates no tasks (settings and data in one write)", async () => {
    useStore.setState({ planTaskMode: "suggest" });
    store().addPlanting(gid, bid, { plantId: "carrot", cells: ["1-0"], plannedDate: "2027-04-01" });
    const exported = JSON.parse(JSON.stringify(buildExportData()));
    useStore.setState({ gardens: [], tasks: [], planTaskMode: "auto" });
    start();
    await importAllData(exported, "overwrite");
    expect(store().planTaskMode).toBe("suggest");
    expect(store().tasks).toEqual([]);
  });

  it("an unknown mode in a backup keeps the current one", async () => {
    const exported = JSON.parse(JSON.stringify(buildExportData()));
    exported.data.settings.planTaskMode = "sometimes";
    useStore.setState({ planTaskMode: "off" });
    await importAllData(exported, "overwrite");
    expect(store().planTaskMode).toBe("off");
  });
});
