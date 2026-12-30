import { describe, it, expect } from "vitest";
import { addDays } from "date-fns";
import plantsData from "@/data/plants.json";
import type { Plant } from "@/types/plant";
import type { Bed, Garden } from "@/types/garden";
import {
  FROST_CUT_GRACE_DAYS, FROST_HARDY, getPhaseWindows, getHarvestReady, harvestOpenUntil, harvestStatus, HARVEST_GRACE_DAYS, isContinuousCropper,
  isFrostSensitive, MIN_FROST_WINDOW_DAYS, nextSeasonRange, plantedHarvestWindow, seasonFrost, suitsEnvironment,
} from "@/lib/season";
import { frostRiskByBed } from "@/lib/weatherAlerts";
import { agendaRowsByPlant, autumnPhaseWindows, getGardenSowingAgenda, getPlantableNow, getPlantingTaskDates, getSowingAgenda, groupAgendaBedsByDate } from "@/lib/advisor";
import { recommendBedPlanting } from "@/lib/bedRecommendation";
import { groupTasksByDue, nextDue, taskGroup } from "@/lib/tasks";
import type { Task } from "@/types/task";

const plants = plantsData as Plant[];
const plantMap = new Map(plants.map((p) => [p.id, p]));
const P = (id: string) => plantMap.get(id)!;
const OCT_5 = new Date(2026, 9, 5);

function garden(bed: Partial<Bed>): Garden {
  return {
    id: "g", name: "G", season: "2026",
    beds: [{ id: "b", name: "Bed", x: 0, y: 0, width: 4, height: 4, environmentType: "outdoor_bed", cells: [], ...bed } as Bed],
  } as Garden;
}

describe("season windows", () => {
  it("uses this year's frost day for a stored date from an earlier year", () => {
    expect(seasonFrost("2023-05-15", OCT_5)).toEqual(new Date(2026, 4, 15));
  });

  it("keeps continuous croppers harvestable until the autumn frost, later under glass", () => {
    const frost = new Date(2026, 4, 15);
    const open = getPhaseWindows(P("tomato"), frost).find((w) => w.phase === "harvest")!;
    const glass = getPhaseWindows(P("tomato"), frost, { frostProtectionWeeks: 4 }).find((w) => w.phase === "harvest")!;
    expect(open.end.getMonth()).toBe(9); // mid October
    expect(glass.end > open.end).toBe(true);
    expect(glass.start < open.start).toBe(true);
  });

  it("does not stretch one-off harvests like carrots", () => {
    const harvest = getPhaseWindows(P("carrot"), new Date(2026, 4, 15)).find((w) => w.phase === "harvest")!;
    expect(harvest.end < new Date(2026, 9, 1)).toBe(true);
  });
});

describe("optional harvest timing", () => {
  it("keeps sowing phases but omits harvest estimates when both bounds are blank", () => {
    const plant = { ...P("carrot"), harvestDaysMin: 0, harvestDaysMax: 0 };
    const phases = getPhaseWindows(plant, new Date(2026, 4, 15));
    expect(phases.map((w) => w.phase)).toEqual(["sowOutdoors"]);
    expect(plantedHarvestWindow(plant, ["2026-05-15"])).toBeNull();
  });

  it.each([[30, 0], [0, 30]])("uses a single supplied bound (%s, %s)", (min, max) => {
    const plant = { ...P("carrot"), harvestDaysMin: min, harvestDaysMax: max };
    const date = new Date(2026, 5, 14);
    expect(plantedHarvestWindow(plant, ["2026-05-15"])).toEqual({ start: date, end: date, frostCut: false });
  });
});

describe("harvest ready", () => {
  const tomatoes = [{ cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-05-08" }];

  it("lists greenhouse tomatoes in early October", () => {
    const g = garden({ environmentType: "greenhouse", cells: tomatoes,
      greenhouseConfig: { material: "polycarbonate", heated: false, ventilation: "manual", minTempC: 5, maxTempC: 35, frostProtectionWeeks: 4 } });
    expect(getHarvestReady([g], plantMap, OCT_5, "2026-05-15").map((r) => r.plantId)).toContain("tomato");
  });

  it("ends the outdoor tomato season after the autumn frost but not the greenhouse one", () => {
    const nov = new Date(2026, 10, 1);
    const outdoor = garden({ cells: tomatoes });
    const glass = garden({ environmentType: "greenhouse", cells: tomatoes,
      greenhouseConfig: { material: "glass", heated: false, ventilation: "manual", minTempC: 5, maxTempC: 35, frostProtectionWeeks: 4 } });
    expect(getHarvestReady([outdoor], plantMap, nov, "2026-05-15")).toHaveLength(0);
    expect(getHarvestReady([glass], plantMap, nov, "2026-05-15")).toHaveLength(1);
  });

  it("still flags a forgotten one-off crop as late, then drops it", () => {
    const g = garden({ cells: [{ cellX: 0, cellY: 0, plantId: "radish", plantedDate: "2026-08-20" }] });
    const late = getHarvestReady([g], plantMap, new Date(2026, 9, 1), "2026-05-15");
    expect(late[0]?.late).toBe(true);
    expect(getHarvestReady([g], plantMap, new Date(2026, 10, 15), "2026-05-15")).toHaveLength(0);
  });
});

describe("plantable now by bed type", () => {
  it("suggests no shrubs or garlic for the greenhouse in October, but winter salads", () => {
    const ids = getPlantableNow(plants, "2026-05-15", { now: new Date(2026, 9, 20), frostProtectionWeeks: 4, environmentType: "greenhouse" }).map((r) => r.plantId);
    for (const shrub of ["raspberry", "blueberry", "currant", "gooseberry", "garlic"]) expect(ids).not.toContain(shrub);
    expect(ids).toContain("spinach");
  });

  it("keeps berry shrubs and garlic for an outdoor bed", () => {
    const ids = getPlantableNow(plants, "2026-05-15", { now: OCT_5, environmentType: "outdoor_bed" }).map((r) => r.plantId);
    expect(ids).toEqual(expect.arrayContaining(["garlic", "currant"]));
  });

  it("knows which crops suit which bed", () => {
    expect(suitsEnvironment(P("currant"), "greenhouse")).toBe(false);
    expect(suitsEnvironment(P("tomato"), "greenhouse")).toBe(true);
    expect(suitsEnvironment(P("pumpkin"), "container")).toBe(false);
    expect(suitsEnvironment(P("basil"), "windowsill")).toBe(true);
    expect(suitsEnvironment(P("cabbage"), "windowsill")).toBe(false);
  });

  it("auto-fill never puts perennials into a greenhouse", () => {
    const bed = garden({ environmentType: "greenhouse" }).beds[0];
    const cells = recommendBedPlanting(bed, plants, { gridCellSizeCm: 30, lastFrostDate: "2026-05-15" });
    expect(cells.every((c) => suitsEnvironment(P(c.plantId), "greenhouse"))).toBe(true);
  });
});

describe("sowing agenda (calendar, dashboard, palette share it)", () => {
  it("never says 'nothing' while the palette has plantable crops", () => {
    const agenda = getSowingAgenda(plants, "2026-05-15", { now: OCT_5, includeIndoor: true });
    const palette = getPlantableNow(plants, "2026-05-15", { now: OCT_5 });
    expect(agenda.now.length).toBeGreaterThan(0);
    for (const p of palette) expect(agenda.now.map((a) => a.plantId)).toContain(p.plantId);
  });

  it("lists windows that open within the horizon as soon, not now", () => {
    const agenda = getSowingAgenda(plants, "2026-05-15", { now: new Date(2026, 1, 1), includeIndoor: true });
    expect(agenda.soon.some((s) => s.action === "sow_indoors")).toBe(true);
    expect(agenda.soon.every((s) => s.from > new Date(2026, 1, 1))).toBe(true);
  });
});

describe("task groups (dashboard and task page)", () => {
  const task = (id: string, dueDate: string, extra: Partial<Task> = {}): Task => ({ id, gardenId: "g", type: "custom", title: id, dueDate, ...extra });
  const monday = new Date(2026, 9, 5);

  it("files a task one week ahead under the same rolling group everywhere", () => {
    expect(taskGroup(task("a", "2026-10-12"), monday)).toBe("next7");
    expect(taskGroup(task("b", "2026-10-13"), monday)).toBe("later");
    expect(taskGroup(task("c", "2026-10-03"), monday)).toBe("overdue");
    expect(taskGroup(task("d", "2026-10-06"), monday)).toBe("tomorrow");
  });

  it("files a missed daily task under today, not overdue", () => {
    expect(taskGroup(task("g", "2026-10-01", { recurring: { interval: "daily" } }), monday)).toBe("today");
    expect(taskGroup(task("h", "2026-10-01", { recurring: { interval: "weekly" } }), monday)).toBe("overdue");
  });

  it("orders groups and sorts by due date", () => {
    const groups = groupTasksByDue([task("x", "2026-10-09"), task("y", "2026-10-05"), task("z", "2026-10-07")], monday);
    expect(groups.map((g) => g.group)).toEqual(["today", "next7"]);
    expect(groups[1].tasks.map((t) => t.id)).toEqual(["z", "x"]);
  });

  it("rolls recurring tasks forward, never into the past", () => {
    expect(nextDue(task("w", "2026-10-05", { recurring: { interval: "weekly" } }), monday)).toBe("2026-10-12");
    expect(nextDue(task("d", "2026-09-20", { recurring: { interval: "daily" } }), monday)).toBe("2026-10-06");
    expect(nextDue(task("u", "2026-10-05", { recurring: { interval: "weekly", until: "2026-10-10" } }), monday)).toBeNull();
  });
});

describe("autumn season: tasks, palette, garden agenda agree", () => {
  const OCT_9 = new Date(2026, 9, 9);
  const FROST = "2026-05-15";
  const ids = (items: { plantId: string }[]) => items.map((i) => i.plantId);
  const raised = { environmentType: "raised_bed" as const, frostProtectionWeeks: 1 };
  const glass = { environmentType: "greenhouse" as const, frostProtectionWeeks: 4 };

  it("offers winter spinach, lamb's lettuce, winter lettuce, garlic and onion sets for a raised bed in early October", () => {
    const palette = ids(getPlantableNow(plants, FROST, { now: OCT_9, ...raised }));
    expect(palette).toEqual(expect.arrayContaining(["spinach", "lambs_lettuce", "lettuce", "garlic", "onion"]));
    for (const shrub of ["currant", "raspberry"]) expect(palette).not.toContain(shrub);
  });

  it("keeps winter salads going under glass, but no garlic or onion sets there", () => {
    const palette = ids(getPlantableNow(plants, FROST, { now: new Date(2026, 9, 25), ...glass }));
    expect(palette).toEqual(expect.arrayContaining(["spinach", "lambs_lettuce", "lettuce", "winter_purslane"]));
    expect(palette).not.toContain("garlic");
    expect(palette).not.toContain("onion");
  });

  it("closes the open-ground autumn sowing in mid-October; frost protection extends it", () => {
    const late = new Date(2026, 9, 14);
    expect(ids(getPlantableNow(plants, FROST, { now: late, environmentType: "outdoor_bed" }))).not.toContain("spinach");
    expect(ids(getPlantableNow(plants, FROST, { now: late, ...raised }))).toContain("spinach");
    expect(ids(getPlantableNow(plants, FROST, { now: new Date(2026, 10, 10), ...glass }))).toContain("spinach");
    // Winter purslane: open ground until the end of September, under glass until the end of October.
    expect(ids(getPlantableNow(plants, FROST, { now: OCT_9, ...raised }))).not.toContain("winter_purslane");
    expect(ids(getPlantableNow(plants, FROST, { now: OCT_9, ...glass }))).toContain("winter_purslane");
  });

  it("garden agenda skips full beds and beds where the crop already stands", () => {
    const beds = [
      { id: "full", name: "Voll", ...raised, freeCells: 0 },
      { id: "has", name: "Feldsalat steht", ...raised, freeCells: 4, plantIds: ["lambs_lettuce"] },
      { id: "free", name: "Frei", ...raised, freeCells: 4 },
    ];
    const agenda = getGardenSowingAgenda(plants, FROST, beds, { now: OCT_9 });
    const row = agenda.now.find((r) => r.plantId === "lambs_lettuce");
    expect(row?.beds?.map((b) => b.id)).toEqual(["free"]);
  });

  it("garden agenda is exactly the union of the bed palettes, with the beds named", () => {
    const beds = [
      { id: "hb", name: "Hochbeet", ...raised },
      { id: "gh", name: "Gewächshaus", ...glass },
      { id: "kk", name: "Kübel", environmentType: "container" as const, frostProtectionWeeks: 0 },
    ];
    const agenda = getGardenSowingAgenda(plants, FROST, beds, { now: OCT_9 });
    for (const bed of beds) {
      for (const p of getPlantableNow(plants, FROST, { now: OCT_9, ...bed })) {
        const row = agenda.now.find((r) => r.plantId === p.plantId && r.action === p.action);
        expect(row, `${p.plantId} in ${bed.name}`).toBeDefined();
        expect(row!.beds!.map((b) => b.id)).toContain(bed.id);
      }
    }
    for (const row of agenda.now) {
      if (row.action === "sow_indoors") continue;
      for (const b of row.beds!) {
        const bed = beds.find((x) => x.id === b.id)!;
        expect(ids(getPlantableNow(plants, FROST, { now: OCT_9, ...bed }))).toContain(row.plantId);
      }
    }
    expect(agenda.now.find((r) => r.plantId === "spinach")!.beds!.map((b) => b.id)).toEqual(["hb", "gh", "kk"]);
    expect(agenda.now.find((r) => r.plantId === "garlic")!.beds!.map((b) => b.id)).toEqual(["hb", "kk"]);
  });

  it("garden agenda never promises a date that is wrong for a bed it names", () => {
    const beds = [
      { id: "hb", name: "Hochbeet", ...raised },
      { id: "gh", name: "Gewächshaus", ...glass },
      { id: "kk", name: "Kübel", environmentType: "container" as const, frostProtectionWeeks: 0 },
    ];
    const agenda = getGardenSowingAgenda(plants, FROST, beds, { now: OCT_9 });
    // Every row's date holds for every bed it names: the earliest close.
    for (const row of agenda.now) {
      for (const b of row.beds!) {
        const bed = beds.find((x) => x.id === b.id)!;
        const own = getPlantableNow(plants, FROST, { now: OCT_9, ...bed }).find((p) => p.plantId === row.plantId && p.action === row.action)!;
        expect(b.date, `${row.plantId} ${b.name}`).toEqual(own.until);
        expect(row.until <= own.until, `${row.plantId} ${b.name}`).toBe(true);
      }
    }
    // Lamb's lettuce: open beds until Oct 10/17, the greenhouse until Oct 31.
    const lambs = agenda.now.find((r) => r.plantId === "lambs_lettuce")!;
    expect(lambs.until).toEqual(new Date(2026, 9, 10));
    const [row] = agendaRowsByPlant("now", agenda.now.filter((r) => r.plantId === "lambs_lettuce"));
    // One group per date, earliest first: each bed is named with its own date.
    expect(groupAgendaBedsByDate(row).map((g) => [g.date.getDate(), g.beds.map((b) => b.id)])).toEqual([[10, ["kk"]], [17, ["hb"]], [31, ["gh"]]]);
  });

  it("one row per plant keeps each bed's latest close over its actions", () => {
    const beds = [
      { id: "hb", name: "Hochbeet", ...raised },
      { id: "gh", name: "Gewächshaus", ...glass },
      { id: "kk", name: "Kübel", environmentType: "container" as const, frostProtectionWeeks: 0 },
    ];
    const agenda = getGardenSowingAgenda(plants, FROST, beds, { now: OCT_9 });
    // Lettuce: planted out until Oct 22 (raised bed) / Oct 15 (container), sown and planted under glass until Oct 31.
    const [lettuce] = agendaRowsByPlant("now", agenda.now.filter((r) => r.plantId === "lettuce"));
    expect(lettuce.date).toEqual(new Date(2026, 9, 15));
    expect(Object.fromEntries(lettuce.beds.map((b) => [b.id, b.date!.getDate()]))).toEqual({ hb: 22, gh: 31, kk: 15 });
    expect(groupAgendaBedsByDate(lettuce).map((g) => [g.date.getDate(), g.beds.map((b) => b.id)])).toEqual([[15, ["kk"]], [22, ["hb"]], [31, ["gh"]]]);
  });

  it("groups beds by their own date, also for soon rows and indoor sowing", () => {
    const d = (day: number) => new Date(2026, 10, day);
    const groups = groupAgendaBedsByDate({
      date: d(1),
      beds: [{ id: "hb", name: "Hochbeet", date: d(8) }, { id: "gh", name: "Gewächshaus", date: d(1) }, { id: "kk", name: "Kübel", date: d(8) }],
    });
    expect(groups.map((g) => [g.date.getDate(), g.beds.map((b) => b.id)])).toEqual([[1, ["gh"]], [8, ["hb", "kk"]]]);
    // Indoor sowing: no beds, the row's own date.
    expect(groupAgendaBedsByDate({ date: d(3), beds: [] })).toEqual([{ date: d(3), beds: [] }]);
    // Soon rows open at the earliest opening.
    const soon = agendaRowsByPlant("soon", [
      { plantId: "x", action: "sow_outdoors", from: d(5), beds: [{ id: "a", name: "A", date: d(9) }, { id: "b", name: "B", date: d(5) }] },
    ]);
    expect(soon[0].date).toEqual(d(5));
  });

  it("a sowing task the bed is due for is offered by that bed's palette on its due date", () => {
    // "Wintersalat & Spinat säen · Hochbeet" due on Oct 10.
    const due = new Date(2026, 9, 10);
    expect(ids(getPlantableNow(plants, FROST, { now: due, ...raised }))).toEqual(expect.arrayContaining(["spinach", "lettuce"]));
  });

  it("generated planting tasks fall inside a window the bed's palette offers", () => {
    const frost = new Date(2026, 4, 15);
    const cases: Array<[string, typeof raised | typeof glass]> = [
      ["spinach", raised], ["lambs_lettuce", raised], ["garlic", raised], ["onion", raised], ["carrot", raised],
      ["tomato", glass], ["lettuce", glass], ["spinach", glass],
    ];
    for (const [id, bed] of cases) {
      const dates = getPlantingTaskDates(P(id), frost, bed);
      expect(dates.length, id).toBeGreaterThan(0);
      for (const d of dates) {
        if (d.type === "sow_indoors") continue; // not an in-bed action
        expect(ids(getPlantableNow(plants, FROST, { now: d.date, ...bed })), `${id} ${d.action} ${d.date.toDateString()}`).toContain(id);
      }
    }
    expect(getPlantingTaskDates(P("garlic"), frost, glass)).toHaveLength(0);
    expect(getPlantingTaskDates(P("spinach"), frost, raised).some((d) => d.action === "sow_autumn")).toBe(true);
  });
});

describe("autumn harvest window", () => {
  it("gives an autumn sowing its own harvest, wrapping into next year", async () => {
    const { autumnPhaseWindows } = await import("@/lib/advisor");
    const ws = autumnPhaseWindows("lambs_lettuce", 2026, 0, "outdoor_bed", { harvestDaysMin: 60, harvestDaysMax: 90 });
    const harvest = ws.find((w) => w.phase === "harvest")!;
    expect(harvest).toBeDefined();
    // Sowing 15 Jul–10 Oct: harvest from mid-September into January.
    expect(harvest.start.getMonth()).toBe(8);
    expect(harvest.end.getFullYear()).toBe(2027);
  });

  it("adds no harvest without plant data or for long-lived crops", async () => {
    const { autumnPhaseWindows } = await import("@/lib/advisor");
    expect(autumnPhaseWindows("lambs_lettuce", 2026, 0).some((w) => w.phase === "harvest")).toBe(false);
    expect(autumnPhaseWindows("garlic", 2026, 0, "outdoor_bed", { harvestDaysMin: 240, harvestDaysMax: 270 }).some((w) => w.phase === "harvest")).toBe(false);
  });
});

describe("plantedHarvestWindow", () => {
  const carrot = (plantsData as Plant[]).find((p) => p.id === "carrot")!;
  it("runs from the earliest planting + min days to the latest + max days", () => {
    const w = plantedHarvestWindow(carrot, ["2026-07-20", "2026-07-10"]);
    expect([w?.start.getMonth(), w?.start.getDate()]).toEqual([8, 8]); // 10 Jul + 60 days = 8 Sep
    expect(w?.end.getMonth()).toBe(9); // 20 Jul + 80 days = 8 Oct
  });
  it("is null without planting dates", () => {
    expect(plantedHarvestWindow(carrot, [])).toBeNull();
  });
});

describe("plantedHarvestWindow with the season", () => {
  const tomato = (plantsData as Plant[]).find((p) => p.id === "tomato")!;
  it("keeps a continuous cropper open until the autumn frost (+ protection)", () => {
    const plain = plantedHarvestWindow(tomato, ["2026-05-08"])!;
    const season = plantedHarvestWindow(tomato, ["2026-05-08"], { lastFrostDate: "2026-05-15", now: new Date(2026, 9, 9), protectionWeeks: 3 })!;
    expect(season.end.getTime()).toBeGreaterThan(plain.end.getTime());
    expect(season.end.getMonth()).toBeGreaterThanOrEqual(9);
  });
  it("planned for next year, it ends with that year's frost, not this year's", () => {
    const w = plantedHarvestWindow(tomato, ["2027-06-01"], { lastFrostDate: "2026-05-18", now: new Date(2026, 11, 13), protectionWeeks: 0 })!;
    expect(w.end).toEqual(new Date(2027, 9, 15));
  });
  it("a plant from an earlier year still bears until this year's frost", () => {
    const thyme = (plantsData as Plant[]).find((p) => p.id === "thyme")!;
    const w = plantedHarvestWindow(thyme, ["2024-05-20"], { lastFrostDate: "2026-05-18", now: new Date(2026, 6, 1), protectionWeeks: 0 })!;
    expect(w.end).toEqual(new Date(2026, 9, 15));
  });
});

describe("autumnPhaseWindows", () => {
  const byId = (id: string) => (plantsData as Plant[]).find((p) => p.id === id)!;
  it("gives autumn-planted onions no harvest this season (they overwinter)", () => {
    expect(autumnPhaseWindows("onion", 2026, 0, "outdoor_bed", byId("onion")).some((w) => w.phase === "harvest")).toBe(false);
  });
  it("keeps the winter harvest of an autumn sowing", () => {
    expect(autumnPhaseWindows("lambs_lettuce", 2026, 0, "outdoor_bed", byId("lambs_lettuce")).some((w) => w.phase === "harvest")).toBe(true);
  });
});

describe("continuous croppers end at the autumn frost", () => {
  const byId = (id: string) => (plantsData as Plant[]).find((p) => p.id === id)!;
  it("rosemary does not outlast thyme planted the same day", () => {
    const season = { lastFrostDate: "2026-05-15", now: new Date(2026, 9, 9), protectionWeeks: 0 };
    const rosemary = plantedHarvestWindow(byId("rosemary"), ["2026-05-08"], season)!;
    const thyme = plantedHarvestWindow(byId("thyme"), ["2026-05-08"], season)!;
    expect(rosemary.end.getTime()).toBe(thyme.end.getTime());
  });
});

describe("a harvest window never ends before it starts", () => {
  const frost = new Date(2026, 3, 30); // last frost 30 Apr: estimated first frost 27 Sep
  // A leek (hardy: planted out at the last frost, transplantWeeks 0) ready after 110–160 days; planted by hand on 11 Jun below.
  const lateLeek: Plant = { ...P("leek"), harvestDaysMin: 110, harvestDaysMax: 160 };

  it("a hardy continuous cropper ready only after the frost estimate keeps its own days: 29 Sep to 18 Nov, not 27–29 Sep", () => {
    const slowLeek: Plant = { ...P("leek"), harvestDaysMin: 152, harvestDaysMax: 181 };
    const harvest = getPhaseWindows(slowLeek, frost).find((w) => w.phase === "harvest")!;
    expect(harvest.start).toEqual(new Date(2026, 8, 29)); // planted out 30 Apr + 152 days
    expect(harvest.end).toEqual(new Date(2026, 10, 18)); // planting window ends 21 May + 181 days
    expect(harvest.frostCut).toBe(false);
  });

  it("planted: the harvest window and 'ready' follow the crop's days when the frost estimate comes first", () => {
    const season = { lastFrostDate: "2026-04-30", now: new Date(2026, 9, 9), protectionWeeks: 0 };
    const w = plantedHarvestWindow(lateLeek, ["2026-06-11"], season)!;
    expect(w.end).toEqual(addDays(new Date(2026, 5, 11), 160));
    const ready = getHarvestReady([garden({ cells: [{ cellX: 0, cellY: 0, plantId: "leek", plantedDate: "2026-06-11" }] })],
      new Map([["leek", lateLeek]]), new Date(2026, 9, 20), "2026-04-30");
    expect(ready.map((r) => r.plantId)).toEqual(["leek"]);
  });

  it("the late leek leaves 'ready' three weeks after its own end", () => {
    const g = [garden({ cells: [{ cellX: 0, cellY: 0, plantId: "leek", plantedDate: "2026-06-11" }] })];
    const plants = new Map([["leek", lateLeek]]);
    // Own end 18 Nov (11 Jun + 160 days), plus 21 days' grace: 9 Dec.
    expect(getHarvestReady(g, plants, new Date(2026, 11, 9), "2026-04-30").map((r) => r.late)).toEqual([true]);
    expect(getHarvestReady(g, plants, new Date(2026, 11, 10), "2026-04-30")).toEqual([]);
  });

  it(`cut by the frost even when the crop's own end falls on the frost day: only ${FROST_CUT_GRACE_DAYS} days' grace past it`, () => {
    // Planted 1 Jun, ready 31 Jul, own end 27 Sep = the estimated frost.
    const tomato: Plant = { ...P("tomato"), harvestDaysMin: 60, harvestDaysMax: 118 };
    const g = [garden({ cells: [{ cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-06-01" }] })];
    const plants = new Map([["tomato", tomato]]);
    expect(getHarvestReady(g, plants, new Date(2026, 8, 27), "2026-04-30").map((r) => r.late)).toEqual([false]);
    expect(getHarvestReady(g, plants, new Date(2026, 9, 4), "2026-04-30").map((r) => r.late)).toEqual([true]);
    expect(getHarvestReady(g, plants, new Date(2026, 9, 5), "2026-04-30")).toEqual([]);
  });

  it(`for a hardy crop the frost sets the end only when it leaves at least ${MIN_FROST_WINDOW_DAYS} days of harvest`, () => {
    const season = { lastFrostDate: "2026-04-30", now: new Date(2026, 6, 1), protectionWeeks: 0 };
    // Opens 13 Sep: 14 days to the frost on 27 Sep, which ends the window.
    const atLimit = plantedHarvestWindow({ ...P("leek"), harvestDaysMin: 74, harvestDaysMax: 150 }, ["2026-07-01"], season)!;
    expect(atLimit.start).toEqual(new Date(2026, 8, 13));
    expect(atLimit.end).toEqual(new Date(2026, 8, 27));
    // Opens 14 Sep: only 13 days, so the crop's own 150 days apply (28 Nov).
    const past = plantedHarvestWindow({ ...P("leek"), harvestDaysMin: 75, harvestDaysMax: 150 }, ["2026-07-01"], season)!;
    expect(past.start).toEqual(new Date(2026, 8, 14));
    expect(past.end).toEqual(new Date(2026, 10, 28));
    expect(past.frostCut).toBe(false);
    // A frost-tender tomato with the same days still ends at the frost.
    const tomato = plantedHarvestWindow({ ...P("tomato"), harvestDaysMin: 75, harvestDaysMax: 150 }, ["2026-07-01"], season)!;
    expect(tomato.end).toEqual(new Date(2026, 8, 27));
    expect(tomato.frostCut).toBe(true);
  });

  it(`a short window just before the frost still runs until the frost, then ${FROST_CUT_GRACE_DAYS} days as late`, () => {
    // Chard with a 10-day span: opens 15 Sep, own end 25 Sep, frost 27 Sep (only 12 days after opening).
    const chard: Plant = { ...P("chard"), harvestDaysMin: 76, harvestDaysMax: 86 };
    const season = { lastFrostDate: "2026-04-30", now: new Date(2026, 6, 1), protectionWeeks: 0 };
    expect(plantedHarvestWindow(chard, ["2026-07-01"], season)!.end).toEqual(new Date(2026, 8, 27));
    const g = [garden({ cells: [{ cellX: 0, cellY: 0, plantId: "chard", plantedDate: "2026-07-01" }] })];
    const plants = new Map([["chard", chard]]);
    expect(getHarvestReady(g, plants, new Date(2026, 8, 27), "2026-04-30")).toHaveLength(1);
    expect(getHarvestReady(g, plants, new Date(2026, 9, 4), "2026-04-30").map((r) => r.late)).toEqual([true]);
    expect(getHarvestReady(g, plants, new Date(2026, 9, 5), "2026-04-30")).toEqual([]);
  });

  it("a continuous cropper ready before the frost estimate still ends at it", () => {
    const harvest = getPhaseWindows(P("tomato"), frost).find((w) => w.phase === "harvest")!;
    expect(harvest.end).toEqual(addDays(frost, 150));
  });
});

describe("harvest windows across years", () => {
  const season = { lastFrostDate: "2026-05-15", now: new Date(2026, 6, 1), protectionWeeks: 0 };

  it("an annual tomato from last year ended with last year's frost", () => {
    const w = plantedHarvestWindow(P("tomato"), ["2025-05-20"], season)!;
    expect(w.end).toEqual(new Date(2025, 9, 12));
  });

  it("'Heute' lists a never-cleared 2024 thyme in 2026, but not a 2025 tomato", () => {
    const g = garden({ cells: [
      { cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2025-05-20" },
      { cellX: 1, cellY: 0, plantId: "thyme", plantedDate: "2024-05-20" },
    ] });
    expect(getHarvestReady([g], plantMap, new Date(2026, 6, 1), "2026-05-15").map((r) => r.plantId)).toEqual(["thyme"]);
  });
});

describe("frost-tender and frost-hardy continuous croppers", () => {
  const season = { lastFrostDate: "2026-04-30", now: new Date(2026, 6, 1), protectionWeeks: 0 }; // estimated frost 27 Sep

  it("FROST_HARDY agrees with the frost alert's isFrostSensitive for every catalog continuous cropper", () => {
    const continuous = plants.filter(isContinuousCropper);
    expect(continuous.length).toBeGreaterThan(10);
    for (const p of continuous) expect(FROST_HARDY.has(p.id), p.id).toBe(!isFrostSensitive(p));
  });

  it("hardiness is the crop's, not its planting offset: a leek planted out late stays hardy", () => {
    const leek: Plant = { ...P("leek"), transplantWeeks: 6, harvestDaysMin: 75, harvestDaysMax: 150 };
    expect(plantedHarvestWindow(leek, ["2026-07-01"], season)!.frostCut).toBe(false);
  });

  it("a pumpkin planted too late ends at the frost: its window collapses to its start day", () => {
    // 1 Jul + 90 days = 29 Sep, already past the frost.
    const w = plantedHarvestWindow(P("pumpkin"), ["2026-07-01"], season)!;
    expect(w.start).toEqual(new Date(2026, 8, 29));
    expect(w.end).toEqual(w.start);
    expect(harvestOpenUntil(w)).toEqual(addDays(w.start, FROST_CUT_GRACE_DAYS));
  });

  it("a leek planted as late keeps its own days", () => {
    // 1 Jul + 100 … 150 days: 9 Oct to 28 Nov, then three weeks' grace.
    const w = plantedHarvestWindow(P("leek"), ["2026-07-01"], season)!;
    expect(w.start).toEqual(new Date(2026, 9, 9));
    expect(w.end).toEqual(new Date(2026, 10, 28));
    expect(harvestOpenUntil(w)).toEqual(addDays(w.end, HARVEST_GRACE_DAYS));
  });

  it("the calendar's harvest phase carries the frost cut", () => {
    const frost = new Date(2026, 3, 30);
    const tomato = getPhaseWindows(P("tomato"), frost).find((w) => w.phase === "harvest")!;
    expect(tomato.frostCut).toBe(true);
    expect(harvestOpenUntil(tomato)).toEqual(addDays(tomato.end, FROST_CUT_GRACE_DAYS));
    expect(getPhaseWindows(P("carrot"), frost).find((w) => w.phase === "harvest")!.frostCut).toBe(false);
  });
});

describe("harvestStatus (bed list)", () => {
  const season = { lastFrostDate: "2026-04-30", now: new Date(2026, 6, 1), protectionWeeks: 0 };

  it(`a tomato planted 1 Jun: open until the frost on 27 Sep, late for ${FROST_CUT_GRACE_DAYS} days, then over`, () => {
    const w = plantedHarvestWindow(P("tomato"), ["2026-06-01"], season)!;
    expect(harvestStatus(w, new Date(2026, 8, 27))).toBe("open");
    expect(harvestStatus(w, new Date(2026, 8, 28))).toBe("late");
    expect(harvestStatus(w, new Date(2026, 9, 4))).toBe("late");
    expect(harvestStatus(w, new Date(2026, 9, 5))).toBe("over");
  });

  it(`a carrot keeps the ${HARVEST_GRACE_DAYS}-day late phase`, () => {
    // Sown 1 Jun: own end 20 Aug, late until 10 Sep.
    const w = plantedHarvestWindow(P("carrot"), ["2026-06-01"], season)!;
    expect(harvestStatus(w, new Date(2026, 7, 20))).toBe("open");
    expect(harvestStatus(w, new Date(2026, 8, 10))).toBe("late");
    expect(harvestStatus(w, new Date(2026, 8, 11))).toBe("over");
  });
});

describe("nextSeasonRange (calendar 'later' preview)", () => {
  it("moves a window a year ahead and keeps the frost cut", () => {
    const harvest = getPhaseWindows(P("tomato"), new Date(2026, 3, 30)).find((w) => w.phase === "harvest")!;
    const next = nextSeasonRange(harvest);
    expect(next.start).toEqual(new Date(2027, harvest.start.getMonth(), harvest.start.getDate()));
    expect(next.frostCut).toBe(true);
  });
});

describe("'Heute', the frost alert and the bed list agree on fixed days", () => {
  // Last frost 30 Apr: estimated first frost 27 Sep. A frost is forecast every day checked.
  const lastFrostDate = "2026-04-30";
  const forecastFrost = { coldest: { date: "2026-10-01", tempMin: -2 } };
  const cases: Array<[string, string]> = [["tomato", "2026-06-01"], ["pumpkin", "2026-05-20"], ["basil", "2026-06-15"], ["carrot", "2026-06-01"]];
  const days = [new Date(2026, 7, 1), new Date(2026, 8, 10), new Date(2026, 8, 27), new Date(2026, 9, 1), new Date(2026, 9, 4), new Date(2026, 9, 5), new Date(2026, 9, 18), new Date(2026, 9, 19)];

  it("listed on 'Heute' ⇔ the bed list says open or late (once started); listed ⇒ at risk from a forecast frost", () => {
    for (const [id, plantedDate] of cases) {
      const g = garden({ cells: [{ cellX: 0, cellY: 0, plantId: id, plantedDate }] });
      for (const day of days) {
        const label = `${id} ${day.toDateString()}`;
        const ready = getHarvestReady([g], plantMap, day, lastFrostDate).length === 1;
        const w = plantedHarvestWindow(P(id), [plantedDate], { lastFrostDate, now: day, protectionWeeks: 0 })!;
        const status = harvestStatus(w, day);
        if (day >= w.start) expect(ready, label).toBe(status !== "over");
        else expect(ready, label).toBe(false);
        const atRisk = frostRiskByBed(g.beds, plantMap, forecastFrost, { now: day, lastFrostDate }).length > 0;
        // The frost alert keeps tender crops longer (full grace after an estimated cut), never shorter.
        if (ready && isFrostSensitive(P(id))) expect(atRisk, label).toBe(true);
      }
    }
  });

  it("a frost-cut tomato: gone from 'Heute' and over in the bed list a week after the estimate, still at risk from a real frost", () => {
    const g = garden({ cells: [{ cellX: 0, cellY: 0, plantId: "tomato", plantedDate: "2026-06-01" }] });
    const day = new Date(2026, 9, 10);
    expect(getHarvestReady([g], plantMap, day, lastFrostDate)).toEqual([]);
    expect(harvestStatus(plantedHarvestWindow(P("tomato"), ["2026-06-01"], { lastFrostDate, now: day, protectionWeeks: 0 })!, day)).toBe("over");
    expect(frostRiskByBed(g.beds, plantMap, forecastFrost, { now: day, lastFrostDate })[0]?.plantIds).toEqual(["tomato"]);
  });
});
