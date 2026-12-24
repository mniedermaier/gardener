import { describe, it, expect } from "vitest";
import plantsData from "@/data/plants.json";
import type { Bed, Planting } from "@/types/garden";
import type { Plant } from "@/types/plant";
import type { Task } from "@/types/task";
import {
  desiredToTask, missingPlanTasks, planTaskKey, planTasks, planTaskSuffix, planTaskTitleRenderer, prunePlanTasks, syncPlanTasks,
  type DesiredTask, type PlanTaskCtx,
} from "@/lib/planTasks";

/**
 * Generated lifecycle tasks (seasonal planning PR 6, design §6.2): what a
 * planting wants (planTasks) and how a task list follows it (syncPlanTasks).
 */

const plantMap = new Map((plantsData as Plant[]).map((p) => [p.id, p]));
const ctx = (over: Partial<PlanTaskCtx> = {}): PlanTaskCtx => ({
  gardenId: "g1", lastFrostDate: "2027-05-15", today: new Date(2027, 0, 10), plantMap, locationLat: 48,
  gardenCreatedAt: "2026-01-01T00:00:00.000Z", ...over,
});
const bed = (over: Partial<Bed> = {}): Bed => ({ id: "b1", name: "B", x: 0, y: 0, width: 4, height: 2, cells: [], plantings: [], environmentType: "outdoor_bed", ...over });
const planned = (plantId: string, plannedDate: string, over: Partial<Planting> = {}): Planting => ({
  id: `pl-${plantId}`, plantId, cells: ["0-0"], status: "planned", plannedDate, updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const growing = (plantId: string, plantedDate: string, over: Partial<Planting> = {}): Planting => ({
  id: `pl-${plantId}`, plantId, cells: ["0-0"], status: "growing", plantedDate, plannedDate: plantedDate, updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const rows = (list: DesiredTask[]) => list.map((d) => [d.kind, d.n, d.dueDate]);
const tasksOf = (p: Planting, b: Bed = bed(), c: PlanTaskCtx = ctx()) => planTasks(p, plantMap.get(p.plantId), b, c);

describe("planTasks", () => {
  it("indoor-sown transplant crop (tomato): sow indoors, harden off, transplant, fertilize every 4 weeks, harvest, clear", () => {
    // tomato: sowIndoors −8, transplant +2 → 10 weeks before planting; frost-tender continuous cropper: ends at the
    // first frost (15 May + 150 days = 12 Oct); fertilizing stops two weeks before (28 Sep).
    expect(rows(tasksOf(planned("tomato", "2027-05-20")))).toEqual([
      ["sow_indoors", 0, "2027-03-11"],
      ["harden_off", 0, "2027-05-13"],
      ["transplant", 0, "2027-05-20"],
      ["fertilize", 0, "2027-06-17"],
      ["fertilize", 1, "2027-07-15"],
      ["harvest", 0, "2027-07-19"],
      ["fertilize", 2, "2027-08-12"],
      ["fertilize", 3, "2027-09-09"],
      ["clear", 0, "2027-10-12"],
    ]);
  });

  it("keys are '<plantingId>:<kind>:<n>' and carry garden, bed, planting and plant", () => {
    const [first] = tasksOf(planned("tomato", "2027-05-20"));
    expect(first).toMatchObject({ key: "pl-tomato:sow_indoors:0", gardenId: "g1", bedId: "b1", plantingId: "pl-tomato", plantId: "tomato" });
    expect(planTaskSuffix(desiredToTask(first))).toBe("sow_indoors:0");
    expect(planTaskKey("p", "clear", 0)).toBe("p:clear:0");
  });

  it("no hardening off into a bed under glass", () => {
    const kinds = tasksOf(planned("tomato", "2027-04-20"), bed({ environmentType: "greenhouse", greenhouseConfig: undefined })).map((d) => d.kind);
    expect(kinds).toContain("sow_indoors");
    expect(kinds).not.toContain("harden_off");
  });

  it("direct-sown crop (carrot): sow outdoors, harvest, clear; no fertilizing (not a heavy feeder)", () => {
    expect(rows(tasksOf(planned("carrot", "2027-04-01")))).toEqual([
      ["sow_outdoors", 0, "2027-04-01"],
      ["harvest", 0, "2027-05-31"],
      ["clear", 0, "2027-06-20"],
    ]);
  });

  it("the planting's own method wins: zucchini sown direct gets no indoor tasks", () => {
    const kinds = tasksOf(planned("zucchini", "2027-05-25", { method: "direct" })).map((d) => d.kind);
    expect(kinds[0]).toBe("sow_outdoors");
    expect(kinds).not.toContain("sow_indoors");
    expect(kinds).toContain("fertilize"); // cucurbit: heavy feeder
  });

  it("heavy feeder cadence: every 28 days from planting, none in the last two weeks of the harvest", () => {
    const fert = tasksOf(planned("potato", "2027-05-01")).filter((d) => d.kind === "fertilize");
    // potato (nightshade, direct): harvest ends 1 May + 120 days = 29 Aug → no fertilizing after 15 Aug.
    expect(fert.map((d) => [d.n, d.dueDate])).toEqual([[0, "2027-05-29"], [1, "2027-06-26"], [2, "2027-07-24"]]);
    const tomato = tasksOf(planned("tomato", "2027-05-20")).filter((d) => d.kind === "fertilize").map((d) => d.dueDate);
    for (let i = 1; i < tomato.length; i++) {
      expect((new Date(tomato[i]).getTime() - new Date(tomato[i - 1]).getTime()) / 86400000).toBe(28);
    }
  });

  it("perennials (strawberry, asparagus) get only their planting task", () => {
    expect(rows(tasksOf(planned("strawberry", "2027-04-15")))).toEqual([["transplant", 0, "2027-04-15"]]);
    expect(rows(tasksOf(planned("asparagus", "2027-04-10")))).toEqual([["transplant", 0, "2027-04-10"]]);
    expect(tasksOf(growing("strawberry", "2026-04-15"))).toEqual([]);
  });

  it("southern hemisphere: the season's frost (Sep) ends the harvest in the next calendar year", () => {
    const south = ctx({ locationLat: -35, lastFrostDate: "2026-09-15", today: new Date(2027, 6, 10) });
    const list = tasksOf(planned("tomato", "2027-10-20"), bed(), south);
    expect(list.find((d) => d.kind === "harvest")?.dueDate).toBe("2027-12-19");
    // 15 Sep 2027 + 150 days.
    expect(list.find((d) => d.kind === "clear")?.dueDate).toBe("2028-02-12");
    expect(list.find((d) => d.kind === "sow_indoors")?.dueDate).toBe("2027-08-11");
  });

  it("growing vs planned: a growing crop wants only what lies ahead (fertilize, harvest, clear), with the same keys", () => {
    const plan = tasksOf(planned("tomato", "2027-05-20"));
    const grown = tasksOf(growing("tomato", "2027-05-20"));
    expect(grown.map((d) => d.kind)).not.toContain("sow_indoors");
    expect(grown.map((d) => d.kind)).not.toContain("transplant");
    expect(grown.map((d) => d.kind)).not.toContain("harden_off");
    expect(grown.map((d) => d.key)).toEqual(plan.filter((d) => ["fertilize", "harvest", "clear"].includes(d.kind)).map((d) => d.key));
  });

  it("addUntil: the planting task of a plan is always addable; harvest while its window is open; the rest until its day", () => {
    const list = tasksOf(planned("tomato", "2027-05-20"));
    const by = (k: string) => list.find((d) => d.kind === k)!;
    expect(by("transplant").addUntil).toBeNull();
    expect(by("sow_indoors").addUntil).toBe("2027-03-11");
    expect(by("harvest").addUntil).toBe("2027-10-12");
    expect(by("clear").addUntil).toBe("2027-10-12");
  });

  it("cleared plantings and unknown crops want nothing; tombstones are skipped", () => {
    expect(tasksOf({ ...planned("tomato", "2027-05-20"), status: "cleared", clearedDate: "2027-05-21" })).toEqual([]);
    expect(planTasks(planned("ghost", "2027-05-20"), undefined, bed(), ctx())).toEqual([]);
    const kinds = tasksOf(planned("tomato", "2027-05-20", { dismissedTasks: ["harden_off:0", "fertilize:1"] })).map((d) => `${d.kind}:${d.n}`);
    expect(kinds).not.toContain("harden_off:0");
    expect(kinds).not.toContain("fertilize:1");
    expect(kinds).toContain("fertilize:2");
  });

  it("titles come from the renderer: '<type>: <plant · variety>'", () => {
    const t = (key: string, o?: Record<string, unknown>) =>
      key === "calendar.generatedTitle" ? `${o!.action}: ${o!.plant}` : key.startsWith("calendar.taskTypes.") ? key.slice(19).toUpperCase() : String(o?.defaultValue ?? key);
    const title = planTaskTitleRenderer(t, plantMap);
    const [first] = tasksOf(planned("tomato", "2027-05-20", { variety: "Matina" }), bed(), ctx({ title }));
    expect(first.title).toBe("SOW_INDOORS: tomato · Matina");
  });
});

// --- syncPlanTasks ---------------------------------------------------------------------

const TODAY = "2027-01-10";
const desiredFor = (p: Planting, c: PlanTaskCtx = ctx()) => tasksOf(p, bed(), c);
const sync = (tasks: Task[], desired: DesiredTask[], add = true) => syncPlanTasks(tasks, desired, { gardenId: "g1", today: TODAY, add });

describe("syncPlanTasks", () => {
  it("adds every missing task once, with id = generatedKey; running again changes nothing (same array)", () => {
    const desired = desiredFor(planned("tomato", "2027-05-20"));
    const once = sync([], desired);
    expect(once).toHaveLength(desired.length);
    expect(once.every((t) => t.id === t.generatedKey && t.source === "plan" && t.plantingId === "pl-tomato")).toBe(true);
    expect(sync(once, desired)).toBe(once);
  });

  it("moves due dates (and titles) of open, unedited tasks when the plan moves", () => {
    const tasks = sync([], desiredFor(planned("tomato", "2027-05-20")));
    const moved = sync(tasks, desiredFor(planned("tomato", "2027-05-27")));
    expect(moved.find((t) => t.id === "pl-tomato:transplant:0")!.dueDate).toBe("2027-05-27");
    expect(moved.find((t) => t.id === "pl-tomato:sow_indoors:0")!.dueDate).toBe("2027-03-18");
    const retitled = sync(moved, desiredFor(planned("tomato", "2027-05-27")).map((d) => ({ ...d, title: `X ${d.kind}` })));
    expect(retitled.find((t) => t.id === "pl-tomato:transplant:0")!.title).toBe("X transplant");
  });

  it("never touches completed or userEdited tasks (not even orphaned ones)", () => {
    const tasks = sync([], desiredFor(planned("tomato", "2027-05-20"))).map((t) =>
      t.type === "sow_indoors" ? { ...t, completedDate: "2027-03-11" } : t.type === "harden_off" ? { ...t, userEdited: true, dueDate: "2027-05-01" } : t,
    );
    const moved = sync(tasks, desiredFor(planned("tomato", "2027-05-27")));
    expect(moved.find((t) => t.type === "sow_indoors")).toBe(tasks.find((t) => t.type === "sow_indoors"));
    expect(moved.find((t) => t.type === "harden_off")!.dueDate).toBe("2027-05-01");
    // The planting is gone: open, unedited tasks go; the completed and the edited one stay.
    const gone = sync(moved, []);
    expect(gone.map((t) => t.type).sort()).toEqual(["harden_off", "sow_indoors"]);
  });

  it("deletes open, unedited tasks whose kind disappeared (plan marked planted: no more sowing tasks)", () => {
    const tasks = sync([], desiredFor(planned("tomato", "2027-05-20")));
    const after = sync(tasks, desiredFor(growing("tomato", "2027-05-20")));
    expect(after.map((t) => t.type)).not.toContain("transplant");
    expect(after.map((t) => t.type)).not.toContain("sow_indoors");
    expect(after.map((t) => t.type)).toContain("harvest");
  });

  it("leaves other gardens' and the user's own tasks alone", () => {
    const mine: Task = { id: "task-1", gardenId: "g1", type: "custom", title: "Mine", dueDate: "2027-01-01" };
    const other: Task = { ...desiredToTask(desiredFor(planned("carrot", "2027-04-01"))[0]), gardenId: "g2" };
    const out = sync([mine, other], []);
    expect(out).toEqual([mine, other]);
  });

  it("does not add tasks whose day passed (except the planting task of a plan), nor when only suggesting", () => {
    const late = ctx({ today: new Date(2027, 4, 1) });
    const desired = desiredFor(planned("tomato", "2027-05-20"), late);
    const out = syncPlanTasks([], desired, { gardenId: "g1", today: "2027-05-01", add: true });
    expect(out.map((t) => t.type)).not.toContain("sow_indoors"); // 11 March has passed
    expect(out.map((t) => t.type)).toContain("harden_off");
    const overdue = syncPlanTasks([], desiredFor(planned("tomato", "2027-04-20")), { gardenId: "g1", today: "2027-05-01", add: true });
    expect(overdue.map((t) => t.type)).toContain("transplant");
    expect(sync([], desired, false)).toEqual([]);
  });

  it("a passed task that exists is kept (desired does not depend on today)", () => {
    const tasks = sync([], desiredFor(planned("tomato", "2027-05-20")));
    const later = syncPlanTasks(tasks, desiredFor(planned("tomato", "2027-05-20"), ctx({ today: new Date(2027, 5, 1) })), { gardenId: "g1", today: "2027-06-01", add: true });
    expect(later).toBe(tasks);
  });

  it("tombstones: a deleted task whose kind is dismissed does not come back", () => {
    const tasks = sync([], desiredFor(planned("tomato", "2027-05-20"))).filter((t) => t.type !== "harden_off");
    const again = sync(tasks, desiredFor(planned("tomato", "2027-05-20", { dismissedTasks: ["harden_off:0"] })));
    expect(again).toBe(tasks);
  });

  it("a task with the same id that lost its source (older build) blocks a duplicate", () => {
    const [d] = desiredFor(planned("carrot", "2027-04-01"));
    const stripped: Task = { id: d.key, gardenId: "g1", type: "sow_outdoors", title: "x", dueDate: d.dueDate };
    expect(sync([stripped], [d])).toEqual([stripped]);
  });

  it("missingPlanTasks lists what suggest-only offers; prunePlanTasks drops open plan tasks of deleted gardens", () => {
    const desired = desiredFor(planned("carrot", "2027-04-01"));
    const one = sync([], desired.slice(0, 1));
    expect(missingPlanTasks(one, desired, TODAY).map((d) => d.kind)).toEqual(["harvest", "clear"]);
    const done = { ...one[0], id: "x", generatedKey: "x", completedDate: "2027-04-01" };
    expect(prunePlanTasks([...one, done], new Set(["g2"]))).toEqual([done]);
    expect(prunePlanTasks(one, new Set(["g1"]))).toBe(one);
  });
});
